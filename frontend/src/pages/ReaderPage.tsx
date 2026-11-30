import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useParams, useSearchParams, Link } from 'react-router-dom';
import { useReader } from '../context/ReaderContext';
import { bookService } from '../services/api';
import { LoadingState } from '../components/LoadingState';
import { AudioPlayer } from '../components/AudioPlayer';
import { NotePanel } from '../components/NotePanel';
import { HighlightPanel } from '../components/HighlightPanel';
import { SummaryPanel } from '../components/SummaryPanel';
import { AIChat } from '../components/AIChat';
import { ProgressBar } from '../components/ProgressBar';
import { PdfVisualReader } from '../components/PdfVisualReader';
import { searchInChapters } from '../utils/bookSearch';
import {
  Bookmark as BookmarkIcon,
  FileText,
  MessageSquare,
  ArrowLeft,
  Search,
  ChevronUp,
  ChevronDown,
  X,
  Highlighter,
} from 'lucide-react';

export const ReaderPage: React.FC = () => {
  const { bookId } = useParams<{ bookId: string }>();
  const [searchParams] = useSearchParams();

  const {
    book,
    chapters,
    currentPage,
    progressPercentage,
    loading,
    error,
    loadBook,
    setPdfPage,
    togglePageBookmark,
    isPageBookmarked,
    pageRequest,
    requestPdfPage,
    highlights,
    addHighlight,
  } = useReader();
  const [bookmarkError, setBookmarkError] = useState<string | null>(null);
  const [bookmarkBusy, setBookmarkBusy] = useState(false);

  // Search Inside Book
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);

  const searchResults = useMemo(
    () => (searchOpen ? searchInChapters(chapters, searchInput) : []),
    [searchOpen, chapters, searchInput]
  );

  useEffect(() => {
    setActiveMatchIdx(0);
  }, [searchInput]);

  const jumpToSearchResult = (idx: number) => {
    if (searchResults.length === 0) return;
    const wrapped = ((idx % searchResults.length) + searchResults.length) % searchResults.length;
    setActiveMatchIdx(wrapped);
    requestPdfPage(searchResults[wrapped].pageNumber);
  };

  const onToggleBookmark = async () => {
    if (bookmarkBusy) return;
    setBookmarkBusy(true);
    setBookmarkError(null);
    try {
      await togglePageBookmark(currentPage);
    } catch (err: any) {
      setBookmarkError(err?.message || 'The bookmark could not be saved.');
    } finally {
      setBookmarkBusy(false);
    }
  };

  const [activeTab, setActiveTab] = useState<'notes' | 'highlights' | 'summary' | 'chat'>('summary');

  // Load book data
  useEffect(() => {
    if (bookId) {
      loadBook(bookId);
    }
  }, [bookId]);

  // While the book is being processed (e.g. OCR), poll its status and reload when
  // processing ends. Without this the reader stayed on "Preparing your book..."
  // until the user refreshed the page by hand.
  const [processingNote, setProcessingNote] = useState<string | null>(null);
  const processingBookId = book?.processingStatus === 'PROCESSING' ? book.id : null;
  useEffect(() => {
    if (!processingBookId) {
      setProcessingNote(null);
      return;
    }
    let cancelled = false;
    const timer = setInterval(async () => {
      try {
        const res = await bookService.getProcessingStatus(processingBookId);
        if (cancelled) return;
        setProcessingNote(res.data?.processingError || null);
        if (res.data?.processingStatus && res.data.processingStatus !== 'PROCESSING') {
          clearInterval(timer);
          loadBook(processingBookId);
        }
      } catch {
        // Transient failure: keep polling; an auth/access error surfaces on reload.
      }
    }, 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [processingBookId]);

  // Jump to a specific page when opened from a bookmark or note (?page=N). Applied
  // only AFTER this book has loaded: loadBook restores the saved reading position,
  // which used to overwrite the requested page (every link opened at the last page read).
  const appliedPageLinkRef = useRef<string | null>(null);
  useEffect(() => {
    const page = parseInt(searchParams.get('page') || '', 10);
    if (loading || !book || book.id !== bookId || isNaN(page) || page < 1) return;
    const key = `${bookId}:${page}:${searchParams.toString()}`;
    if (appliedPageLinkRef.current === key) return; // once per link, not on every re-render
    appliedPageLinkRef.current = key;
    requestPdfPage(page);
  }, [searchParams, loading, book?.id, bookId]);

  if (loading) {
    return <LoadingState message="Opening book in comfortable reader sanctuary..." fullPage />;
  }

  if (error || !book) {
    return (
      <div className="max-w-xl mx-auto px-4 py-20 text-center">
        <h2 className="font-serif-literata text-2xl font-bold text-[#2C2421] mb-2">
          Unable to Open Reader
        </h2>
        <p className="text-xs text-[#665A4F] mb-6">{error || 'Book content could not be retrieved.'}</p>
        <Link
          to="/library"
          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#2C2421] text-white text-xs font-semibold"
        >
          <ArrowLeft className="w-4 h-4" />
          Back to Library
        </Link>
      </div>
    );
  }

  const pageBookmarked = isPageBookmarked(currentPage);

  return (
    <div className="min-h-screen bg-[#FAF7F2] flex flex-col">
      {/* Reader Sub-Header */}
      <header className="bg-white border-b border-[#E8DFD3] sticky top-16 z-30 px-4 py-2.5 shadow-2xs">
        <div className="max-w-7xl mx-auto flex items-center justify-between">
          <div className="flex items-center gap-3">
            <Link
              to={`/book/${book.id}`}
              className="p-1.5 text-[#8C7355] hover:text-[#2C2421] hover:bg-[#FAF7F2] rounded-xl transition-colors"
              title="Return to Book Overview"
            >
              <ArrowLeft className="w-4 h-4" />
            </Link>
            <div>
              <h2 className="font-serif-literata font-bold text-sm text-[#2C2421] line-clamp-1">
                {book.title}
              </h2>
              <span className="text-[11px] text-[#8C7355] font-medium">
                {`Page ${currentPage} of ${book.totalPages}`}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-3">
            {/* Search Inside Book */}
            <button
              type="button"
              onClick={() => setSearchOpen((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold transition-colors shadow-2xs cursor-pointer ${
                searchOpen
                  ? 'bg-[#2C2421] text-white border-[#2C2421]'
                  : 'bg-white border-[#E8DFD3] hover:bg-[#FAF7F2] text-[#2C2421]'
              }`}
              title="Search inside this book"
            >
              <Search className={`w-3.5 h-3.5 ${searchOpen ? 'text-white' : 'text-[#8C7355]'}`} />
              <span className="hidden sm:inline">Search</span>
            </button>

            {/* Bookmark the current PDF page */}
            <button
              onClick={onToggleBookmark}
              disabled={bookmarkBusy}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold transition-colors shadow-2xs ${
                pageBookmarked
                  ? 'bg-[#2C2421] text-white border-[#2C2421]'
                  : 'bg-white border-[#E8DFD3] hover:bg-[#FAF7F2] text-[#2C2421]'
              }`}
              title={pageBookmarked ? 'Remove bookmark on this page' : 'Bookmark this page'}
            >
              <BookmarkIcon className={`w-3.5 h-3.5 ${pageBookmarked ? 'fill-current' : 'text-[#8C7355]'}`} />
              <span className="hidden sm:inline">{pageBookmarked ? 'Bookmarked' : 'Bookmark'}</span>
            </button>

            <div className="hidden md:block w-32" title={`Reading Progress: ${Math.round(progressPercentage)}% completed`}>
              <ProgressBar progress={progressPercentage} label="Progress" showPercent />
            </div>
          </div>
        </div>
      </header>

      {book.processingStatus === 'PROCESSING' && (
        <p role="status" className="max-w-7xl mx-auto w-full px-4 pt-3 text-xs text-amber-900">
          {processingNote || book.processingError || 'Text recognition (OCR) is running.'} The PDF can be read meanwhile;
          summary, questions and notes use the recognized text once it is finished. This page updates automatically.
        </p>
      )}

      {bookmarkError && (
        <p role="alert" className="max-w-7xl mx-auto w-full px-4 pt-3 text-xs text-red-700">
          {bookmarkError}
        </p>
      )}

      {/* Search Inside Book Bar */}
      {searchOpen && (
        <div className="bg-white border-b border-[#E8DFD3] px-4 py-3 shadow-2xs">
          <div className="max-w-7xl mx-auto space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="w-4 h-4 text-[#8C7355] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  autoFocus
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && searchResults.length > 0) {
                      jumpToSearchResult(e.shiftKey ? activeMatchIdx - 1 : activeMatchIdx + 1);
                    }
                  }}
                  placeholder="Search words or sentences inside this book..."
                  className="w-full pl-9 pr-8 py-2 rounded-xl border border-[#E8DFD3] bg-[#FAF7F2] text-xs text-[#2C2421] placeholder-[#A69888] focus:outline-hidden focus:border-[#8C7355]"
                />
                {searchInput && (
                  <button
                    type="button"
                    onClick={() => setSearchInput('')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#A69888] hover:text-[#2C2421] cursor-pointer"
                    aria-label="Clear search query"
                    title="Clear search query"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              <span className="text-xs font-mono text-[#8C7355] px-2">
                {searchInput.trim()
                  ? searchResults.length > 0
                    ? `${activeMatchIdx + 1} of ${searchResults.length}`
                    : '0 matches'
                  : 'Type to search'}
              </span>

              <button
                type="button"
                disabled={searchResults.length === 0}
                onClick={() => jumpToSearchResult(activeMatchIdx - 1)}
                className="p-2 rounded-xl border border-[#E8DFD3] bg-[#FAF7F2] text-[#2C2421] hover:bg-[#E8DFD3] disabled:opacity-40 cursor-pointer"
                title="Previous match"
                aria-label="Previous match"
              >
                <ChevronUp className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={searchResults.length === 0}
                onClick={() => jumpToSearchResult(activeMatchIdx + 1)}
                className="p-2 rounded-xl border border-[#E8DFD3] bg-[#FAF7F2] text-[#2C2421] hover:bg-[#E8DFD3] disabled:opacity-40 cursor-pointer"
                title="Next match"
                aria-label="Next match"
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setSearchOpen(false);
                  setSearchInput('');
                }}
                className="p-2 rounded-xl border border-[#E8DFD3] text-[#8C7355] hover:text-[#2C2421] cursor-pointer"
                title="Close search"
                aria-label="Close search"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            {searchInput.trim() && searchResults.length > 0 && (
              <div className="max-h-48 overflow-y-auto divide-y divide-[#F2ECE1] border border-[#E8DFD3] rounded-2xl bg-white shadow-sm">
                {searchResults.map((res, idx) => {
                  // Bold the matched portion within the snippet
                  const snip = res.snippet;
                  const matchLower = res.matchText.toLowerCase();
                  const snipLower = snip.toLowerCase();
                  const mIdx = snipLower.indexOf(matchLower);
                  const before = mIdx >= 0 ? snip.slice(0, mIdx) : snip;
                  const match = mIdx >= 0 ? snip.slice(mIdx, mIdx + res.matchText.length) : '';
                  const after = mIdx >= 0 ? snip.slice(mIdx + res.matchText.length) : '';
                  return (
                    <button
                      key={res.id}
                      type="button"
                      onClick={() => jumpToSearchResult(idx)}
                      className={`w-full text-left px-3.5 py-2.5 text-xs transition-colors flex items-start justify-between gap-3 cursor-pointer ${
                        idx === activeMatchIdx
                          ? 'bg-[#F4EBD9] border-l-2 border-[#8C7355]'
                          : 'hover:bg-[#FAF7F2]'
                      }`}
                    >
                      <span className="text-[#2C2421] leading-relaxed">
                        <span className="font-semibold text-[#8C7355] mr-1.5 text-[10px] uppercase tracking-wide">
                          {res.chapterTitle}
                        </span>
                        <br />
                        <span className="text-[#665A4F]">
                          {before}
                          <mark className="bg-amber-200/80 text-[#2C2421] font-semibold rounded px-0.5 not-italic">
                            {match}
                          </mark>
                          {after}
                        </span>
                      </span>
                      <span className="text-[10px] font-mono text-[#8C7355] bg-[#FAF7F2] border border-[#E8DFD3] px-1.5 py-0.5 rounded-lg shrink-0 mt-0.5">
                        p.{res.pageNumber}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            {searchInput.trim() && searchResults.length === 0 && (
              <div className="px-4 py-3 rounded-2xl border border-[#E8DFD3] bg-[#FAF7F2] text-xs text-[#665A4F]">
                {book.processingStatus === 'PROCESSING'
                  ? 'Text recognition is still running on this book. Search results will update automatically once finished.'
                  : `No matches found for "${searchInput.trim()}" inside this book.`}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Main Two-Column Reader Body */}
      <div className="flex-1 max-w-7xl mx-auto w-full px-4 sm:px-6 lg:px-8 py-8 flex flex-col lg:flex-row gap-8">
        {/* LEFT / MAIN PDF READING CANVAS */}
        <main className="flex-1 flex flex-col min-w-0">
          <div className="bg-white border border-[#E8DFD3] rounded-3xl p-4 sm:p-6 shadow-xs min-h-[600px]">
            <PdfVisualReader
              bookId={book.id}
              fileUrl={book.fileUrl}
              totalPages={book.totalPages}
              initialPage={currentPage}
              onPageChange={setPdfPage}
              pageRequest={pageRequest}
              searchQuery={searchOpen ? searchInput : ''}
              highlights={highlights}
              onCreateHighlight={addHighlight}
              isBookmarked={pageBookmarked}
            />
          </div>
        </main>

        {/* RIGHT / STUDY & AUDIO COMPANION SIDEBAR */}
        <aside className="w-full lg:w-96 flex flex-col gap-5">
          {/* Summary audio narration */}
          <AudioPlayer />

          {/* AI & Annotation Companion Container */}
          <div className="bg-white border border-[#E8DFD3] rounded-3xl p-4 shadow-xs space-y-4">
            {/* Tool Tabs */}
            <div className="grid grid-cols-4 gap-1 bg-[#FAF7F2] border border-[#E8DFD3] p-1 rounded-2xl">
              <button
                onClick={() => setActiveTab('summary')}
                title="AI Summary of this book"
                className={`py-2 rounded-xl text-xs font-semibold transition-all flex flex-col items-center justify-center gap-0.5 cursor-pointer ${
                  activeTab === 'summary'
                    ? 'bg-[#2C2421] text-white shadow-2xs'
                    : 'text-[#8C7355] hover:text-[#2C2421]'
                }`}
              >
                <FileText className="w-3.5 h-3.5" />
                <span className="text-[10px]">Summary</span>
              </button>

              <button
                onClick={() => setActiveTab('chat')}
                title="Ask about this book"
                className={`py-2 rounded-xl text-xs font-semibold transition-all flex flex-col items-center justify-center gap-0.5 cursor-pointer ${
                  activeTab === 'chat'
                    ? 'bg-[#2C2421] text-white shadow-2xs'
                    : 'text-[#8C7355] hover:text-[#2C2421]'
                }`}
              >
                <MessageSquare className="w-3.5 h-3.5" />
                <span className="text-[10px]">Q&A</span>
              </button>

              <button
                onClick={() => setActiveTab('notes')}
                title="Notes for this book"
                className={`py-2 rounded-xl text-xs font-semibold transition-all flex flex-col items-center justify-center gap-0.5 cursor-pointer ${
                  activeTab === 'notes'
                    ? 'bg-[#2C2421] text-white shadow-2xs'
                    : 'text-[#8C7355] hover:text-[#2C2421]'
                }`}
              >
                <BookmarkIcon className="w-3.5 h-3.5" />
                <span className="text-[10px]">Notes</span>
              </button>

              <button
                onClick={() => setActiveTab('highlights')}
                title="Text highlights for this book"
                className={`py-2 rounded-xl text-xs font-semibold transition-all flex flex-col items-center justify-center gap-0.5 cursor-pointer ${
                  activeTab === 'highlights'
                    ? 'bg-[#2C2421] text-white shadow-2xs'
                    : 'text-[#8C7355] hover:text-[#2C2421]'
                }`}
              >
                <Highlighter className="w-3.5 h-3.5" />
                <span className="text-[10px]">Highlight</span>
              </button>
            </div>

            {/* Tab Body */}
            <div>
              {activeTab === 'summary' && <SummaryPanel />}
              {activeTab === 'chat' && <AIChat />}
              {activeTab === 'notes' && <NotePanel />}
              {activeTab === 'highlights' && <HighlightPanel />}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
};
