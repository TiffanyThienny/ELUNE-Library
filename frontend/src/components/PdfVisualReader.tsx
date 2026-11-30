import React, { useState, useEffect, useRef } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
// @ts-ignore
import pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.js?url';
import { getLocalPdfFile, saveLocalPdfFile, removeLocalPdfFile } from '../utils/localBookStorage';
import { API_BASE_URL, IS_DEMO_MOCK_MODE, isApiReachableFromPage } from '../services/api';
import { getDemoBookAccess } from '../services/mockFallback';
import { useAuth } from '../context/AuthContext';
import { classifyAccessProbe, decideCachedPdfUse, resolveAccessAuthority, AccessProbeResult } from '../utils/pdfCachePolicy';
import { HighlightColor, HighlightItem } from '../types';

type PdfErrorKind = 'denied' | 'missing' | 'network' | 'invalid';

const PDF_ERROR_MESSAGES: Record<PdfErrorKind, string> = {
  denied: 'You do not have permission to open this book.',
  missing: 'The stored PDF for this book could not be found on the server.',
  network: 'The PDF could not be downloaded. Check your connection and try again.',
  invalid: 'This file could not be rendered as a PDF.',
};

/** Map pdf.js / fetch failures to a user-facing category. */
function classifyPdfLoadError(err: any): PdfErrorKind {
  const status: number | undefined = err?.status;
  if (status === 401 || status === 403) return 'denied';
  if (status === 404 || err?.name === 'MissingPDFException') return 'missing';
  if (err?.name === 'InvalidPDFException' || err?.name === 'PasswordException') return 'invalid';
  return 'network';
}

/**
 * Ask whether this user may still read the book. Demo-store books are decided
 * by the demo store; everything else by the server (small JSON endpoint).
 */
async function probeBookAccess(bookId: string, token: string | null): Promise<AccessProbeResult> {
  const authority = resolveAccessAuthority({
    demoMode: IS_DEMO_MOCK_MODE,
    demoAccess: IS_DEMO_MOCK_MODE ? getDemoBookAccess(bookId) : 'unknown',
    serverReachable: isApiReachableFromPage(),
  });
  if (authority !== 'ask-server') return authority;
  try {
    const res = await fetch(`${API_BASE_URL}/api/books/${encodeURIComponent(bookId)}/processing-status`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return classifyAccessProbe(res.status);
  } catch {
    return classifyAccessProbe(null);
  }
}
import {
  ChevronLeft,
  ChevronRight,
  ZoomIn,
  ZoomOut,
  Maximize2,
  Minimize2,
  RotateCcw,
  FileText,
  Loader2,
  AlertTriangle,
  Upload,
} from 'lucide-react';

if (typeof window !== 'undefined') {
  pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorker;
}

interface PdfVisualReaderProps {
  bookId: string;
  fileUrl?: string | null;
  totalPages?: number;
  initialPage?: number;
  /** Called whenever the viewer's page changes, with the PDF's real page count. */
  onPageChange?: (page: number, totalPages: number) => void;
  /** External navigation (note "Jump", bookmark): a new nonce moves the viewer to `page`. */
  pageRequest?: { page: number; nonce: number } | null;
  /** Active Search Inside Book query to temporarily highlight on the rendered page. */
  searchQuery?: string;
  /** Saved user highlights for this book. */
  highlights?: HighlightItem[];
  /** Save a new text highlight on the current PDF page. */
  onCreateHighlight?: (payload: { text: string; color: HighlightColor; pageNumber: number }) => Promise<void>;
  /** Whether the current page is bookmarked by the user. */
  isBookmarked?: boolean;
}

const HIGHLIGHT_RGBA: Record<HighlightColor, string> = {
  amber: 'rgba(251, 191, 36, 0.36)',
  sage: 'rgba(134, 239, 172, 0.36)',
  rose: 'rgba(253, 164, 175, 0.38)',
  sky: 'rgba(147, 197, 253, 0.38)',
};

export const PdfVisualReader: React.FC<PdfVisualReaderProps> = ({
  bookId,
  fileUrl,
  totalPages: propTotalPages,
  initialPage = 1,
  onPageChange,
  pageRequest,
  searchQuery = '',
  highlights = [],
  onCreateHighlight,
  isBookmarked = false,
}) => {
  const [currentPage, setCurrentPage] = useState<number>(initialPage);
  const [totalPages, setTotalPages] = useState<number>(propTotalPages || 1);
  const [scale, setScale] = useState<number>(1.2);
  const [loading, setLoading] = useState<boolean>(true);
  const [rendering, setRendering] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [isMissingBinary, setIsMissingBinary] = useState<boolean>(false);
  const [errorKind, setErrorKind] = useState<PdfErrorKind | null>(null);
  const [selectedText, setSelectedText] = useState<string>('');
  const [savingHighlight, setSavingHighlight] = useState<boolean>(false);
  const [highlightError, setHighlightError] = useState<string | null>(null);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const { user } = useAuth();
  const userId = user?.id ?? null;

  const viewerContainerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const pdfDocRef = useRef<any>(null);
  const renderTaskRef = useRef<any>(null);
  const loadSeqRef = useRef<number>(0);

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const toggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement && viewerContainerRef.current) {
        await viewerContainerRef.current.requestFullscreen();
      } else if (document.fullscreenElement) {
        await document.exitFullscreen();
      }
    } catch (err) {
      console.warn('[Elunè] Fullscreen request failed:', err);
    }
  };

  const initPdf = async (customFile?: File) => {
    const loadSeq = ++loadSeqRef.current;
    if (pdfDocRef.current) {
      pdfDocRef.current.destroy().catch(() => {});
      pdfDocRef.current = null;
    }
    setLoading(true);
    setError(null);
    setErrorKind(null);
    setIsMissingBinary(false);

    try {
      let pdfSource: any = null;
      const token = typeof window !== 'undefined' ? window.localStorage.getItem('elune_token') : null;

      if (customFile) {
        // Explicit local file chosen by the user on this device. Cached only for a
        // logged-in user, scoped to (user, book); guests read it in memory only.
        if (!customFile.name.toLowerCase().endsWith('.pdf')) {
          setErrorKind('invalid');
          setError('Please choose a PDF file.');
          setLoading(false);
          return;
        }
        await saveLocalPdfFile(bookId, customFile, userId);
        const buffer = await customFile.arrayBuffer();
        pdfSource = { data: new Uint8Array(buffer) };
      } else {
        // 1. Cached copy for exactly this (user, book). No "latest PDF" fallback.
        const localBlob = await getLocalPdfFile(bookId, userId);
        if (localBlob) {
          // The server must still allow access; an explicit 401/403/404 purges the copy.
          const probe = await probeBookAccess(bookId, token);
          if (decideCachedPdfUse(probe) === 'purge') {
            await removeLocalPdfFile(bookId, userId);
            setErrorKind('denied');
            setError('You no longer have access to this book.');
            setLoading(false);
            return;
          }
          const buffer = localBlob instanceof Blob ? await localBlob.arrayBuffer() : localBlob;
          pdfSource = { data: new Uint8Array(buffer) };
        }

        // 2. The stored file, through the permission-checked stream endpoint only.
        if (!pdfSource && fileUrl) {
          pdfSource = {
            url: `${API_BASE_URL}/api/books/${encodeURIComponent(bookId)}/file`,
            httpHeaders: token ? { Authorization: `Bearer ${token}` } : undefined,
            withCredentials: false,
          };
        }
      }

      if (!pdfSource || (!pdfSource.url && !pdfSource.data)) {
        setIsMissingBinary(true);
        setLoading(false);
        return;
      }

      const loadingTask = pdfjsLib.getDocument({
        ...pdfSource,
        useSystemFonts: true,
        isEvalSupported: false,
      });

      const doc = await loadingTask.promise;
      if (loadSeq !== loadSeqRef.current) {
        // The user switched books while this one was loading: never show it.
        doc.destroy().catch(() => {});
        return;
      }
      pdfDocRef.current = doc;
      setTotalPages(doc.numPages);
      // Clamp the current page to this document's real range. The saved reading
      // position (initialPage) may exceed a re-extracted / different page count,
      // which would make getPage throw "Invalid page request".
      setCurrentPage((p) => Math.min(Math.max(1, p), doc.numPages));
      setLoading(false);
    } catch (err: any) {
      if (loadSeq !== loadSeqRef.current) return;
      console.error('Failed to load visual PDF document:', err);
      const kind = classifyPdfLoadError(err);
      setErrorKind(kind);
      setError(PDF_ERROR_MESSAGES[kind]);
      setLoading(false);
    }
  };

  // Load PDF Document
  useEffect(() => {
    let isMounted = true;
    initPdf();

    return () => {
      isMounted = false;
      if (pdfDocRef.current) {
        pdfDocRef.current.destroy().catch(() => {});
        pdfDocRef.current = null;
      }
      loadSeqRef.current++; // invalidate any in-flight load for the previous book
    };
  }, [bookId, fileUrl, userId]);

  // Navigate on an external request once the document is loaded (clamped to its range).
  useEffect(() => {
    if (!pageRequest || loading || !pdfDocRef.current) return;
    const max = pdfDocRef.current.numPages || 1;
    setCurrentPage(Math.min(Math.max(1, pageRequest.page), max));
  }, [pageRequest?.nonce, loading]);

  // Report every real page change immediately (independent of whether the page
  // render finishes or is cancelled by a quicker navigation).
  const onPageChangeRef = useRef(onPageChange);
  onPageChangeRef.current = onPageChange;
  useEffect(() => {
    if (loading || !pdfDocRef.current) return;
    onPageChangeRef.current?.(currentPage, pdfDocRef.current.numPages);
  }, [currentPage, loading]);

  const applyTextLayerHighlights = () => {
    const container = textLayerRef.current;
    if (!container) return;
    const spans = Array.from(container.querySelectorAll<HTMLSpanElement>('span'));
    const q = searchQuery.trim().replace(/\s+/g, ' ').toLowerCase();
    const pageHighlights = highlights.filter((h) => (h.pageNumber || 1) === currentPage);

    // Clear all existing highlight classes
    for (const span of spans) {
      span.classList.remove('hl-amber', 'hl-sage', 'hl-rose', 'hl-sky', 'hl-search', 'hl-search-active');
      span.style.backgroundColor = '';
    }

    if (!spans.length) return;

    // Build normalized page text with span character ranges for accurate multi-span matching.
    let normText = '';
    const ranges: { span: HTMLSpanElement; start: number; end: number }[] = [];
    for (const span of spans) {
      const piece = (span.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (!piece) continue;
      if (normText.length > 0 && !normText.endsWith(' ')) {
        normText += ' ';
      }
      const start = normText.length;
      normText += piece;
      const end = normText.length;
      ranges.push({ span, start, end });
    }

    const markRange = (matchStart: number, matchEnd: number, cls: string) => {
      for (const r of ranges) {
        if (r.end > matchStart && r.start < matchEnd) {
          r.span.classList.add(cls);
        }
      }
    };

    // Apply saved highlights first
    for (const hl of pageHighlights) {
      const hlNorm = hl.text.replace(/\s+/g, ' ').trim().toLowerCase();
      if (!hlNorm) continue;
      const cls = `hl-${hl.color}`;
      let from = 0;
      let matched = false;
      while (from < normText.length) {
        const idx = normText.indexOf(hlNorm, from);
        if (idx === -1) break;
        markRange(idx, idx + hlNorm.length, cls);
        matched = true;
        from = idx + Math.max(1, hlNorm.length);
      }
      if (!matched && hlNorm.length >= 6) {
        for (const r of ranges) {
          const t = (r.span.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
          if (t.length >= 6 && hlNorm.includes(t)) {
            r.span.classList.add(cls);
          }
        }
      }
    }

    // Apply search highlights (visually distinct from permanent highlights)
    if (q) {
      let from = 0;
      let first = true;
      while (from < normText.length) {
        const idx = normText.indexOf(q, from);
        if (idx === -1) break;
        markRange(idx, idx + q.length, first ? 'hl-search-active' : 'hl-search');
        first = false;
        from = idx + Math.max(1, q.length);
      }
    }
  };

  useEffect(() => {
    applyTextLayerHighlights();
  }, [searchQuery, highlights, currentPage, rendering]);

  // Render Page on Canvas + selectable PDF.js text layer
  useEffect(() => {
    if (!pdfDocRef.current || loading) return;

    let isCancelled = false;
    setRendering(true);
    setSelectedText('');

    async function renderPage() {
      try {
        if (renderTaskRef.current) {
          renderTaskRef.current.cancel();
        }

        const doc = pdfDocRef.current;
        const pageNum = Math.min(Math.max(1, currentPage), doc.numPages || 1);
        const page = await doc.getPage(pageNum);
        if (isCancelled) return;

        const canvas = canvasRef.current;
        if (!canvas) return;

        const viewport = page.getViewport({ scale });
        const context = canvas.getContext('2d');
        if (!context) return;

        canvas.height = viewport.height;
        canvas.width = viewport.width;

        const renderContext = {
          canvasContext: context,
          viewport,
        };

        const renderTask = page.render(renderContext);
        renderTaskRef.current = renderTask;

        await renderTask.promise;
        if (isCancelled) return;

        // Render the selectable text layer for highlight & selection support.
        // PDF.js v3.x: renderTextLayer({ textContentSource, container, viewport }) → { promise }
        const textContainer = textLayerRef.current;
        if (textContainer) {
          try {
            textContainer.innerHTML = '';
            // Explicitly size + position the overlay to match the canvas pixel-for-pixel.
            textContainer.style.width = `${viewport.width}px`;
            textContainer.style.height = `${viewport.height}px`;
            textContainer.style.setProperty('--scale-factor', String(scale));

            const textContent = await page.getTextContent();
            if (isCancelled) return;

            const renderTextLayer = (pdfjsLib as any).renderTextLayer;
            if (typeof renderTextLayer === 'function') {
              const task = renderTextLayer({
                textContentSource: textContent,
                container: textContainer,
                viewport,
                textDivs: [],
              });
              // Both v3.x (returns {promise}) and direct-promise shapes:
              await (task?.promise ?? task);
            }
          } catch (tlErr) {
            // Text layer failure must NOT block the page render — log and continue.
            console.warn('[Elunè] Text layer render failed:', tlErr);
          }
        }

        if (!isCancelled) {
          setRendering(false);
          applyTextLayerHighlights();
        }
      } catch (err: any) {
        if (err.name !== 'RenderingCancelledException') {
          console.error('Error rendering page:', err);
        }
        if (!isCancelled) {
          setRendering(false);
        }
      }
    }

    renderPage();

    return () => {
      isCancelled = true;
      if (renderTaskRef.current) {
        renderTaskRef.current.cancel();
      }
    };
  }, [currentPage, scale, loading]);

  // Keyboard navigation
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        goToNext();
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        goToPrev();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [currentPage, totalPages]);

  const goToNext = () => {
    if (currentPage < totalPages) {
      setCurrentPage((p) => p + 1);
    }
  };

  const goToPrev = () => {
    if (currentPage > 1) {
      setCurrentPage((p) => p - 1);
    }
  };

  const handleTextSelection = () => {
    if (!onCreateHighlight) return;
    const sel = window.getSelection()?.toString().trim() || '';
    if (sel.length >= 2) {
      setSelectedText(sel.slice(0, 1800));
      setHighlightError(null);
    } else {
      setSelectedText('');
    }
  };

  const handleSaveHighlight = async (color: HighlightColor) => {
    if (!onCreateHighlight || !selectedText || savingHighlight) return;
    setSavingHighlight(true);
    setHighlightError(null);
    try {
      await onCreateHighlight({ text: selectedText, color, pageNumber: currentPage });
      setSelectedText('');
      window.getSelection()?.removeAllRanges();
    } catch (err: any) {
      setHighlightError(err?.message || 'Could not save highlight.');
    } finally {
      setSavingHighlight(false);
    }
  };

  const handlePageInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseInt(e.target.value, 10);
    if (!isNaN(val) && val >= 1 && val <= totalPages) {
      setCurrentPage(val);
    }
  };

  if (loading) {
    return (
      <div className="py-24 text-center space-y-4 bg-white rounded-3xl p-8 border border-[#E8DFD3] max-w-2xl mx-auto shadow-xs">
        <div className="w-14 h-14 rounded-2xl bg-[#F7EFE2] text-[#8C7355] flex items-center justify-center mx-auto border border-[#E8DFD3]">
          <Loader2 className="w-7 h-7 animate-spin text-[#8C7355]" />
        </div>
        <h3 className="font-serif-literata text-xl font-bold text-[#2C2421]">
          Preparing Visual Page Viewer…
        </h3>
        <p className="text-xs text-[#665A4F] max-w-sm mx-auto">
          Rendering high-fidelity pages directly from your document archive.
        </p>
      </div>
    );
  }

  if (errorKind === 'denied' || errorKind === 'network') {
    return (
      <div
        role="alert"
        className="py-12 px-6 text-center space-y-4 bg-[#FAF7F2] rounded-3xl p-8 border border-[#E8DFD3] max-w-xl mx-auto my-6 shadow-xs"
      >
        <div className="w-14 h-14 rounded-2xl bg-amber-100/80 text-amber-900 flex items-center justify-center mx-auto border border-amber-200 shadow-2xs">
          <AlertTriangle className="w-7 h-7 text-[#8C7355]" aria-hidden="true" />
        </div>
        <h3 className="font-serif-literata text-xl font-bold text-[#2C2421]">
          {errorKind === 'denied' ? 'Access denied' : 'Could not load the PDF'}
        </h3>
        <p className="text-xs sm:text-sm text-[#665A4F] max-w-md mx-auto leading-relaxed">{error}</p>
        {errorKind === 'network' && (
          <button
            type="button"
            onClick={() => initPdf()}
            className="inline-flex items-center gap-2 px-6 py-3 rounded-2xl bg-[#2C2421] hover:bg-[#433832] text-white text-xs font-semibold"
          >
            Try again
          </button>
        )}
      </div>
    );
  }

  if (isMissingBinary || error) {
    // On production (server-hosted books), show a server-appropriate error message
    // instead of a local file picker that won't work on mobile.
    const isServerHosted = fileUrl && !fileUrl.startsWith('blob:') && !fileUrl.startsWith('file:');
    return (
      <div className="py-12 px-6 text-center space-y-5 bg-[#FAF7F2] rounded-3xl p-8 border border-[#E8DFD3] max-w-xl mx-auto my-6 shadow-xs">
        <div className="w-14 h-14 rounded-2xl bg-amber-100/80 text-amber-900 flex items-center justify-center mx-auto border border-amber-200 shadow-2xs">
          <FileText className="w-7 h-7 text-[#8C7355]" />
        </div>
        <div className="space-y-2">
          <h3 className="font-serif-literata text-xl font-bold text-[#2C2421]">
            {isServerHosted ? 'PDF Could Not Be Loaded' : 'Halaman PDF Siap Ditampilkan'}
          </h3>
          <p className="text-xs sm:text-sm text-[#665A4F] max-w-md mx-auto leading-relaxed">
            {isServerHosted
              ? 'The PDF file for this book could not be loaded from the server. Please try again or contact the administrator.'
              : 'Untuk membaca dan melihat visualisasi halaman buku ini secara utuh, silakan muat file PDF dokumen dari perangkat Anda satu kali. File akan langsung disimpan di browser untuk dibaca seterusnya.'}
          </p>
          {error && (
            <p role="alert" className="text-xs text-red-700">
              {error}
            </p>
          )}
        </div>

        {isServerHosted ? (
          <button
            type="button"
            onClick={() => initPdf()}
            className="inline-flex items-center gap-2 px-6 py-3 rounded-2xl bg-[#2C2421] hover:bg-[#433832] text-white text-xs font-semibold cursor-pointer transition-all shadow-xs"
          >
            Try again
          </button>
        ) : (
          <div>
            <label className="inline-flex items-center gap-2 px-6 py-3 rounded-2xl bg-[#2C2421] hover:bg-[#433832] text-white text-xs font-semibold cursor-pointer transition-all shadow-xs hover:scale-[1.02]">
              <Upload className="w-4 h-4" />
              <span>Pilih File PDF untuk Membaca</span>
              <input
                type="file"
                accept=".pdf"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) {
                    initPdf(file);
                  }
                }}
              />
            </label>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      ref={viewerContainerRef}
      className={
        isFullscreen
          ? 'space-y-4 bg-[#FAF7F2] p-4 sm:p-6 h-screen overflow-y-auto flex flex-col'
          : 'space-y-6'
      }
    >
      {/* Notice Banner */}
      <div className="bg-[#FAF7F2] border border-[#E8DFD3] rounded-2xl p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-xs shrink-0">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-white border border-[#E8DFD3] flex items-center justify-center text-[#8C7355] shrink-0">
            <FileText className="w-4 h-4" />
          </div>
          <div>
            <span className="font-bold text-[#2C2421]">Physical Document Scan (Visual Mode)</span>
            <p className="text-[#8C7355] text-[11px]">
              Select text directly on the page to highlight, or use zoom &amp; page controls below.
            </p>
          </div>
        </div>

        {/* Zoom & View Controls */}
        <div className="flex items-center gap-1.5 self-end sm:self-auto bg-white border border-[#E8DFD3] rounded-xl p-1 shadow-2xs">
          <button
            type="button"
            onClick={() => setScale((s) => Math.max(0.7, Number((s - 0.15).toFixed(2))))}
            className="p-1.5 rounded-lg text-[#665A4F] hover:text-[#2C2421] hover:bg-[#FAF7F2] transition-colors cursor-pointer"
            title="Zoom Out"
            aria-label="Zoom Out"
          >
            <ZoomOut className="w-4 h-4" />
          </button>
          <span className="text-[11px] font-mono font-bold text-[#8C7355] px-1.5">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setScale((s) => Math.min(2.5, Number((s + 0.15).toFixed(2))))}
            className="p-1.5 rounded-lg text-[#665A4F] hover:text-[#2C2421] hover:bg-[#FAF7F2] transition-colors cursor-pointer"
            title="Zoom In"
            aria-label="Zoom In"
          >
            <ZoomIn className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setScale(1.2)}
            className="p-1.5 rounded-lg text-[#665A4F] hover:text-[#2C2421] hover:bg-[#FAF7F2] transition-colors cursor-pointer"
            title="Reset Zoom (120%)"
            aria-label="Reset Zoom"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
          <div className="h-4 w-px bg-[#E8DFD3] mx-0.5" />
          <button
            type="button"
            onClick={toggleFullscreen}
            className="p-1.5 rounded-lg text-[#665A4F] hover:text-[#2C2421] hover:bg-[#FAF7F2] transition-colors cursor-pointer"
            title={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
            aria-label={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
          >
            {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {/* Sticky Highlight Selection Action Bar */}
      {selectedText && onCreateHighlight && (
        <div className="sticky top-20 z-30 bg-white/95 backdrop-blur-md border border-[#8C7355]/40 rounded-2xl px-4 py-2.5 shadow-md flex flex-wrap items-center justify-between gap-3 text-xs">
          <span className="text-[#665A4F] truncate max-w-xs sm:max-w-md">
            Highlight: <strong className="text-[#2C2421] font-serif-literata">“{selectedText}”</strong>
          </span>
          <div className="flex items-center gap-2">
            {(
              [
                { color: 'amber', label: 'Amber', cls: 'bg-amber-300 border-amber-500' },
                { color: 'sage', label: 'Sage', cls: 'bg-emerald-300 border-emerald-500' },
                { color: 'rose', label: 'Rose', cls: 'bg-rose-300 border-rose-500' },
                { color: 'sky', label: 'Sky', cls: 'bg-sky-300 border-sky-500' },
              ] as { color: HighlightColor; label: string; cls: string }[]
            ).map((c) => (
              <button
                key={c.color}
                type="button"
                disabled={savingHighlight}
                onClick={() => handleSaveHighlight(c.color)}
                className={`w-6 h-6 rounded-full border-2 ${c.cls} hover:scale-110 transition-transform disabled:opacity-50 cursor-pointer`}
                title={`Highlight in ${c.label}`}
                aria-label={`Highlight in ${c.label}`}
              />
            ))}
            <button
              type="button"
              onClick={() => {
                setSelectedText('');
                window.getSelection()?.removeAllRanges();
              }}
              className="text-[11px] text-[#8C7355] hover:text-[#2C2421] ml-1 cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {highlightError && (
        <p role="alert" className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2">
          {highlightError}
        </p>
      )}

      {/* Main Canvas Viewer */}
      <div className="relative bg-[#FAF7F2] border border-[#E8DFD3] rounded-3xl p-4 sm:p-8 flex flex-col items-center justify-center min-h-[380px] sm:min-h-[600px] overflow-auto shadow-inner">
        {rendering && (
          <div className="absolute inset-0 bg-[#FAF7F2]/60 backdrop-blur-2xs flex items-center justify-center z-10 rounded-3xl">
            <div className="flex items-center gap-2 bg-white px-4 py-2 rounded-xl border border-[#E8DFD3] shadow-xs text-xs font-semibold text-[#8C7355]">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Rendering page {currentPage}...</span>
            </div>
          </div>
        )}

        <div
          className="relative inline-block"
          onMouseUp={handleTextSelection}
          onTouchEnd={handleTextSelection}
        >
          {isBookmarked && (
            <div
              title={`Page ${currentPage} is bookmarked`}
              aria-label={`Page ${currentPage} is bookmarked`}
              data-bookmark-ribbon
              className="absolute -top-1 right-6 z-20 pointer-events-none select-none drop-shadow-sm"
            >
              <svg width="28" height="42" viewBox="0 0 28 42" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M2 0H26V39L14 30L2 39V0Z" fill="#8C7355" stroke="#2C2421" strokeWidth="1.5" />
              </svg>
            </div>
          )}
          <canvas
            ref={canvasRef}
            className="rounded-xl shadow-lg border border-black/10 bg-white transition-transform block"
            style={{ maxWidth: 'none' }}
          />
          <div
            ref={textLayerRef}
            className="elune-pdf-textlayer"
            style={{ top: 0, left: 0 }}
          />
        </div>
      </div>

      {/* Floating Bottom Page Bar */}
      <div className="sticky bottom-6 flex items-center justify-center z-20">
        <div className="bg-white/95 backdrop-blur-md border border-[#E8DFD3] rounded-2xl px-4 py-2 shadow-lg flex items-center gap-4 text-xs">
          <button
            disabled={currentPage <= 1}
            onClick={goToPrev}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border border-[#E8DFD3] bg-[#FAF7F2] text-[#2C2421] font-semibold disabled:opacity-30 hover:bg-[#E8DFD3] transition-colors"
          >
            <ChevronLeft className="w-4 h-4" />
            <span className="hidden sm:inline">Prev Page</span>
          </button>

          <div className="flex items-center gap-1.5 text-xs text-[#2C2421]">
            <span>Page</span>
            <input
              type="number"
              min={1}
              max={totalPages}
              value={currentPage}
              onChange={handlePageInput}
              className="w-14 px-2 py-1 rounded-lg border border-[#E8DFD3] bg-[#FAF7F2] text-center font-mono font-bold text-[#8C7355] focus:outline-hidden focus:border-[#8C7355]"
            />
            <span className="text-[#8C7355] font-mono">/ {totalPages}</span>
          </div>

          <button
            disabled={currentPage >= totalPages}
            onClick={goToNext}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border border-[#E8DFD3] bg-[#FAF7F2] text-[#2C2421] font-semibold disabled:opacity-30 hover:bg-[#E8DFD3] transition-colors"
          >
            <span className="hidden sm:inline">Next Page</span>
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
};
