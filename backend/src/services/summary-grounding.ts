/**
 * Grounding checks for AI book summaries.
 *
 * A summary is only accepted when it demonstrably comes from the book:
 *  - every page reference "(p. N)" must point at a real page of the book;
 *  - sentences that cite pages must share content words with those pages;
 *  - most content words of the summary must occur somewhere in the book text;
 *  - a whole-book summary must cite pages from across the book, not only its start.
 * Words of the title and author are ignored, so a summary built from metadata
 * alone (title + author + generic phrases) cannot pass.
 *
 * Text coverage:
 *  - 'text'         the book's page text covers (almost) every page: all checks run on all sentences.
 *  - 'partial-text' only some pages have text yet (OCR still running / incomplete, PDF read directly):
 *                   citations are valid for any page of the PDF; sentences that cite pages WITH text
 *                   are checked against that text, the others only by page range.
 *  - 'pages-only'   no page text at all: only page ranges / coverage can be checked.
 */
import type { GeneratedSummary } from './ai.service';

export interface GroundingReport {
  method: 'text' | 'partial-text' | 'pages-only';
  citedPages: number[];
  removedPages: number[];
  citedSentences: number;
  supportedCitedSentences: number;
  contentWords: number;
  contentWordsInBook: number;
  wordRatio: number;
  /** Pages with text / pages of the PDF. */
  textCoverage: number;
}

export interface GroundingResult { ok: boolean; reason?: string; summary: GeneratedSummary; report: GroundingReport }

/** Page text must cover at least this share of the PDF's pages to be treated as the whole book. */
export const FULL_TEXT_COVERAGE = 0.9;

const CITATION = /\s*\((?:p|pp|hal|hlm|page|pages|halaman)\.?\s*(\d+(?:\s*(?:,|–|-|—|dan|and)\s*\d+)*)\)/gi;

/** Lower-case letter words of 4+ letters (any script). */
export const contentWords = (text: string): string[] =>
  (text.toLowerCase().replace(CITATION, ' ').match(/\p{L}{4,}/gu) || []);

/** Page numbers in one citation list; "12-14" is a range. */
function pagesOf(list: string): number[] {
  const out: number[] = [];
  for (const part of list.split(/\s*(?:,|dan|and)\s*/i)) {
    const [a, b] = part.split(/\s*[–—-]\s*/).map((n) => parseInt(n, 10));
    if (!Number.isFinite(a)) continue;
    if (Number.isFinite(b) && b >= a && b - a <= 30) for (let n = a; n <= b; n++) out.push(n);
    else out.push(a);
  }
  return out;
}

const sentencesOf = (t: string) => t.match(/[^.!?]+(?:[.!?]+(?:\s*\([^)]*\))?|$)/g) || [t];
const arr = (x: unknown): any[] => (Array.isArray(x) ? x : []);
const str = (x: unknown): string => (typeof x === 'string' ? x.trim() : '');

/**
 * @param pageTexts page number -> text; may cover only part of the book (or nothing, when the PDF is read directly).
 * @param totalPages pages in the PDF (citations outside 1..totalPages are invalid).
 */
export function checkSummaryGrounding(
  summary: GeneratedSummary,
  opts: { pageTexts: Map<number, string>; totalPages: number; title: string; author: string }
): GroundingResult {
  const hasText = opts.pageTexts.size > 0;
  const textCoverage = opts.totalPages > 0 ? Math.min(1, opts.pageTexts.size / opts.totalPages) : hasText ? 1 : 0;
  const fullText = hasText && (opts.totalPages <= 0 || textCoverage >= FULL_TEXT_COVERAGE);
  // With the whole text, a page without text (blank) cannot be the source of a claim.
  const validPage = (n: number) => n >= 1 && (opts.totalPages <= 0 || n <= opts.totalPages) && (!fullText || opts.pageTexts.has(n));
  const meta = new Set(contentWords(`${opts.title} ${opts.author}`));
  const bookVocab = new Set<string>();
  const pageVocab = new Map<number, Set<string>>();
  const docFreq = new Map<string, number>();
  for (const [n, t] of opts.pageTexts) {
    const w = new Set(contentWords(t));
    pageVocab.set(n, w);
    for (const x of w) {
      bookVocab.add(x);
      docFreq.set(x, (docFreq.get(x) || 0) + 1);
    }
  }
  const commonLimit = Math.max(2, Math.floor(opts.pageTexts.size * 0.1));

  const cited = new Set<number>();
  const removed = new Set<number>();
  let citedSentences = 0;
  let supported = 0;
  let words = 0;
  let inBook = 0;

  const clean = (text: unknown): string => {
    if (typeof text !== 'string') return '';
    // Citations contain "p." — hide them while splitting sentences, so a citation stays with its sentence.
    const lists: string[] = [];
    const masked = text.replace(CITATION, (_w, list: string) => ` \u0001${lists.push(list) - 1}\u0002`);
    for (const ms of sentencesOf(masked)) {
      const nums = [...ms.matchAll(/\u0001(\d+)\u0002/g)].flatMap((m) => pagesOf(lists[Number(m[1])]));
      const s = ms.replace(/\u0001\d+\u0002/g, ' ');
      const own = contentWords(s).filter((w) => !meta.has(w));
      const good = nums.filter(validPage);
      // OCR page boundaries are fuzzy: a claim may start on the page before or after.
      const near = new Set<string>();
      for (const n of good) for (const k of [n - 1, n, n + 1]) for (const w of pageVocab.get(k) || []) near.add(w);
      // Only sentences whose text can be compared count towards the word ratio: with the whole
      // text every sentence; with partial text only those citing pages that have text.
      if (hasText && (fullText || near.size > 0)) {
        words += own.length;
        inBook += own.filter((w) => bookVocab.has(w)).length;
      }
      // Only distinctive book words (on 1 to 10% of pages) can show that a page supports a
      // claim: function words like "yang" or "the" are on every page, and words that are not
      // in the book at all (paraphrase) are judged by the book-wide word ratio instead.
      const distinctive = [...new Set(own)].filter((w) => { const df = docFreq.get(w) || 0; return df >= 1 && df <= commonLimit; });
      if (good.length && near.size && distinctive.length) {
        citedSentences++;
        const hits = distinctive.filter((w) => near.has(w)).length;
        if (hits >= Math.max(1, Math.ceil(distinctive.length * 0.3))) supported++;
      }
    }
    // Invalid page numbers are removed from the text, valid ones normalised to "(p. N)".
    return text.replace(CITATION, (_w, list: string) => {
      const nums = pagesOf(list);
      const keep = [...new Set(nums.filter(validPage))];
      nums.filter((n) => !validPage(n)).forEach((n) => removed.add(n));
      keep.forEach((n) => cited.add(n));
      if (!keep.length) return '';
      return ` (${keep.length > 1 ? 'pp' : 'p'}. ${keep.join(', ')})`;
    }).trim();
  };

  const s: any = summary || {};
  const cleaned: GeneratedSummary = {
    quickOverview: clean(s.quickOverview),
    chapters: arr(s.chapters)
      .map((c: any) => ({ title: str(c?.title), summary: clean(c?.summary) }))
      .filter((c) => c.title && c.summary),
    importantConcepts: arr(s.importantConcepts)
      .map((c: any) => ({ title: str(c?.title), explanation: clean(c?.explanation) }))
      .filter((c) => c.title && c.explanation),
    importantDetails: arr(s.importantDetails).map(clean).filter(Boolean),
    keyTakeaways: arr(s.keyTakeaways).map(clean).filter(Boolean),
    conclusion: clean(s.conclusion),
    mainIdeas: arr(s.mainIdeas).map(clean).filter(Boolean),
  };
  if (!cleaned.mainIdeas!.length) delete cleaned.mainIdeas;
  if (!cleaned.conclusion) delete cleaned.conclusion;

  const report: GroundingReport = {
    method: fullText ? 'text' : hasText ? 'partial-text' : 'pages-only',
    citedPages: [...cited].sort((a, b) => a - b),
    removedPages: [...removed].sort((a, b) => a - b),
    citedSentences,
    supportedCitedSentences: supported,
    contentWords: words,
    contentWordsInBook: inBook,
    wordRatio: hasText && words ? Math.round((inBook / words) * 100) / 100 : 0,
    textCoverage: Math.round(textCoverage * 1000) / 1000,
  };

  const fail = (reason: string): GroundingResult => ({ ok: false, reason, summary: cleaned, report });
  const sections = (cleaned.chapters?.length || 0) + (cleaned.mainIdeas?.length || 0);
  if (!cleaned.quickOverview || sections === 0) return fail('The summary is empty or incomplete (no overview or no chapter-by-chapter summary).');
  // The new (chapter) structure has six sections; each must have content.
  if (cleaned.chapters?.length) {
    const missing = [
      !cleaned.importantConcepts.length && 'importantConcepts',
      !cleaned.importantDetails?.length && 'importantDetails',
      !cleaned.keyTakeaways.length && 'keyTakeaways',
      !cleaned.conclusion && 'conclusion',
    ].filter(Boolean);
    if (missing.length) return fail(`The summary is incomplete: ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} empty (every section needs content with page citations).`);
  }
  const citable = fullText ? opts.pageTexts.size : opts.totalPages || opts.pageTexts.size;
  if (report.citedPages.length < Math.min(3, citable)) return fail(`The summary cites only ${report.citedPages.length} valid page(s) of the book.`);
  // A whole-book summary must reach across the book (front matter / index aside).
  if (opts.totalPages >= 20 && report.citedPages.length) {
    const first = report.citedPages[0];
    const last = report.citedPages[report.citedPages.length - 1];
    if (first > opts.totalPages * 0.4 || last < opts.totalPages * 0.6) {
      return fail(`The summary only cites pages ${first}-${last} of ${opts.totalPages}; it must cover the whole book, with citations from its beginning to its end.`);
    }
  }
  if (fullText) {
    if (report.wordRatio < 0.7) return fail(`Only ${Math.round(report.wordRatio * 100)}% of the summary's words occur in the book text.`);
  }
  // Cited statements are checked against the pages they cite (with partial text: only those whose pages have text).
  const minChecked = fullText ? 1 : 3;
  if (citedSentences >= minChecked && supported / citedSentences < 0.6) {
    return fail(`Only ${supported} of ${citedSentences} cited statements match the text of the pages they cite.`);
  }
  return { ok: true, summary: cleaned, report };
}
