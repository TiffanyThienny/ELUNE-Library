import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useReader } from '../context/ReaderContext';
import { useAuth } from '../context/AuthContext';
import { bookService } from '../services/api';
import { ScanText, Loader2 } from 'lucide-react';

/** Jobs above this many pages need an explicit confirmation (they can take a long time). */
export const OCR_CONFIRM_PAGES = 50;

interface Counts { total: number; pending: number; done: number; empty: number; failed: number; textLayer: number; ocr: number }

/**
 * Text recognition for pages without a text layer. Shown only when some pages
 * need OCR (or a job is running). Only the owner (or an admin) can start it; a
 * page range keeps tests and large books under control, and large jobs need an
 * explicit confirmation. Progress comes from the server's per-page records.
 */
export const OcrPanel: React.FC = () => {
  const { book, loadBook } = useReader();
  const { user } = useAuth();
  const [counts, setCounts] = useState<Counts | null>(null);
  const [running, setRunning] = useState(false);
  const [supported, setSupported] = useState(true);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [confirmLarge, setConfirmLarge] = useState<number | null>(null);
  const bookIdRef = useRef<string | null>(null);
  bookIdRef.current = book?.id || null;

  const canRun = !!book && !!user && (book.uploadedBy === user.id || user.role === 'ADMIN');

  const refresh = useCallback(async () => {
    if (!book) return null;
    const id = book.id;
    try {
      const res = await bookService.getOcrStatus(id);
      if (bookIdRef.current !== id) return null;
      setSupported(res.data.supported);
      setCounts(res.data.job?.pages || null);
      setRunning(res.data.job?.state === 'running');
      setNote(res.data.processingError);
      return res.data;
    } catch (err: any) {
      if (bookIdRef.current === id) setError(err?.message || 'OCR status could not be loaded.');
      return null;
    }
  }, [book?.id]);

  useEffect(() => {
    setCounts(null); setRunning(false); setError(null); setConfirmLarge(null); setFrom(''); setTo('');
    refresh();
  }, [book?.id]);

  // Poll while a job runs; reload the book when it finishes so summary / Q&A / notes see the new text.
  useEffect(() => {
    if (!running || !book) return;
    const id = book.id;
    const t = setInterval(async () => {
      const s = await refresh();
      if (s && s.job?.state !== 'running') {
        clearInterval(t);
        if (bookIdRef.current === id) loadBook(id);
      }
    }, 2500);
    return () => clearInterval(t);
  }, [running, book?.id]);

  if (!book || !counts) return null;
  const needs = counts.pending + counts.failed;
  if (needs === 0 && !running) return null;

  const start = async (confirmed = false) => {
    if (!book || running) return;
    setError(null);
    const fromPage = from ? parseInt(from, 10) : undefined;
    const toPage = to ? parseInt(to, 10) : undefined;
    const span = (toPage || book.totalPages) - (fromPage || 1) + 1;
    const estimate = Math.min(needs, span);
    if (!confirmed && estimate > OCR_CONFIRM_PAGES) {
      setConfirmLarge(estimate);
      return;
    }
    setConfirmLarge(null);
    try {
      const res = await bookService.startOcr(book.id, { fromPage, toPage });
      setRunning(res.data.ocr?.state === 'running');
      await refresh();
    } catch (err: any) {
      setError(err?.message || 'OCR could not be started.');
    }
  };

  return (
    <div className="p-3 rounded-2xl border border-[#E8DFD3] bg-[#FAF7F2] space-y-2" data-ocr-panel>
      <p className="text-xs font-bold text-[#2C2421] flex items-center gap-1.5">
        <ScanText className="w-3.5 h-3.5" /> Text recognition (OCR)
      </p>
      <p className="text-[11px] text-[#665A4F]" data-ocr-counts>
        {counts.textLayer} page(s) have a text layer, {counts.ocr} recognized by OCR, {counts.pending} waiting
        {counts.failed ? `, ${counts.failed} failed` : ''}{counts.empty ? `, ${counts.empty} without text (blank or image-only)` : ''} — of {counts.total}.
      </p>
      {running ? (
        <p className="text-[11px] text-amber-900 flex items-center gap-1.5" role="status">
          <Loader2 className="w-3.5 h-3.5 animate-spin" /> {note || 'Recognizing text...'}
        </p>
      ) : !supported ? (
        <p className="text-[11px] text-amber-900">OCR is not available on this server.</p>
      ) : canRun ? (
        <div className="space-y-2">
          <div className="flex items-center gap-1.5 text-[11px] text-[#665A4F]">
            <span>Pages</span>
            <input aria-label="OCR from page" type="number" min={1} max={book.totalPages} value={from} onChange={(e) => setFrom(e.target.value)} placeholder="1"
              className="w-16 px-2 py-1 rounded-lg border border-[#E8DFD3] bg-white" />
            <span>to</span>
            <input aria-label="OCR to page" type="number" min={1} max={book.totalPages} value={to} onChange={(e) => setTo(e.target.value)} placeholder={String(book.totalPages)}
              className="w-16 px-2 py-1 rounded-lg border border-[#E8DFD3] bg-white" />
          </div>
          {confirmLarge !== null ? (
            <div className="space-y-1.5" role="alertdialog" aria-label="Confirm large OCR job">
              <p className="text-[11px] text-amber-900">This will recognize up to {confirmLarge} pages and can take a long time. Continue?</p>
              <div className="flex gap-2">
                <button onClick={() => start(true)} className="px-3 py-1.5 rounded-lg bg-[#2C2421] text-white text-[11px] font-semibold">Yes, recognize {confirmLarge} pages</button>
                <button onClick={() => setConfirmLarge(null)} className="px-3 py-1.5 rounded-lg border border-[#E8DFD3] text-[11px] font-semibold">Cancel</button>
              </div>
            </div>
          ) : (
            <button onClick={() => start(false)} className="w-full px-3 py-2 rounded-xl bg-[#2C2421] text-white text-xs font-semibold">
              Run text recognition
            </button>
          )}
        </div>
      ) : (
        <p className="text-[11px] text-[#665A4F]">Only the owner of this book can run text recognition.</p>
      )}
      {error && <p role="alert" className="text-[11px] text-red-700">{error}</p>}
    </div>
  );
};
