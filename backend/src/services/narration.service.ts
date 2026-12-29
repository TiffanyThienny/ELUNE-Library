import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { prisma } from '../config/prisma';
import { ENV } from '../config/env';
import { geminiError, geminiKeyConfigured } from './gemini.util';
import { storageService } from './storage.service';

/**
 * Generated narration of a book's AI summary (Gemini text-to-speech).
 *
 *  - Text: the book's latest AI summary (source 'ai'), rendered exactly like the
 *    Summary panel shows it. Nothing else is read aloud.
 *  - Cache: one WAV per (TTS model, voice, text) hash. An unchanged summary is never
 *    synthesized twice; a regenerated summary gets a new hash, so outdated audio is
 *    never served for it.
 *  - Storage: UPLOAD_DIR/narration/<hash>.wav. The static /uploads route only serves
 *    image files at the top level, so these files are reachable ONLY through the
 *    access-checked GET /api/ai/narration/book/:bookId/audio endpoint.
 *  - Long summaries are split into chunks at sentence boundaries; the PCM of every
 *    chunk is concatenated into one file.
 */

// ~3 min of speech per request. 1500 needed ~14 requests for a full-book summary, more than the
// free tier's daily TTS requests (~12 observed 2026-11-26); 3000 needs ~7.
export const TTS_CHUNK_CHARS = 3000;
const SAMPLE_RATE = 24000; // Gemini TTS returns 16-bit mono PCM at 24 kHz
const NARRATION_DIR = () => path.resolve(ENV.UPLOAD_DIR, 'narration'); // absolute: res.sendFile requires it

const bullets = (items: unknown, label: string): string => {
  if (!Array.isArray(items)) return '';
  const lines = items
    .map((i: any) => (typeof i === 'string' ? i : i?.title ? `${i.title}: ${i.explanation ?? ''}` : ''))
    .map((s) => s.trim())
    .filter(Boolean);
  return lines.length ? `\n\n${label}\n${lines.map((l) => `• ${l}`).join('\n')}` : '';
};

const paragraph = (text: unknown, label: string): string =>
  typeof text === 'string' && text.trim() ? `\n\n${label}\n${text.trim()}` : '';

/**
 * Same text the Summary panel displays (frontend utils/aiResponse.ts summaryTextFromResponse;
 * keep both identical). Summaries with the chapter structure get the six sections; summaries
 * saved earlier keep their original layout.
 */
export function summaryDisplayText(summary: any): string | null {
  if (!summary || typeof summary.quickOverview !== 'string' || !summary.quickOverview.trim()) return null;
  if (Array.isArray(summary.chapters) && summary.chapters.length) {
    const chapters = summary.chapters.map((c: any) => ({ title: c?.title, explanation: c?.summary }));
    return (
      `Book overview\n${summary.quickOverview.trim()}` +
      bullets(chapters, 'Chapter-by-chapter summary') +
      bullets(summary.importantConcepts, 'Key concepts') +
      bullets(summary.importantDetails, 'Important details and examples') +
      bullets(summary.keyTakeaways, 'Key takeaways') +
      paragraph(summary.conclusion, 'Conclusion')
    );
  }
  return (
    summary.quickOverview.trim() +
    bullets(summary.mainIdeas, 'Main ideas') +
    bullets(summary.keyTakeaways, 'Key takeaways') +
    bullets(summary.importantConcepts, 'Important concepts')
  );
}

/** What is spoken: the displayed summary without its page citations "(p. 12)" / "(pp. 3, 4)". */
export function speechTextOf(displayText: string): string {
  return displayText
    .replace(/\s*\((?:p|pp|hal|hlm|page|pages|halaman)\.?\s*\d+(?:\s*(?:,|–|-|—|dan|and)\s*\d+)*\)/gi, '')
    .replace(/[ \t]+([.,;:!?])/g, '$1');
}

/** Split text for TTS requests at sentence / line boundaries. */
export function chunkForSpeech(text: string, max = TTS_CHUNK_CHARS): string[] {
  const parts = (text || '').replace(/•/g, '').split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  const out: string[] = [];
  let cur = '';
  for (const p of parts) {
    if (p.length > max) {
      if (cur) { out.push(cur); cur = ''; }
      for (let i = 0; i < p.length; i += max) out.push(p.slice(i, i + max));
      continue;
    }
    if (cur && cur.length + p.length + 1 > max) { out.push(cur); cur = ''; }
    cur = cur ? `${cur} ${p}` : p;
  }
  if (cur) out.push(cur);
  return out;
}

/** 44-byte RIFF/WAVE header for 16-bit mono PCM. */
export function wavFromPcm(pcm: Buffer, sampleRate = SAMPLE_RATE): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(sampleRate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

export const narrationHash = (text: string) =>
  crypto.createHash('sha256').update(`${ENV.GEMINI_TTS_MODEL}|${ENV.GEMINI_TTS_VOICE}|${text}`).digest('hex').slice(0, 32);

/** One TTS chunk takes Gemini up to about a minute; allow more. */
export const TTS_CHUNK_TIMEOUT_MS = () => Math.max(ENV.GEMINI_TIMEOUT_MS, 300000);

async function synthesizeChunkOnce(text: string): Promise<Buffer> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TTS_CHUNK_TIMEOUT_MS());
  try {
    const res = await fetch(`${ENV.GEMINI_API_BASE}/v1beta/models/${encodeURIComponent(ENV.GEMINI_TTS_MODEL)}:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': ENV.GEMINI_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: ENV.GEMINI_TTS_VOICE } } },
        },
      }),
      signal: ctrl.signal,
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(json?.error?.message || `HTTP ${res.status}`), { status: res.status, errorDetails: json?.error?.details });
    const data = json?.candidates?.[0]?.content?.parts?.find((p: any) => p?.inlineData?.data)?.inlineData?.data;
    if (!data) {
      // Seen with gemini-2.5-flash-preview-tts: HTTP 200 without audio (finishReason OTHER). Retried.
      const reason = json?.candidates?.[0]?.finishReason || 'none';
      throw Object.assign(new Error(`Gemini answered without audio (finishReason ${reason})`), { code: 'AI_NO_AUDIO' });
    }
    return Buffer.from(data, 'base64');
  } finally {
    clearTimeout(t);
  }
}

const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Retryable TTS outcomes: no audio in a 200 answer, 5xx, per-minute rate limit. Never a daily quota or a config error. */
const ttsRetryable = (err: any) => {
  if (err?.code === 'AI_NO_AUDIO') return true;
  const s = err?.status;
  if (s === 429) return !/PerDay|exceeded your current quota/i.test(`${err?.message} ${JSON.stringify(err?.errorDetails || '')}`);
  return typeof s === 'number' && s >= 500;
};

/** Finished chunks are kept on disk, so a retried narration only synthesizes what is missing. */
const chunkFile = (text: string) =>
  path.join(NARRATION_DIR(), 'chunks', `${crypto.createHash('sha256').update(`${ENV.GEMINI_TTS_MODEL}|${ENV.GEMINI_TTS_VOICE}|${text}`).digest('hex').slice(0, 32)}.pcm`);

async function synthesizeChunk(text: string, label: string): Promise<{ pcm: Buffer; cached: boolean }> {
  const file = chunkFile(text);
  if (fs.existsSync(file)) return { pcm: fs.readFileSync(file), cached: true };
  for (let attempt = 0; ; attempt++) {
    try {
      const pcm = await synthesizeChunkOnce(text);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, pcm);
      fs.renameSync(`${file}.tmp`, file);
      return { pcm, cached: false };
    } catch (err: any) {
      if (attempt < 2 && ttsRetryable(err)) {
        const waitS = 5 * (attempt + 1);
        console.warn(`[TTS] ${label}: ${err?.code || `HTTP ${err?.status}`}, retrying in ${waitS} s (attempt ${attempt + 2}/3).`);
        await sleepMs(waitS * 1000);
        continue;
      }
      throw err;
    }
  }
}

/** Narrations being synthesized in this process (one per summary text); kept briefly after they settle. */
interface NarrationJob { promise: Promise<NarrationResult>; done: number; total: number; settled: boolean; error?: any }
const inFlight = new Map<string, NarrationJob>();
/** A narration request waits this long, then answers "running" with chunk progress; synthesis continues. */
export const NARRATION_WAIT_MS = 25000;
export type NarrationOutcome = NarrationResult | { state: 'running'; chunksDone: number; chunksTotal: number; summaryId?: string };

export interface NarrationResult {
  hash: string;
  durationSeconds: number;
  cached: boolean;
  model: string;
  voice: string;
  chars: number;
  /** The saved summary the audio was made from (summaries.id). */
  summaryId?: string;
}

/** The book's latest AI summary: the text the Summary panel shows, and its row id. */
async function latestAiSummary(bookId: string): Promise<{ text: string; summaryId: string } | null> {
  const rows = await prisma.summary.findMany({ where: { bookId, summaryType: 'book' }, orderBy: { updatedAt: 'desc' }, take: 5 });
  for (const r of rows) {
    try {
      const parsed = JSON.parse(r.content);
      if (parsed?.source === 'ai') {
        const text = summaryDisplayText(parsed);
        return text ? { text, summaryId: r.id } : null;
      }
    } catch { /* legacy row */ }
  }
  return null;
}

async function latestAiSummaryText(bookId: string): Promise<string | null> {
  return (await latestAiSummary(bookId))?.text ?? null;
}

export const narrationService = {
  latestAiSummaryText,

  /** Generate (or reuse) the narration of the book's current AI summary. */
  async narrateBookSummary(bookId: string, userId?: string, waitMs = NARRATION_WAIT_MS): Promise<NarrationOutcome> {
    const latest = await latestAiSummary(bookId);
    // Spoken: exactly the saved summary, minus its page citations.
    const text = latest ? speechTextOf(latest.text) : null;
    const summaryId = latest?.summaryId;
    if (!text) {
      throw Object.assign(new Error('Generate the book summary first; the narration reads the AI summary.'), { statusCode: 409, code: 'NO_SUMMARY' });
    }
    if (!geminiKeyConfigured()) {
      throw Object.assign(new Error('Audio generation is not configured on the server: set GEMINI_API_KEY in backend/.env, then restart the backend.'), { statusCode: 503, code: 'AI_NOT_CONFIGURED' });
    }
    const hash = narrationHash(text);
    const wavFile = path.join(NARRATION_DIR(), `${hash}.wav`);
    const mp3File = path.join(NARRATION_DIR(), `${hash}.mp3`);
    const cachedWav = await storageService.ensureLocalFile(`narrations/${hash}.wav`, wavFile);
    const cachedMp3 = cachedWav ? null : await storageService.ensureLocalFile(`narrations/${hash}.mp3`, mp3File);
    const cachedFile = cachedWav || cachedMp3;
    if (cachedFile) {
      // Same summary text (e.g. regenerated identically): reuse the file; make sure it is linked to this book.
      const existingTrack = await prisma.audioTrack.findFirst({
        where: { bookId, audioUrl: `narration:${hash}` },
        select: { id: true, duration: true },
      });
      const durationSeconds = cachedWav
        ? Math.round(((fs.statSync(cachedWav).size - 44) / (SAMPLE_RATE * 2)) * 10) / 10
        : existingTrack?.duration || 0;
      if (!existingTrack) {
        await prisma.audioTrack.create({
          data: { bookId, userId: userId || null, chapterId: null, audioUrl: `narration:${hash}`, duration: durationSeconds },
        });
      }
      return { hash, durationSeconds, cached: true, model: ENV.GEMINI_TTS_MODEL, voice: ENV.GEMINI_TTS_VOICE, chars: text.length, summaryId };
    }
    const file = wavFile;
    let entry = inFlight.get(hash);
    if (entry?.settled) {
      // A failure that happened between two polls is reported once; the next request retries
      // (finished chunks are cached, so only the missing ones are synthesized again).
      inFlight.delete(hash);
      if (entry.error) throw entry.error;
      entry = undefined;
    }
    if (!entry) entry = this.startNarration(bookId, userId, text, hash, file, summaryId);
    const current = entry;
    let timer: NodeJS.Timeout | undefined;
    const wait = new Promise<'wait'>((r) => { timer = setTimeout(() => r('wait'), waitMs); });
    try {
      const outcome = await Promise.race([current.promise.then((r) => ({ r })), wait]);
      if (outcome === 'wait') return { state: 'running', chunksDone: current.done, chunksTotal: current.total, summaryId };
      if (inFlight.get(hash) === current) inFlight.delete(hash);
      return outcome.r;
    } catch (err) {
      if (inFlight.get(hash) === current) inFlight.delete(hash);
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  },

  /** Starts synthesis in the background (independent of the HTTP request). */
  startNarration(bookId: string, userId: string | undefined, text: string, hash: string, file: string, summaryId?: string): NarrationJob {
    const chunks = chunkForSpeech(text);
    const entry: NarrationJob = { promise: Promise.resolve(null as any), done: 0, total: chunks.length, settled: false };
    console.log(`[TTS] Narration for book ${bookId} (summary ${summaryId}): ${chunks.length} chunk(s), ${text.length} chars, model ${ENV.GEMINI_TTS_MODEL}.`);
    const job = (async () => {
      const pcm: Buffer[] = [];
      let reusedChunks = 0;
      for (const [i, chunk] of chunks.entries()) {
        const label = `narration audio (chunk ${i + 1}/${chunks.length})`;
        try {
          const r = await synthesizeChunk(chunk, label);
          if (r.cached) reusedChunks++;
          pcm.push(r.pcm);
          entry.done = i + 1;
        } catch (err: any) {
          // No narration file is created from a partial set; finished chunks stay cached for a retry.
          // The summary itself is untouched.
          if (err?.code === 'AI_NO_AUDIO') {
            console.warn(`[AI] Gemini ${label} failed: ${err.message}.`);
            throw Object.assign(new Error(`Gemini returned no audio for part ${i + 1} of ${chunks.length} of the narration (3 attempts). The ${i} finished part(s) are kept; try again to continue.`), { statusCode: 502, code: 'AI_NO_AUDIO' });
          }
          throw geminiError(err, label);
        }
      }
      if (reusedChunks) console.log(`[TTS] ${reusedChunks}/${chunks.length} chunk(s) reused from a previous attempt.`);
      const wav = wavFromPcm(Buffer.concat(pcm));
      fs.mkdirSync(NARRATION_DIR(), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, wav);
      fs.renameSync(tmp, file); // atomic: a half-written file is never served
      if (storageService.isCloud) {
        await storageService.uploadBuffer(`narrations/${hash}.wav`, wav, 'audio/wav');
      }
      const durationSeconds = Math.round(((wav.length - 44) / (SAMPLE_RATE * 2)) * 10) / 10;
      await prisma.audioTrack.create({ data: { bookId, userId: userId || null, chapterId: null, audioUrl: `narration:${hash}`, duration: durationSeconds } });
      return { hash, durationSeconds, cached: false, model: ENV.GEMINI_TTS_MODEL, voice: ENV.GEMINI_TTS_VOICE, chars: text.length, summaryId };
    })();
    entry.promise = job;
    job.then(() => { entry.settled = true; }, (e) => { entry.settled = true; entry.error = e; });
    job.catch(() => undefined).finally(() => {
      const t = setTimeout(() => { if (inFlight.get(hash) === entry) inFlight.delete(hash); }, 10 * 60 * 1000);
      t.unref?.();
    });
    inFlight.set(hash, entry);
    return entry;
  },

  /** Path and MIME type of a generated narration that belongs to this book, or null. */
  async narrationFile(bookId: string, hash: string): Promise<{ filePath: string; contentType: 'audio/wav' | 'audio/mpeg' } | null> {
    if (!/^[0-9a-f]{32}$/.test(hash)) return null;
    const track = await prisma.audioTrack.findFirst({ where: { bookId, audioUrl: `narration:${hash}` }, select: { id: true } });
    if (!track) return null;
    const wavPath = path.join(NARRATION_DIR(), `${hash}.wav`);
    const wav = await storageService.ensureLocalFile(`narrations/${hash}.wav`, wavPath);
    if (wav) return { filePath: wav, contentType: 'audio/wav' };
    const mp3Path = path.join(NARRATION_DIR(), `${hash}.mp3`);
    const mp3 = await storageService.ensureLocalFile(`narrations/${hash}.mp3`, mp3Path);
    if (mp3) return { filePath: mp3, contentType: 'audio/mpeg' };
    return null;
  },
};
