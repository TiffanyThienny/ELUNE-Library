import { Chapter } from '../types';

export interface BookSearchResult {
  id: string;
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;
  contentBlockId: string;
  pageNumber: number;
  snippet: string;
  matchText: string;
}

/**
 * Search for `rawQuery` inside a single book's chapters and content blocks.
 * Returns matches ordered by chapter and block index, with a focused snippet.
 */
export function searchInChapters(chapters: Chapter[], rawQuery: string, limit = 100): BookSearchResult[] {
  const query = rawQuery.trim();
  if (!query || !Array.isArray(chapters)) return [];

  const lowerQuery = query.toLowerCase();
  const results: BookSearchResult[] = [];

  for (const ch of chapters) {
    const blocks = ch.contentBlocks || [];
    for (const block of blocks) {
      const text = block.text || '';
      if (!text) continue;
      const lowerText = text.toLowerCase();
      let fromIndex = 0;
      let occurrence = 0;

      while (results.length < limit) {
        const idx = lowerText.indexOf(lowerQuery, fromIndex);
        if (idx === -1) break;

        const start = Math.max(0, idx - 48);
        const end = Math.min(text.length, idx + query.length + 72);
        const prefix = start > 0 ? '...' : '';
        const suffix = end < text.length ? '...' : '';
        const snippet = `${prefix}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`;

        results.push({
          id: `${block.id}:${occurrence}`,
          chapterId: ch.id,
          chapterNumber: ch.chapterNumber,
          chapterTitle: ch.title,
          contentBlockId: block.id,
          pageNumber: block.pageNumber || 1,
          snippet,
          matchText: text.slice(idx, idx + query.length),
        });

        occurrence += 1;
        fromIndex = idx + Math.max(1, query.length);
      }

      if (results.length >= limit) break;
    }
    if (results.length >= limit) break;
  }

  return results;
}
