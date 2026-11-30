/**
 * Pure frontend unit tests (no browser, no IndexedDB, no network).
 * Run from backend/ (reuses its installed tsx; no new dependency):
 *   npx tsx ../frontend/tests/unit-tests.ts
 */
import { pdfCacheKey, isCacheRecordUsable, classifyAccessProbe, decideCachedPdfUse, resolveAccessAuthority } from '../src/utils/pdfCachePolicy';
import { getDemoBookAccess, handleFallbackRequest } from '../src/services/mockFallback';
import {
  computeUploadTimeoutMs,
  uploadFingerprint,
  createClientUploadId,
  reconcileUpload,
  UPLOAD_TIMEOUT_MAX_MS,
  UPLOAD_TIMEOUT_MIN_MS
} from '../src/utils/uploadReliability';
import { summaryTextFromResponse, answerFromResponse } from '../src/utils/aiResponse';
import { computePageProgress } from '../src/utils/readingProgress';
import { searchInChapters } from '../src/utils/bookSearch';

const results: { name: string; ok: boolean; err?: string }[] = [];
function assert(c: boolean, m: string) { if (!c) throw new Error(m); }
async function t(name: string, fn: () => void | Promise<void>) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  PASS ${name}`); }
  catch (e: any) { results.push({ name, ok: false, err: e.message }); console.log(`  FAIL ${name}: ${e.message}`); }
}

async function main() {
  // ---- PDF cache isolation (F-10) ----
  const rec = (userId: string, bookId: string) => ({ cacheKey: pdfCacheKey(userId, bookId), userId, bookId, data: new ArrayBuffer(4), timestamp: 1 });
  await t('cache: record usable only for its own user + book', () => {
    assert(isCacheRecordUsable(rec('u1', 'b1'), 'u1', 'b1'), 'own record must be usable');
  });
  await t('cache: another book is never used (no "latest PDF" fallback)', () => {
    assert(!isCacheRecordUsable(rec('u1', 'b1'), 'u1', 'b2'), 'other book must be rejected');
  });
  await t('cache: another user is never used', () => {
    assert(!isCacheRecordUsable(rec('u1', 'b1'), 'u2', 'b1'), 'other user must be rejected');
  });
  await t('cache: guest (no user) never reads cache', () => {
    assert(!isCacheRecordUsable(rec('u1', 'b1'), null, 'b1'), 'guest must be rejected');
  });
  await t('cache: legacy v1 record (no userId / cacheKey) is rejected', () => {
    assert(!isCacheRecordUsable({ bookId: 'b1', data: new ArrayBuffer(1) } as any, 'u1', 'b1'), 'legacy record must be rejected');
  });
  await t('cache: tampered record (key/user mismatch) is rejected', () => {
    assert(!isCacheRecordUsable({ ...rec('u1', 'b1'), userId: 'u2' }, 'u2', 'b1'), 'mismatched cacheKey must be rejected');
  });
  await t('cache: 401/403/404 from server purges the cached copy', () => {
    for (const s of [401, 403, 404]) assert(decideCachedPdfUse(classifyAccessProbe(s)) === 'purge', `status ${s} must purge`);
  });
  await t('cache: 200 allows; offline (network error) allows; 5xx treated as unreachable', () => {
    assert(decideCachedPdfUse(classifyAccessProbe(200)) === 'use', '200 must allow');
    assert(classifyAccessProbe(null) === 'unreachable' && decideCachedPdfUse('unreachable') === 'use', 'offline must allow');
    assert(classifyAccessProbe(503) === 'unreachable', '503 is not an authoritative denial');
  });

  // ---- Upload timeout (F-09) ----
  await t('timeout: empty/small file gets ~60 s (never below the minimum)', () => {
    assert(computeUploadTimeoutMs(0) === UPLOAD_TIMEOUT_MIN_MS, `0B got ${computeUploadTimeoutMs(0)}`);
    const small = computeUploadTimeoutMs(100 * 1024);
    assert(small >= UPLOAD_TIMEOUT_MIN_MS && small < 61_000, `100KB got ${small}`);
  });
  await t('timeout: grows with size (10 MB > 1 MB)', () => {
    assert(computeUploadTimeoutMs(10 * 1048576) > computeUploadTimeoutMs(1048576), 'must grow with size');
  });
  await t('timeout: 50 MB is capped below Node default requestTimeout (300 s)', () => {
    const ms = computeUploadTimeoutMs(50 * 1048576);
    assert(ms === UPLOAD_TIMEOUT_MAX_MS && ms < 300_000, `got ${ms}`);
  });
  await t('timeout: old fixed 15 s value is gone for every size', () => {
    for (const mb of [0, 1, 5, 20, 50]) assert(computeUploadTimeoutMs(mb * 1048576) >= 60_000, `${mb}MB too short`);
  });
  await t('timeout: invalid sizes are handled', () => {
    assert(computeUploadTimeoutMs(NaN) === UPLOAD_TIMEOUT_MIN_MS && computeUploadTimeoutMs(-5) === UPLOAD_TIMEOUT_MIN_MS, 'invalid sizes');
  });

  // ---- Idempotent upload identity ----
  const file = { name: 'a.pdf', size: 10, lastModified: 5 };
  await t('fingerprint: same file + metadata => same logical upload', () => {
    assert(uploadFingerprint(file, { title: 'T', visibility: 'PRIVATE' }) === uploadFingerprint(file, { title: ' T ', visibility: 'PRIVATE' }), 'must match');
  });
  await t('fingerprint: different file or visibility => new logical upload', () => {
    const base = uploadFingerprint(file, { title: 'T', visibility: 'PRIVATE' });
    assert(base !== uploadFingerprint({ ...file, size: 11 }, { title: 'T', visibility: 'PRIVATE' }), 'size');
    assert(base !== uploadFingerprint(file, { title: 'T', visibility: 'PUBLIC' }), 'visibility');
  });
  await t('clientUploadId matches the server pattern', () => {
    for (const id of [createClientUploadId(), createClientUploadId(() => '123e4567-e89b-12d3-a456-426614174000')]) {
      assert(/^[A-Za-z0-9-]{8,64}$/.test(id), `bad id ${id}`);
    }
  });

  // ---- Reconciliation after a timeout ----
  const noSleep = async () => {};
  await t('reconcile: polls while processing, returns completed book', async () => {
    const seq = [{ status: 'processing' }, { status: 'processing' }, { status: 'completed', book: { id: 'b9' } }] as any[];
    let calls = 0;
    const r = await reconcileUpload(async () => seq[calls++], { attempts: 6, intervalMs: 0, sleep: noSleep });
    assert(r.status === 'completed' && r.book.id === 'b9' && calls === 3, JSON.stringify(r));
  });
  await t('reconcile: stops at attempt limit while still processing (no resend decided)', async () => {
    let calls = 0;
    const r = await reconcileUpload(async () => { calls++; return { status: 'processing' as const }; }, { attempts: 3, intervalMs: 0, sleep: noSleep });
    assert(r.status === 'processing' && calls === 3, JSON.stringify(r));
  });
  await t('reconcile: unreachable server reported as unreachable', async () => {
    const r = await reconcileUpload(async () => { throw new Error('offline'); }, { attempts: 2, intervalMs: 0, sleep: noSleep });
    assert(r.status === 'unreachable', JSON.stringify(r));
  });
  await t('reconcile: failed and unknown end polling immediately', async () => {
    for (const s of ['failed', 'unknown'] as const) {
      let calls = 0;
      const r = await reconcileUpload(async () => { calls++; return { status: s }; }, { attempts: 5, intervalMs: 0, sleep: noSleep });
      assert(r.status === s && calls === 1, `${s}: ${JSON.stringify(r)} calls=${calls}`);
    }
  });

  // ---- AI response schema (F-11) ----
  await t('ai: real backend book summary shape renders', () => {
    const txt = summaryTextFromResponse({ quickOverview: 'Overview.', mainIdeas: ['A'], keyTakeaways: [], importantConcepts: [{ title: 'C', explanation: 'E' }] });
    assert(!!txt && txt.includes('Overview.') && txt.includes('• A') && txt.includes('C: E'), String(txt));
  });
  await t('ai: real backend chapter summary shape renders', () => {
    const txt = summaryTextFromResponse({ summary: 'Chapter text.', keyPoints: ['K1'] });
    assert(!!txt && txt.startsWith('Chapter text.') && txt.includes('• K1'), String(txt));
  });
  await t('ai: demo mock summary shape still renders', () => {
    assert(summaryTextFromResponse({ summary: { content: 'Mock' } }) === 'Mock', 'mock shape');
  });
  await t('ai: empty payload yields null (UI shows an error instead of nothing)', () => {
    assert(summaryTextFromResponse({}) === null && summaryTextFromResponse(null) === null, 'null expected');
  });
  await t('ai: answer extracted from real ({answer}) and mock ({chat}) shapes', () => {
    assert(answerFromResponse({ question: 'q', answer: 'A1' }) === 'A1', 'real');
    assert(answerFromResponse({ chat: { answer: 'A2' } }) === 'A2', 'mock');
    assert(answerFromResponse({}) === null, 'empty');
  });

  // ---- PDF reading progress (floor(page/total*100), clamped) ----
  await t('progress: 633-page PDF examples (1->0, 18->2, 317->50, 633->100)', () => {
    const got = [1, 18, 317, 633].map((p) => computePageProgress(p, 633));
    assert(JSON.stringify(got) === JSON.stringify([0, 2, 50, 100]), `got ${JSON.stringify(got)}`);
  });
  await t('progress: clamps out-of-range pages and handles a missing page count', () => {
    assert(computePageProgress(9999, 633) === 100, 'over-range clamps to 100');
    assert(computePageProgress(0, 633) === 0, 'page 0 clamps to page 1 -> 0');
    assert(computePageProgress(5, 0) === 0 && computePageProgress(NaN, 10) === 0, 'invalid inputs -> 0');
  });

  // ---- Access-denied regression (demo book probed against an unrelated server) ----
  await t('access: demo-store book is decided by the demo store, never by a stray localhost server', () => {
    // Production scenario: Vercel (https) page, demo mode, book "uploaded-<ts>" owned by the user.
    assert(resolveAccessAuthority({ demoMode: true, demoAccess: 'allowed', serverReachable: false }) === 'allowed', 'https demo');
    // Even when some server IS reachable (local dev), it is not asked about a demo-store book.
    assert(resolveAccessAuthority({ demoMode: true, demoAccess: 'allowed', serverReachable: true }) === 'allowed', 'http demo');
    assert(decideCachedPdfUse('allowed') === 'use', 'cached copy kept');
  });
  await t('access: demo store denial still purges; real-backend mode always asks the server', () => {
    assert(resolveAccessAuthority({ demoMode: true, demoAccess: 'denied', serverReachable: true }) === 'denied', 'demo denial');
    assert(resolveAccessAuthority({ demoMode: false, demoAccess: 'allowed', serverReachable: true }) === 'ask-server', 'real mode ignores demo verdict');
    assert(resolveAccessAuthority({ demoMode: false, demoAccess: 'unknown', serverReachable: true }) === 'ask-server', 'real mode asks server');
    // A non-demo book on an https page with a localhost API: nobody can answer -> offline semantics.
    assert(resolveAccessAuthority({ demoMode: true, demoAccess: 'unknown', serverReachable: false }) === 'unreachable', 'no authority');
  });

  // ---- Demo store honesty (no fabricated AI, real per-user progress) ----
  const mem: Record<string, string> = {};
  (globalThis as any).localStorage = {
    getItem: (k: string) => (k in mem ? mem[k] : null),
    setItem: (k: string, v: string) => { mem[k] = String(v); },
    removeItem: (k: string) => { delete mem[k]; },
  };
  const owner = { id: 'usr_owner', email: 'owner@demo.local', role: 'USER' };
  const other = { id: 'usr_other', email: 'other@demo.local', role: 'USER' };
  mem.elune_user_uploads = JSON.stringify([{ id: 'uploaded-1', title: 'T', author: 'A', visibility: 'PRIVATE', status: 'APPROVED', uploadedBy: owner.id, uploader: { id: owner.id, email: owner.email }, chapters: [] }]);
  await t('demo: owner may open own private demo book; unknown id is "unknown"', () => {
    mem.elune_user = JSON.stringify(owner);
    assert(getDemoBookAccess('uploaded-1') === 'allowed', 'owner');
    assert(getDemoBookAccess('uploaded-999') === 'unknown', 'unknown');
  });
  await t('demo: AI endpoints refuse with AI_BACKEND_NOT_CONFIGURED instead of inventing content', () => {
    for (const ep of ['/api/ai/summarize/book/uploaded-1', '/api/ai/ask/uploaded-1', '/api/ai/flashcards/uploaded-1', '/api/ai/mindmap/uploaded-1']) {
      let code = '';
      try { handleFallbackRequest(ep, { method: 'POST', body: JSON.stringify({ question: 'q' }) }); } catch (e: any) { code = e.code; }
      assert(code === 'AI_BACKEND_NOT_CONFIGURED', `${ep} -> ${code || 'returned content'}`);
    }
  });
  await t('demo: progress starts at 0%, persists per user+book, never a hard-coded value', () => {
    mem.elune_user = JSON.stringify(owner);
    const fresh: any = handleFallbackRequest('/api/reader/uploaded-1', { method: 'GET' });
    assert(fresh.data.readingProgress.progressPercentage === 0 && fresh.data.readingProgress.currentPage === 1, 'fresh book');
    handleFallbackRequest('/api/reader/uploaded-1/progress', { method: 'POST', body: JSON.stringify({ pageNumber: 317, progressPercentage: 50 }) });
    const back: any = handleFallbackRequest('/api/reader/uploaded-1', { method: 'GET' });
    assert(back.data.readingProgress.currentPage === 317 && back.data.readingProgress.progressPercentage === 50, 'restored');
    mem.elune_user = JSON.stringify({ ...other, role: 'ADMIN' }); // admin can open it, but has its own progress
    const adminView: any = handleFallbackRequest('/api/reader/uploaded-1', { method: 'GET' });
    assert(adminView.data.readingProgress.currentPage === 1, 'progress is per user');
  });

  // ---- Search Inside Book ----
  await t('search: finds matches across chapters with pageNumber and snippet', () => {
    const sampleChapters: any[] = [
      {
        id: 'ch-1',
        chapterNumber: 1,
        title: 'Photosynthesis',
        contentBlocks: [
          { id: 'b-1', pageNumber: 3, text: 'Plants use chlorophyll to capture sunlight energy.' },
          { id: 'b-2', pageNumber: 4, text: 'Sunlight drives the conversion of water and carbon dioxide.' },
        ],
      },
      {
        id: 'ch-2',
        chapterNumber: 2,
        title: 'Respiration',
        contentBlocks: [
          { id: 'b-3', pageNumber: 12, text: 'Cellular respiration releases stored energy.' },
        ],
      },
    ];
    const hits = searchInChapters(sampleChapters, 'sunlight');
    assert(hits.length === 2, `Expected 2 hits, got ${hits.length}`);
    assert(hits[0].pageNumber === 3 && hits[0].chapterTitle === 'Photosynthesis', 'first hit metadata');
    assert(hits[1].pageNumber === 4, 'second hit pageNumber');
    assert(hits[0].snippet.toLowerCase().includes('sunlight'), 'snippet contains match');
    assert(searchInChapters(sampleChapters, '   ').length === 0, 'empty query returns []');
    assert(searchInChapters(sampleChapters, 'quantum').length === 0, 'unmatched query returns []');
  });

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nFrontend unit results: ${results.length - failed} passed, ${failed} failed, ${results.length} total`);
  process.exit(failed ? 1 : 0);
}
main();
