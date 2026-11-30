import React, { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { bookmarkService } from '../services/api';
import { Bookmark } from '../types';
import { LoadingState } from '../components/LoadingState';
import { EmptyState } from '../components/EmptyState';
import {
  Bookmark as BookmarkIcon,
  Trash2,
  ArrowUpRight,
  Search,
  X,
  SlidersHorizontal,
  ChevronDown,
} from 'lucide-react';

type SortKey = 'newest' | 'oldest' | 'title-asc' | 'title-desc';

export const BookmarksPage: React.FC = () => {
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const [loading, setLoading] = useState(true);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Filter & sort state
  const [searchQuery, setSearchQuery] = useState('');
  const [filterBookId, setFilterBookId] = useState('');
  const [sortBy, setSortBy] = useState<SortKey>('newest');
  const [filterDateFrom, setFilterDateFrom] = useState('');
  const [filterDateTo, setFilterDateTo] = useState('');
  const [showFilters, setShowFilters] = useState(false);

  const navigate = useNavigate();

  useEffect(() => {
    bookmarkService
      .getAllBookmarks()
      .then((res) => {
        if (!res.success || !Array.isArray(res.data?.bookmarks))
          throw new Error('Unexpected response from the server.');
        setBookmarks(res.data.bookmarks);
      })
      .catch((err) => setLoadError(err?.message || 'Your bookmarks could not be loaded.'))
      .finally(() => setLoading(false));
  }, []);

  const handleDelete = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setDeleteError(null);
    try {
      await bookmarkService.deleteBookmark(id);
      setBookmarks((prev) => prev.filter((x) => x.id !== id));
    } catch (err: any) {
      console.error('Failed to delete bookmark', err);
      setDeleteError(err?.message || 'The bookmark could not be deleted. Please try again.');
    }
  };

  const handleOpenBookmark = (bookmark: Bookmark) => {
    navigate(
      `/read/${bookmark.bookId}?chapterId=${bookmark.chapterId}&contentBlockId=${bookmark.contentBlockId}&page=${bookmark.pageNumber}`
    );
  };

  // Unique book list for filter dropdown
  const bookOptions = useMemo(() => {
    const seen = new Set<string>();
    return bookmarks
      .filter((bm) => {
        if (seen.has(bm.bookId)) return false;
        seen.add(bm.bookId);
        return true;
      })
      .map((bm) => ({
        id: bm.bookId,
        title: (bm as any).bookTitle || bm.book?.title || bm.bookId,
      }));
  }, [bookmarks]);

  // Computed filtered + sorted list
  const filteredBookmarks = useMemo(() => {
    let list = [...bookmarks];

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      list = list.filter(
        (bm) =>
          ((bm as any).bookTitle || bm.book?.title || '').toLowerCase().includes(q) ||
          ((bm as any).paragraphPreview || bm.contentBlock?.text || '').toLowerCase().includes(q) ||
          ((bm as any).chapterTitle || bm.chapter?.title || '').toLowerCase().includes(q) ||
          (bm.note || '').toLowerCase().includes(q)
      );
    }

    if (filterBookId) {
      list = list.filter((bm) => bm.bookId === filterBookId);
    }

    if (filterDateFrom) {
      list = list.filter((bm) => new Date(bm.createdAt) >= new Date(filterDateFrom));
    }

    if (filterDateTo) {
      const to = new Date(filterDateTo);
      to.setHours(23, 59, 59, 999);
      list = list.filter((bm) => new Date(bm.createdAt) <= to);
    }

    list.sort((a, b) => {
      if (sortBy === 'newest')
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      if (sortBy === 'oldest')
        return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      const aTitle = ((a as any).bookTitle || a.book?.title || '').toLowerCase();
      const bTitle = ((b as any).bookTitle || b.book?.title || '').toLowerCase();
      if (sortBy === 'title-asc') return aTitle.localeCompare(bTitle);
      return bTitle.localeCompare(aTitle);
    });

    return list;
  }, [bookmarks, searchQuery, filterBookId, sortBy, filterDateFrom, filterDateTo]);

  const hasActiveFilters =
    searchQuery.trim() || filterBookId || filterDateFrom || filterDateTo || sortBy !== 'newest';

  const resetFilters = () => {
    setSearchQuery('');
    setFilterBookId('');
    setFilterDateFrom('');
    setFilterDateTo('');
    setSortBy('newest');
  };

  const SORT_LABELS: Record<SortKey, string> = {
    newest: 'Newest first',
    oldest: 'Oldest first',
    'title-asc': 'Book A → Z',
    'title-desc': 'Book Z → A',
  };

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-8">
      {/* Header */}
      <div className="border-b border-[#E8DFD3] pb-6">
        <div className="inline-flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-[#8C7355] mb-1">
          <BookmarkIcon className="w-3.5 h-3.5" />
          Paragraph Bookmarks
        </div>
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <div>
            <h1 className="font-serif-literata text-3xl font-bold text-[#2C2421]">
              Saved Bookmarks
            </h1>
            <p className="text-xs sm:text-sm text-[#665A4F] mt-1">
              Direct coordinates to individual paragraphs, synced with reader view and audio segments.
            </p>
          </div>
          <span className="text-xs font-mono text-[#8C7355] bg-[#FAF7F2] border border-[#E8DFD3] px-3 py-1.5 rounded-xl shrink-0">
            {bookmarks.length} saved
          </span>
        </div>
      </div>

      {/* Search & Filter Bar */}
      {!loading && !loadError && bookmarks.length > 0 && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            {/* Search */}
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-4 h-4 text-[#8C7355] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search by book, text, chapter, or note…"
                className="w-full pl-9 pr-8 py-2 rounded-xl border border-[#E8DFD3] bg-white text-xs text-[#2C2421] placeholder-[#A69888] focus:outline-none focus:border-[#8C7355] transition-colors"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#A69888] hover:text-[#2C2421]"
                  aria-label="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {/* Sort */}
            <div className="relative">
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as SortKey)}
                className="appearance-none pl-3 pr-8 py-2 rounded-xl border border-[#E8DFD3] bg-white text-xs text-[#2C2421] focus:outline-none focus:border-[#8C7355] cursor-pointer"
              >
                {(Object.keys(SORT_LABELS) as SortKey[]).map((k) => (
                  <option key={k} value={k}>
                    {SORT_LABELS[k]}
                  </option>
                ))}
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-[#8C7355] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>

            {/* Toggle filter panel */}
            <button
              type="button"
              onClick={() => setShowFilters((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-semibold transition-colors cursor-pointer ${
                showFilters || filterBookId || filterDateFrom || filterDateTo
                  ? 'bg-[#2C2421] text-white border-[#2C2421]'
                  : 'bg-white border-[#E8DFD3] text-[#2C2421] hover:bg-[#FAF7F2]'
              }`}
              title="Advanced filters"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Filters</span>
            </button>

            {/* Reset */}
            {hasActiveFilters && (
              <button
                type="button"
                onClick={resetFilters}
                className="inline-flex items-center gap-1 px-3 py-2 rounded-xl border border-[#E8DFD3] bg-white text-xs text-[#8C7355] hover:text-[#2C2421] transition-colors cursor-pointer"
              >
                <X className="w-3 h-3" />
                Reset
              </button>
            )}
          </div>

          {/* Expanded Filters */}
          {showFilters && (
            <div className="bg-[#FAF7F2] border border-[#E8DFD3] rounded-2xl p-4 flex flex-wrap gap-4 items-end">
              {/* Book filter */}
              <div className="flex flex-col gap-1 min-w-[180px] flex-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-[#8C7355]">
                  Filter by Book
                </label>
                <div className="relative">
                  <select
                    value={filterBookId}
                    onChange={(e) => setFilterBookId(e.target.value)}
                    className="w-full appearance-none pl-3 pr-8 py-2 rounded-xl border border-[#E8DFD3] bg-white text-xs text-[#2C2421] focus:outline-none focus:border-[#8C7355] cursor-pointer"
                  >
                    <option value="">All books</option>
                    {bookOptions.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.title}
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="w-3.5 h-3.5 text-[#8C7355] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                </div>
              </div>

              {/* Date range */}
              <div className="flex flex-col gap-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-[#8C7355]">
                  Saved From
                </label>
                <input
                  type="date"
                  value={filterDateFrom}
                  onChange={(e) => setFilterDateFrom(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[#E8DFD3] bg-white text-xs text-[#2C2421] focus:outline-none focus:border-[#8C7355]"
                />
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-[#8C7355]">
                  Saved Until
                </label>
                <input
                  type="date"
                  value={filterDateTo}
                  onChange={(e) => setFilterDateTo(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[#E8DFD3] bg-white text-xs text-[#2C2421] focus:outline-none focus:border-[#8C7355]"
                />
              </div>
            </div>
          )}

          {/* Results summary */}
          {hasActiveFilters && (
            <p className="text-[11px] text-[#8C7355]">
              Showing{' '}
              <span className="font-bold text-[#2C2421]">{filteredBookmarks.length}</span> of{' '}
              <span className="font-bold">{bookmarks.length}</span> bookmarks
            </p>
          )}
        </div>
      )}

      {deleteError && (
        <p role="alert" className="text-xs text-red-700">
          {deleteError}
        </p>
      )}

      {loading ? (
        <LoadingState message="Retrieving bookmarks..." />
      ) : loadError ? (
        <div role="alert" className="p-4 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800">
          Your bookmarks could not be loaded: {loadError}
        </div>
      ) : filteredBookmarks.length > 0 ? (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {filteredBookmarks.map((bm) => (
            <div
              key={bm.id}
              onClick={() => handleOpenBookmark(bm)}
              className="group cursor-pointer bg-white border border-[#E8DFD3] hover:border-[#8C7355] rounded-2xl p-5 shadow-2xs hover:shadow-xs transition-all flex flex-col justify-between"
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h3 className="font-serif-literata font-bold text-base text-[#2C2421] group-hover:text-[#8C7355] transition-colors line-clamp-1">
                      {((bm as any).bookTitle ?? bm.book?.title) || 'Untitled book'}
                    </h3>
                    <p className="text-xs text-[#665A4F]">
                      {((bm as any).chapterTitle ?? bm.chapter?.title)
                        ? `Chapter ${(bm as any).chapterNumber ?? bm.chapter?.chapterNumber}: ${(bm as any).chapterTitle ?? bm.chapter?.title}`
                        : `Page ${bm.pageNumber}`}
                    </p>
                  </div>
                  <span className="text-[10px] font-mono font-semibold text-[#8C7355] bg-[#FAF7F2] border border-[#E8DFD3] px-2 py-0.5 rounded-lg shrink-0">
                    Page {bm.pageNumber}
                  </span>
                </div>

                {((bm as any).paragraphPreview || bm.contentBlock?.text) && (
                  <p className="font-serif-literata text-xs text-[#2C2421] line-clamp-3 italic bg-[#FAF7F2] p-3 rounded-xl border border-[#F2ECE1]">
                    "{(bm as any).paragraphPreview || bm.contentBlock?.text}"
                  </p>
                )}

                {bm.note && (
                  <p className="text-xs text-[#8C7355] font-medium">
                    <span className="font-bold text-[#2C2421]">Note:</span> {bm.note}
                  </p>
                )}
              </div>

              <div className="mt-4 pt-3 border-t border-[#F2ECE1] flex items-center justify-between text-xs">
                <span className="text-[10px] text-[#A69888]">
                  Saved {new Date(bm.createdAt).toLocaleDateString()}
                </span>

                <div className="flex items-center gap-2">
                  <button
                    onClick={(e) => handleDelete(bm.id, e)}
                    className="p-1 text-stone-400 hover:text-red-600 transition-colors"
                    title="Delete bookmark"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                  <span className="inline-flex items-center gap-1 font-semibold text-[#2C2421] group-hover:text-[#8C7355]">
                    Open Reader <ArrowUpRight className="w-3.5 h-3.5" />
                  </span>
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : bookmarks.length > 0 ? (
        // Has bookmarks but filters returned nothing
        <div className="py-16 text-center space-y-3">
          <Search className="w-8 h-8 text-[#D9C8B4] mx-auto" />
          <p className="text-sm font-serif-literata font-semibold text-[#2C2421]">
            No bookmarks match your search.
          </p>
          <p className="text-xs text-[#8C7355]">Try adjusting your filters or search term.</p>
          <button
            type="button"
            onClick={resetFilters}
            className="mt-2 inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#2C2421] text-white text-xs font-semibold hover:bg-[#433832] transition-colors"
          >
            <X className="w-3.5 h-3.5" />
            Clear filters
          </button>
        </div>
      ) : (
        <EmptyState
          title="You haven't saved any bookmarks yet."
          subtitle="While reading, click the bookmark icon on any paragraph to save your exact position."
          actionText="Browse Library"
          actionOnClick={() => navigate('/explore')}
          icon={<BookmarkIcon className="w-7 h-7" />}
        />
      )}
    </div>
  );
};
