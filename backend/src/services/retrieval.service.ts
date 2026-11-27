import { prisma } from '../config/prisma';

/**
 * Book-grounded retrieval for Q&A.
 *
 *  - Source: ONLY this book's content blocks (PDF text layer or OCR), each with its
 *    real page number and chapter. Never the title, description or another book.
 *  - Chunking: each page's text is split into overlapping chunks of about
 *    CHUNK_CHARS characters at sentence boundaries, keeping page + chapter.
 *  - Ranking: BM25 over query terms (Indonesian + English stopwords removed).
 *  - No match: an empty result, so the caller can say the book does not cover the
 *    question instead of sending unrelated pages to the model.
 */

export const CHUNK_CHARS = 1200;
export const CHUNK_OVERLAP = 200;

export interface BookChunk {
  pageNumber: number;
  chapterTitle: string;
  text: string;
}

export interface RankedChunk extends BookChunk {
  score: number;
}

const STOPWORDS = new Set(
  (
    // English
    'the a an and or of to in on at for with by from is are was were be been being this that these those it its as into about ' +
    'what when where which who whom whose why how does did do done can could would should will shall may might must has have had ' +
    'not no yes than then there their they them he she his her you your we our i me my mine there here also just very more most ' +
    // Indonesian
    'yang dan di ke dari untuk dengan pada dalam adalah ini itu atau juga oleh sebagai akan tidak bukan ada apa siapa kapan mana ' +
    'bagaimana mengapa kenapa berapa apakah bisa dapat harus sudah belum telah sedang masih lagi saja hanya karena jika kalau maka ' +
    'tentang terhadap antara setelah sebelum saat ketika para sang si nya kah lah pun buku halaman'
  ).split(/\s+/)
);

/** Lower-case word tokens without punctuation, accents normalized, stopwords removed. */
export function tokenize(text: string): string[] {
  return (text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

/** Split one page into overlapping chunks at sentence boundaries. */
export function chunkPage(text: string, size = CHUNK_CHARS, overlap = CHUNK_OVERLAP): string[] {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= size) return [clean];
  const sentences = clean.match(/[^.!?]+[.!?]+["')\]]?\s*|[^.!?]+$/g) || [clean];
  const chunks: string[] = [];
  let cur = '';
  for (const s of sentences) {
    if (cur && cur.length + s.length > size) {
      chunks.push(cur.trim());
      cur = cur.slice(Math.max(0, cur.length - overlap)); // carry context into the next chunk
    }
    // A single sentence longer than the chunk size is cut hard.
    if (s.length > size) {
      for (let i = 0; i < s.length; i += size - overlap) chunks.push(s.slice(i, i + size).trim());
      cur = '';
      continue;
    }
    cur += s;
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks;
}

/** BM25 ranking of chunks for a query. Chunks without any query term get score 0. */
export function rankChunks(chunks: BookChunk[], query: string, k1 = 1.4, b = 0.75): RankedChunk[] {
  const q = Array.from(new Set(tokenize(query)));
  if (q.length === 0 || chunks.length === 0) return chunks.map((c) => ({ ...c, score: 0 }));
  const docs = chunks.map((c) => tokenize(c.text));
  const avgLen = docs.reduce((n, d) => n + d.length, 0) / docs.length || 1;
  const df = new Map<string, number>();
  for (const t of q) df.set(t, docs.filter((d) => d.includes(t)).length);
  return chunks.map((c, i) => {
    const d = docs[i];
    let score = 0;
    for (const t of q) {
      const tf = d.filter((x) => x === t).length;
      if (!tf) continue;
      const n = df.get(t) || 0;
      const idf = Math.log(1 + (chunks.length - n + 0.5) / (n + 0.5));
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * d.length) / avgLen)));
    }
    return { ...c, score };
  });
}

export class RetrievalService {
  /** All chunks of one book, in page order. */
  async bookChunks(bookId: string): Promise<BookChunk[]> {
    const blocks = await prisma.contentBlock.findMany({
      where: { chapter: { bookId } },
      select: { text: true, pageNumber: true, chapter: { select: { title: true, chapterNumber: true } } },
      orderBy: [{ pageNumber: 'asc' }, { blockIndex: 'asc' }]
    });
    return blocks.flatMap((b) =>
      chunkPage(b.text).map((text) => ({ pageNumber: b.pageNumber, chapterTitle: b.chapter?.title || '', text }))
    );
  }

  /**
   * Most relevant chunks for a question, up to ~maxChars, returned in page order.
   * `hasText` = the book has any extracted text at all; `chunks` is empty when the
   * book has text but nothing matches the question.
   */
  async retrieve(bookId: string, question: string, maxChars = 9000): Promise<{ hasText: boolean; chunks: RankedChunk[] }> {
    const all = await this.bookChunks(bookId);
    if (all.length === 0) return { hasText: false, chunks: [] };
    const ranked = rankChunks(all, question).filter((c) => c.score > 0).sort((a, b) => b.score - a.score);
    const picked: RankedChunk[] = [];
    let used = 0;
    for (const c of ranked) {
      if (used + c.text.length > maxChars && picked.length > 0) break;
      picked.push(c);
      used += c.text.length;
    }
    picked.sort((a, b) => a.pageNumber - b.pageNumber);
    return { hasText: true, chunks: picked };
  }
}

/**
 * Keep only citations of pages that were actually given to the model. Returns the
 * answer with invented page references removed and the verified page list.
 */
export function verifyCitations(answer: string, providedPages: number[]): { answer: string; pages: number[]; removed: number[] } {
  const allowed = new Set(providedPages);
  const cited = new Set<number>();
  const removed = new Set<number>();
  const re = /\s*\((?:p|pp|hal|hlm|page|halaman)\.?\s*(\d+(?:\s*[,–-]\s*\d+)*)\)/gi;
  const cleaned = answer.replace(re, (whole, list: string) => {
    const nums = list.split(/\s*[,–-]\s*/).map((n) => parseInt(n, 10)).filter((n) => Number.isFinite(n));
    const keep = nums.filter((n) => allowed.has(n));
    nums.filter((n) => !allowed.has(n)).forEach((n) => removed.add(n));
    keep.forEach((n) => cited.add(n));
    return keep.length ? ` (p. ${keep.join(', ')})` : '';
  });
  return { answer: cleaned.trim(), pages: [...cited].sort((a, b) => a - b), removed: [...removed].sort((a, b) => a - b) };
}

export const retrievalService = new RetrievalService();
