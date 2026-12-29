import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { prisma } from '../config/prisma';
import { ENV } from '../config/env';
import { storageService } from './storage.service';
import { BlockType, ProcessingStatus, PageTextSource, PageTextStatus } from '@prisma/client';

/**
 * Page-level OCR with a pretrained engine.
 *
 *  - Every PDF page has a `book_pages` row. Pages that already have readable text
 *    (the PDF's text layer, extracted at upload) are DONE / TEXT_LAYER; only
 *    PENDING (and retryable FAILED) pages are sent to OCR, so mixed PDFs work and
 *    no page is OCR'd needlessly.
 *  - Engine: Tesseract 5 (`OCR_LANGUAGES`, default "ind+eng") reading PNG pages
 *    rendered by the built-in Windows.Data.Pdf API (scripts/render-pages-windows.ps1).
 *    `OCR_ENGINE=windows` keeps the older Windows.Media.Ocr path (English only here).
 *  - Idempotent: a page is claimed with a conditional update (status PENDING/FAILED
 *    -> DONE/EMPTY) in the same transaction that writes its text, so a page can never
 *    get its text twice, even if two jobs overlap.
 *  - Resumable: progress lives in the database, not in memory. After a restart the
 *    interrupted book is released from PROCESSING and a new start continues with the
 *    pages that are still PENDING/FAILED.
 *  - Retryable: a failed page keeps its error and attempt count and is retried on the
 *    next start until OCR_MAX_ATTEMPTS is reached.
 *  - Background: runs in-process after the HTTP request returns (202), one book at a
 *    time, in small batches. No queue dependency is added.
 */

export const OCR_BATCH_PAGES = Math.max(1, ENV.OCR_BATCH_PAGES);
const RENDER_SCRIPT = path.resolve(__dirname, '../../scripts/render-pages-windows.ps1');
const WINDOWS_OCR_SCRIPT = path.resolve(__dirname, '../../scripts/ocr-windows.ps1');
export const MIN_PAGE_CHARS = 20;

export type OcrState = 'idle' | 'running' | 'completed' | 'failed';

export interface OcrPageCounts {
  total: number;
  pending: number;
  done: number;
  empty: number;
  failed: number;
  textLayer: number;
  ocr: number;
}

export interface OcrJobStatus {
  state: OcrState;
  bookId: string;
  /** Pages processed so far in any job (DONE + EMPTY), from the database. */
  pagesDone: number;
  totalPages: number;
  /** Pages with readable text (text layer or OCR). */
  pagesWithText: number;
  /** Pages this job set out to process (PENDING / retryable FAILED in the requested range). */
  targetPages?: number;
  pages?: OcrPageCounts;
  engine?: string;
  language?: string;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
}

const jobs = new Map<string, OcrJobStatus>();
let activeBookId: string | null = null;

/** Simple in-memory queue: when another book is being OCR'd, enqueue instead of rejecting. */
const pendingQueue: { book: { id: string; fileUrl: string | null; totalPages: number }; range: { fromPage?: number; toPage?: number } }[] = [];

/** Process the next queued OCR job, if any. Called when the current job finishes. */
async function processNextQueued(): Promise<void> {
  if (activeBookId) return; // still busy
  const next = pendingQueue.shift();
  if (!next) return;
  try {
    await ocrService.start(next.book, next.range);
  } catch (err: any) {
    console.error(`[OCR QUEUE] Failed to start queued OCR for book ${next.book.id}:`, err?.message || err);
  }
}

// ---------- engine discovery ----------

let tesseractPathCache: string | null | undefined;
export function findTesseract(): string | null {
  if (tesseractPathCache !== undefined) return tesseractPathCache;
  const candidates = [
    ENV.TESSERACT_PATH,
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Tesseract-OCR', 'tesseract.exe'),
    'C:\\Program Files\\Tesseract-OCR\\tesseract.exe',
    'C:\\Program Files (x86)\\Tesseract-OCR\\tesseract.exe',
    '/usr/bin/tesseract',
    '/usr/local/bin/tesseract',
  ].filter(Boolean) as string[];
  tesseractPathCache = candidates.find((c) => fs.existsSync(c)) || null;
  return tesseractPathCache;
}

export function ocrEngineName(): 'tesseract' | 'windows' {
  if (ENV.OCR_ENGINE === 'windows') return 'windows';
  return findTesseract() ? 'tesseract' : 'windows';
}

let pdftoppmPathCache: string | null | undefined;
/** Poppler's pdftoppm renders PDF pages on Linux/macOS hosts (apt install poppler-utils). */
export function findPdftoppm(): string | null {
  if (pdftoppmPathCache !== undefined) return pdftoppmPathCache;
  const candidates = [ENV.PDFTOPPM_PATH, '/usr/bin/pdftoppm', '/usr/local/bin/pdftoppm', '/opt/homebrew/bin/pdftoppm'].filter(Boolean) as string[];
  pdftoppmPathCache = candidates.find((c) => fs.existsSync(c)) || null;
  return pdftoppmPathCache;
}

/**
 * Windows: pages are rendered by Windows.Data.Pdf (Tesseract or Windows OCR).
 * Linux/macOS: pages are rendered by pdftoppm and read by Tesseract.
 */
export const isOcrSupported = (): boolean => {
  if (process.platform !== 'win32') return Boolean(findTesseract() && findPdftoppm());
  return ocrEngineName() === 'tesseract' ? fs.existsSync(RENDER_SCRIPT) : fs.existsSync(WINDOWS_OCR_SCRIPT);
};

/** Render pages from..to to PNG files; same result shape on every platform. */
async function renderPages(pdfPath: string, dir: string, from: number, to: number): Promise<{ rendered: { page: number; file?: string; error?: string }[]; err: string }> {
  if (process.platform === 'win32') {
    const r = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', RENDER_SCRIPT, '-Pdf', pdfPath, '-OutDir', dir, '-From', String(from), '-To', String(to)], 10 * 60 * 1000);
    return { rendered: jsonLines(r.out).filter((j) => typeof j.page === 'number'), err: r.err };
  }
  const bin = findPdftoppm();
  if (!bin) throw new Error('pdftoppm (poppler-utils) is not installed.');
  // ~2000 px wide like the Windows renderer: an A5/A4 page at 200 dpi is 1170-1650 px; scale-to keeps it uniform.
  const r = await runProcess(bin, ['-png', '-r', '200', '-scale-to-x', '2000', '-scale-to-y', '-1', '-f', String(from), '-l', String(to), pdfPath, path.join(dir, 'p')], 10 * 60 * 1000);
  const files = new Map<number, string>();
  for (const f of fs.readdirSync(dir)) {
    const m = /^p-0*(\d+)\.png$/.exec(f);
    if (m) files.set(Number(m[1]), path.join(dir, f));
  }
  const rendered = [];
  for (let page = from; page <= to; page++) {
    rendered.push(files.has(page) ? { page, file: files.get(page) } : { page, error: r.code === 0 ? 'page not rendered' : `pdftoppm exit ${r.code}` });
  }
  return { rendered: files.size ? rendered : [], err: r.err };
}

function runProcess(cmd: string, args: string[], timeoutMs: number): Promise<{ out: string; err: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ out, err, code }); });
  });
}

const jsonLines = (out: string): any[] =>
  out.split(/\r?\n/).map((l) => l.trim().replace(/^\uFEFF/, '')).filter((l) => l.startsWith('{')).flatMap((l) => {
    try { return [JSON.parse(l)]; } catch { return []; }
  });

interface PageResult { page: number; text: string; error?: string }

/** Render pages to PNG and read each with Tesseract. */
async function ocrPagesTesseract(pdfPath: string, from: number, to: number): Promise<{ pages: PageResult[]; language: string }> {
  const tess = findTesseract();
  if (!tess) throw new Error('Tesseract is not installed.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elune-ocr-'));
  try {
    const { rendered, err } = await renderPages(pdfPath, dir, from, to);
    if (rendered.length === 0) throw new Error(`Page rendering produced no output${err ? `: ${err.trim().slice(0, 160)}` : ''}`);
    const pages: PageResult[] = [];
    for (const j of rendered) {
      if (j.error || !j.file) { pages.push({ page: j.page, text: '', error: `render: ${String(j.error || 'no file').slice(0, 160)}` }); continue; }
      const t = await runProcess(tess, [j.file, 'stdout', '-l', ENV.OCR_LANGUAGES, '--psm', '3'], 2 * 60 * 1000);
      if (t.code !== 0) pages.push({ page: j.page, text: '', error: `tesseract exit ${t.code}: ${t.err.trim().slice(0, 160)}` });
      else pages.push({ page: j.page, text: t.out });
    }
    return { pages, language: ENV.OCR_LANGUAGES };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Legacy engine: Windows.Media.Ocr (only the OCR languages installed in Windows). */
async function ocrPagesWindows(pdfPath: string, from: number, to: number): Promise<{ pages: PageResult[]; language: string }> {
  const r = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WINDOWS_OCR_SCRIPT, '-Pdf', pdfPath, '-From', String(from), '-To', String(to)], 15 * 60 * 1000);
  const lines = jsonLines(r.out);
  if (lines.some((j) => j.error === 'NO_OCR_ENGINE')) throw new Error('No Windows OCR language is installed.');
  const pages = lines.filter((j) => typeof j.page === 'number').map((j) => ({ page: j.page, text: String(j.text || ''), error: j.error }));
  if (pages.length === 0) throw new Error(`OCR helper produced no output${r.err ? `: ${r.err.trim().slice(0, 160)}` : ''}`);
  return { pages, language: lines.find((j) => j.done)?.language || 'unknown' };
}

/** Clean OCR line breaks into a readable paragraph per page. */
export function normalizePageText(text: string): string {
  return (text || '')
    .replace(/\f/g, ' ')
    .replace(/(\w)-\n(\w)/g, '$1$2') // join hyphenated line breaks
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Split a sorted page list into contiguous runs of at most `max` pages. */
export function contiguousBatches(pages: number[], max: number): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  for (const p of [...pages].sort((a, b) => a - b)) {
    const last = out[out.length - 1];
    if (last && p === last.to + 1 && last.to - last.from + 1 < max) last.to = p;
    else out.push({ from: p, to: p });
  }
  return out;
}

/**
 * Pages covered by the older batch chapters ("Pages X–Y") written before book_pages
 * existed; pages in such a range were processed even when they have no text.
 */
export function legacyOcrRanges(chapterTitles: string[]): { from: number; to: number }[] {
  return chapterTitles.flatMap((t) => {
    const m = /^Pages (\d+)[–-](\d+)$/.exec(t || '');
    return m ? [{ from: parseInt(m[1], 10), to: parseInt(m[2], 10) }] : [];
  });
}

/**
 * Initial status of each page from what is already stored, without OCR:
 * readable text -> DONE (TEXT_LAYER, or OCR when inside a legacy OCR range),
 * inside a legacy OCR range without text -> EMPTY, otherwise PENDING.
 */
export function classifyPages(totalPages: number, textCharsByPage: Map<number, number>, legacy: { from: number; to: number }[]) {
  const inLegacy = (p: number) => legacy.some((r) => p >= r.from && p <= r.to);
  return Array.from({ length: totalPages }, (_, i) => {
    const pageNumber = i + 1;
    const chars = textCharsByPage.get(pageNumber) || 0;
    if (chars >= MIN_PAGE_CHARS) return { pageNumber, status: PageTextStatus.DONE, source: inLegacy(pageNumber) ? PageTextSource.OCR : PageTextSource.TEXT_LAYER, textChars: chars };
    if (inLegacy(pageNumber)) return { pageNumber, status: PageTextStatus.EMPTY, source: PageTextSource.OCR, textChars: chars };
    return { pageNumber, status: PageTextStatus.PENDING, source: null, textChars: chars };
  });
}

async function fileSha256(p: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(p).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

/** Create the missing book_pages rows (idempotent; existing rows are never changed). */
export async function ensurePageRecords(book: { id: string; totalPages: number }, pdfPath?: string): Promise<void> {
  const existing = await prisma.bookPage.count({ where: { bookId: book.id } });
  if (existing >= book.totalPages) return;
  const [blocks, chapters] = await Promise.all([
    prisma.contentBlock.findMany({ where: { chapter: { bookId: book.id } }, select: { pageNumber: true, text: true } }),
    prisma.chapter.findMany({ where: { bookId: book.id }, select: { title: true } }),
  ]);
  const chars = new Map<number, number>();
  for (const b of blocks) chars.set(b.pageNumber, (chars.get(b.pageNumber) || 0) + (b.text || '').trim().length);
  const fileHash = pdfPath && fs.existsSync(pdfPath) ? await fileSha256(pdfPath) : null;
  const rows = classifyPages(book.totalPages, chars, legacyOcrRanges(chapters.map((c) => c.title)));
  await prisma.bookPage.createMany({
    data: rows.map((r) => ({ bookId: book.id, pageNumber: r.pageNumber, status: r.status, source: r.source, textChars: r.textChars, fileHash })),
    skipDuplicates: true,
  });
}

export async function pageCounts(bookId: string): Promise<OcrPageCounts> {
  const [byStatus, bySource] = await Promise.all([
    prisma.bookPage.groupBy({ by: ['status'], where: { bookId }, _count: { _all: true } }),
    prisma.bookPage.groupBy({ by: ['source'], where: { bookId, status: PageTextStatus.DONE }, _count: { _all: true } }),
  ]);
  const s = (st: PageTextStatus) => byStatus.find((x) => x.status === st)?._count._all || 0;
  const src = (x: PageTextSource) => bySource.find((y) => y.source === x)?._count._all || 0;
  const counts = { pending: s(PageTextStatus.PENDING), done: s(PageTextStatus.DONE), empty: s(PageTextStatus.EMPTY), failed: s(PageTextStatus.FAILED) };
  return { total: counts.pending + counts.done + counts.empty + counts.failed, ...counts, textLayer: src(PageTextSource.TEXT_LAYER), ocr: src(PageTextSource.OCR) };
}

async function resolvePdfPath(fileUrl: string | null): Promise<string> {
  const filename = fileUrl ? path.basename(fileUrl) : '';
  if (!filename.startsWith('book-') || path.extname(filename).toLowerCase() !== '.pdf') {
    throw Object.assign(new Error('This book has no stored PDF to process.'), { statusCode: 400, code: 'NO_PDF' });
  }
  const pdfPath = path.join(ENV.UPLOAD_DIR, filename);
  const resolved = await storageService.ensureLocalFile(filename, pdfPath);
  if (!resolved) throw Object.assign(new Error('The stored PDF file is missing.'), { statusCode: 404, code: 'NOT_FOUND' });
  return resolved;
}

async function nextChapterNumber(bookId: string): Promise<number> {
  const agg = await prisma.chapter.aggregate({ where: { bookId }, _max: { chapterNumber: true } });
  return (agg._max.chapterNumber || 0) + 1;
}

async function processBook(bookId: string, pdfPath: string, targets: number[]): Promise<void> {
  const job = jobs.get(bookId)!;
  const engine = ocrEngineName();
  try {
    for (const batch of contiguousBatches(targets, OCR_BATCH_PAGES)) {
      const pageNums = Array.from({ length: batch.to - batch.from + 1 }, (_, i) => batch.from + i);
      // Count the attempt before running it, so a crash mid-batch is still recorded.
      await prisma.bookPage.updateMany({ where: { bookId, pageNumber: { in: pageNums } }, data: { attempts: { increment: 1 } } });
      let result: { pages: PageResult[]; language: string };
      try {
        result = engine === 'tesseract' ? await ocrPagesTesseract(pdfPath, batch.from, batch.to) : await ocrPagesWindows(pdfPath, batch.from, batch.to);
      } catch (err: any) {
        const msg = String(err?.message || err).slice(0, 300);
        await prisma.bookPage.updateMany({
          where: { bookId, pageNumber: { in: pageNums }, status: { in: [PageTextStatus.PENDING, PageTextStatus.FAILED] } },
          data: { status: PageTextStatus.FAILED, error: msg, engine },
        });
        continue; // the next batch may still work; failed pages are retried on the next start
      }
      job.language = result.language;
      const readable = result.pages.map((p) => ({ ...p, text: normalizePageText(p.text) }));
      const withText = readable.filter((p) => !p.error && p.text.length >= MIN_PAGE_CHARS);
      const chapterId = withText.length
        ? (await prisma.chapter.create({ data: { bookId, chapterNumber: await nextChapterNumber(bookId), title: `Pages ${batch.from}–${batch.to}` } })).id
        : null;

      for (const p of readable) {
        if (!pageNums.includes(p.page)) continue;
        if (p.error) {
          await prisma.bookPage.updateMany({
            where: { bookId, pageNumber: p.page, status: { in: [PageTextStatus.PENDING, PageTextStatus.FAILED] } },
            data: { status: PageTextStatus.FAILED, error: p.error.slice(0, 300), engine },
          });
          continue;
        }
        const hasText = p.text.length >= MIN_PAGE_CHARS && chapterId;
        await prisma.$transaction(async (tx) => {
          // Claim the page: only a PENDING/FAILED page can move to DONE/EMPTY, and only once.
          const claimed = await tx.bookPage.updateMany({
            where: { bookId, pageNumber: p.page, status: { in: [PageTextStatus.PENDING, PageTextStatus.FAILED] } },
            data: {
              status: hasText ? PageTextStatus.DONE : PageTextStatus.EMPTY,
              source: PageTextSource.OCR,
              textChars: p.text.length,
              engine,
              language: result.language,
              error: null,
            },
          });
          if (claimed.count === 0 || !hasText) return; // already processed elsewhere, or blank/illegible: never invent text
          await tx.contentBlock.create({
            data: { chapterId: chapterId!, blockIndex: p.page, type: BlockType.PARAGRAPH, text: p.text, pageNumber: p.page, startOffset: 0, endOffset: p.text.length },
          });
        });
      }
      const counts = await pageCounts(bookId);
      job.pages = counts;
      job.pagesDone = counts.done + counts.empty;
      job.pagesWithText = counts.done;
      await prisma.book.update({ where: { id: bookId }, data: { processingError: `OCR in progress: ${job.pagesDone} of ${counts.total} pages processed.` } });
    }

    const counts = await pageCounts(bookId);
    const hasText = counts.done > 0;
    await prisma.book.update({
      where: { id: bookId },
      data: {
        processingStatus: hasText ? ProcessingStatus.READY : ProcessingStatus.FAILED,
        processingError: [
          hasText
            ? `Text available on ${counts.done} of ${counts.total} pages (${counts.textLayer} from the PDF text layer, ${counts.ocr} by OCR, ${engine} ${job.language || ''}).`.replace(' )', ')')
            : 'OCR ran but found no readable text on any page.',
          counts.empty ? `${counts.empty} page(s) blank or unreadable.` : '',
          counts.failed ? `${counts.failed} page(s) failed; start OCR again to retry them.` : '',
          counts.ocr ? 'OCR text can contain recognition errors.' : '',
        ].filter(Boolean).join(' '),
      },
    });
    job.pages = counts;
    job.pagesDone = counts.done + counts.empty;
    job.pagesWithText = counts.done;
    job.state = counts.failed > 0 && !hasText ? 'failed' : hasText ? 'completed' : 'failed';
    if (!hasText) job.error = counts.failed ? 'OCR failed on every page it tried.' : 'OCR found no readable text.';
  } catch (err: any) {
    console.error(`[OCR] Book ${bookId} failed:`, err?.message || err);
    job.state = 'failed';
    job.error = 'OCR stopped because of an internal error. Pages processed so far were kept; start OCR again to resume.';
    const counts = await pageCounts(bookId).catch(() => null);
    await prisma.book
      .update({ where: { id: bookId }, data: { processingStatus: counts && counts.done > 0 ? ProcessingStatus.READY : ProcessingStatus.FAILED, processingError: job.error } })
      .catch(() => {});
  } finally {
    job.finishedAt = new Date().toISOString();
    activeBookId = null;
    // Process next queued OCR job, if any.
    void processNextQueued();
  }
}

export const ocrService = {
  /** Live job (this process) merged with the durable page counts from the database. */
  async status(book: { id: string; totalPages: number; fileUrl?: string | null }): Promise<OcrJobStatus> {
    await ensurePageRecords(book);
    const counts = await pageCounts(book.id);
    const live = jobs.get(book.id);
    return {
      state: live?.state || (counts.pending + counts.failed === 0 ? (counts.done > 0 ? 'completed' : 'idle') : 'idle'),
      bookId: book.id,
      pagesDone: counts.done + counts.empty,
      totalPages: counts.total,
      pagesWithText: counts.done,
      pages: counts,
      engine: ocrEngineName(),
      ...(live ? { targetPages: live.targetPages, language: live.language, error: live.error, startedAt: live.startedAt, finishedAt: live.finishedAt } : {}),
    };
  },

  /**
   * Start (or resume / retry) OCR for the pages that need it. Caller must have
   * checked ownership. `range` limits the job to some pages (small tests, or a
   * user-approved part of a large book).
   */
  async start(
    book: { id: string; fileUrl: string | null; totalPages: number },
    range: { fromPage?: number; toPage?: number } = {}
  ): Promise<OcrJobStatus> {
    if (!isOcrSupported()) {
      throw Object.assign(new Error('OCR is not available on this server: it needs Tesseract (with the ' + ENV.OCR_LANGUAGES + ' models) and, on Linux/macOS, pdftoppm from poppler-utils.'), { statusCode: 501, code: 'OCR_UNAVAILABLE' });
    }
    const existing = jobs.get(book.id);
    if (existing?.state === 'running') return existing;
    if (activeBookId && activeBookId !== book.id) {
      // Queue the job instead of rejecting it outright.
      const alreadyQueued = pendingQueue.some((q) => q.book.id === book.id);
      if (!alreadyQueued) {
        pendingQueue.push({ book, range });
      }
      const position = pendingQueue.findIndex((q) => q.book.id === book.id) + 1;
      const queuedStatus: OcrJobStatus = {
        state: 'running',
        bookId: book.id,
        pagesDone: 0,
        totalPages: book.totalPages,
        pagesWithText: 0,
        targetPages: 0,
        engine: ocrEngineName(),
        startedAt: new Date().toISOString(),
        error: `Queued at position ${position}. Waiting for another book to finish OCR.`,
      };
      jobs.set(book.id, queuedStatus);
      return queuedStatus;
    }
    const pdfPath = await resolvePdfPath(book.fileUrl);
    await ensurePageRecords(book, pdfPath);

    const from = Math.max(1, range.fromPage || 1);
    const to = Math.min(book.totalPages, range.toPage || book.totalPages);
    const targets = (
      await prisma.bookPage.findMany({
        where: {
          bookId: book.id,
          pageNumber: { gte: from, lte: to },
          OR: [{ status: PageTextStatus.PENDING }, { status: PageTextStatus.FAILED, attempts: { lt: ENV.OCR_MAX_ATTEMPTS } }],
        },
        select: { pageNumber: true },
        orderBy: { pageNumber: 'asc' },
      })
    ).map((p) => p.pageNumber);

    if (targets.length === 0) {
      // Nothing needs OCR: never touch the book's status or add chapters.
      const s = await this.status(book);
      const done = { ...s, state: (s.pagesWithText > 0 ? 'completed' : s.pages && s.pages.failed > 0 ? 'failed' : 'idle') as OcrState, targetPages: 0, finishedAt: new Date().toISOString() };
      if (s.pages && s.pages.failed > 0) done.error = `${s.pages.failed} page(s) reached the retry limit (${ENV.OCR_MAX_ATTEMPTS} attempts).`;
      jobs.set(book.id, done);
      return done;
    }

    const counts = await pageCounts(book.id);
    const job: OcrJobStatus = {
      state: 'running',
      bookId: book.id,
      pagesDone: counts.done + counts.empty,
      totalPages: counts.total,
      pagesWithText: counts.done,
      targetPages: targets.length,
      pages: counts,
      engine: ocrEngineName(),
      startedAt: new Date().toISOString(),
    };
    jobs.set(book.id, job);
    activeBookId = book.id;
    await prisma.book.update({
      where: { id: book.id },
      data: { processingStatus: ProcessingStatus.PROCESSING, processingError: `OCR in progress: ${job.pagesDone} of ${counts.total} pages processed.` },
    });
    void processBook(book.id, pdfPath, targets);
    return job;
  },

  /**
   * After a restart no job is running, but a book may still say PROCESSING. Release
   * it (READY if it has text, else FAILED) so the reader is not blocked; its
   * PENDING/FAILED pages are processed again on the next start.
   */
  async recoverInterrupted(): Promise<number> {
    const stuck = await prisma.book.findMany({ where: { processingStatus: ProcessingStatus.PROCESSING }, select: { id: true } });
    for (const b of stuck) {
      if (jobs.get(b.id)?.state === 'running') continue;
      const counts = await pageCounts(b.id);
      const blocks = await prisma.contentBlock.count({ where: { chapter: { bookId: b.id } } });
      await prisma.book.update({
        where: { id: b.id },
        data: {
          processingStatus: blocks > 0 ? ProcessingStatus.READY : ProcessingStatus.FAILED,
          processingError: `OCR was interrupted (server restart). ${counts.done + counts.empty} of ${counts.total} pages processed; start OCR again to resume.`,
        },
      });
    }
    return stuck.length;
  },
};
