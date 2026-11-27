import { prisma } from '../config/prisma';
import { ENV } from '../config/env';

/**
 * Persistence of full-book summary jobs (table summary_jobs).
 *
 *  - One ACTIVE job per book, enforced by the database: `activeKey` = bookId while the
 *    job runs (unique), NULL once it is COMPLETED or FAILED.
 *  - Every stage change is written, so the status survives page changes, other tabs
 *    and reopening the book.
 *  - `diagnostics` is server-only (stage timings, provider HTTP status, redacted
 *    provider message). `publicJob()` is what the browser gets.
 */

export type SummaryJobStatus =
  | 'QUEUED' | 'UPLOADING' | 'READING_PDF' | 'ANALYZING_CONTENT' | 'GENERATING_SUMMARY'
  | 'VALIDATING_SUMMARY' | 'SAVING_SUMMARY' | 'COMPLETED' | 'FAILED';

export const ACTIVE_STATUSES: SummaryJobStatus[] = ['QUEUED', 'UPLOADING', 'READING_PDF', 'ANALYZING_CONTENT', 'GENERATING_SUMMARY', 'VALIDATING_SUMMARY', 'SAVING_SUMMARY'];

export interface PublicSummaryJob {
  id: string;
  status: SummaryJobStatus;
  input: string | null;
  model: string | null;
  partsDone: number;
  partsTotal: number;
  partsReused: number;
  errorCode: string | null;
  errorMessage: string | null;
  summaryId: string | null;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

const iso = (d: any) => (d instanceof Date ? d.toISOString() : d ? String(d) : null);

export function publicJob(j: any): PublicSummaryJob | null {
  if (!j) return null;
  return {
    id: j.id,
    status: j.status,
    input: j.input ?? null,
    model: j.model ?? null,
    partsDone: j.partsDone ?? 0,
    partsTotal: j.partsTotal ?? 0,
    partsReused: j.partsReused ?? 0,
    errorCode: j.errorCode ?? null,
    errorMessage: j.errorMessage ?? null,
    summaryId: j.summaryId ?? null,
    startedAt: iso(j.startedAt)!,
    updatedAt: iso(j.updatedAt)!,
    finishedAt: iso(j.finishedAt),
  };
}

const db = () => (prisma as any).summaryJob;

export const summaryJobStore = {
  /**
   * Create the active job for a book. Returns null when another job for the book is
   * already active (unique activeKey): the caller joins that job instead.
   */
  async createActive(bookId: string, userId: string | undefined): Promise<any | null> {
    try {
      return await db().create({
        data: {
          bookId,
          userId: userId || null,
          status: 'QUEUED',
          activeKey: bookId,
          model: ENV.GEMINI_MODEL,
          diagnostics: { stages: [{ stage: 'QUEUED', at: new Date().toISOString() }] },
        },
      });
    } catch (err: any) {
      if (err?.code === 'P2002') return null; // another request created it first
      throw err;
    }
  },

  async findActive(bookId: string): Promise<any | null> {
    return db().findUnique({ where: { activeKey: bookId } });
  },

  async latest(bookId: string): Promise<any | null> {
    return db().findFirst({ where: { bookId }, orderBy: { startedAt: 'desc' } });
  },

  /** Progress / stage update of a running job (only while it is still active). */
  async update(id: string, data: Record<string, any>): Promise<void> {
    await db().updateMany({ where: { id, activeKey: { not: null } }, data });
  },

  async complete(id: string, data: { summaryId: string | null; input?: string; model?: string; diagnostics?: any }): Promise<void> {
    await db().update({ where: { id }, data: { ...data, status: 'COMPLETED', activeKey: null, geminiFile: null, finishedAt: new Date(), errorCode: null, errorMessage: null } });
  },

  async fail(id: string, data: { errorCode: string; errorMessage: string; diagnostics?: any }): Promise<void> {
    await db().update({ where: { id }, data: { ...data, status: 'FAILED', activeKey: null, finishedAt: new Date() } });
  },

  /**
   * After a backend restart no job is running in this process. Active rows are marked
   * FAILED (JOB_INTERRUPTED) and their uploaded Gemini files are returned for deletion.
   */
  async recoverInterrupted(): Promise<{ count: number; geminiFiles: string[] }> {
    const rows = await db().findMany({ where: { activeKey: { not: null } }, select: { id: true, status: true, geminiFile: true, diagnostics: true } });
    for (const r of rows) {
      await db().update({
        where: { id: r.id },
        data: {
          status: 'FAILED',
          activeKey: null,
          finishedAt: new Date(),
          errorCode: 'JOB_INTERRUPTED',
          errorMessage: 'The summary job was interrupted because the backend restarted. Nothing was saved. Start it again.',
          diagnostics: { ...(r.diagnostics || {}), interruptedAt: new Date().toISOString(), interruptedDuring: r.status },
        },
      });
    }
    return { count: rows.length, geminiFiles: rows.map((r: any) => r.geminiFile).filter(Boolean) };
  },
};
