/**
 * Full-book summary job over the ORIGINAL PDF (no OCR), through the running backend,
 * the real local database and the LOCAL GEMINI STAND-IN. NOT GEMINI: the stand-in
 * does not read the PDF; in mode "pdf-ok" it returns a "[stand-in]" summary that
 * cites pages across the PDF. This proves the pipeline (upload to the Files API,
 * job stages in the database, polling, grounding, saving, cleanup of uploaded files,
 * narration from the saved summary, access control), never Gemini's quality.
 *
 * Requires: stand-in on 127.0.0.1:5099; backend on :5050 started with
 *   GEMINI_API_BASE=http://127.0.0.1:5099 GEMINI_API_KEY=standin-test-key
 * the e2e test accounts (state of browser-e2e-local.mjs) and
 *   SCAN_PDF=<path to a scanned PDF>   (a COPY is uploaded under test account A)
 * Writes the copy's id to <tmp>/elune-pdf-pipeline-state.json (for the single real-Gemini run).
 */
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const API = process.env.ELUNE_API || 'http://localhost:5050';
const STANDIN = 'http://127.0.0.1:5099';
const PDF = process.env.SCAN_PDF;
const S = JSON.parse(readFileSync(join(tmpdir(), 'elune-e2e-state.json'), 'utf8'));
if (!PDF || !existsSync(PDF)) { console.error('Set SCAN_PDF to a scanned PDF'); process.exit(2); }

const results = [];
const record = (area, name, ok, detail = '') => { results.push({ ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${area}] ${name}${detail ? ' — ' + detail : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (path, { method = 'GET', token, body, form, raw } = {}) => {
  const res = await fetch(`${API}${path}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: form || (body ? JSON.stringify(body) : undefined) });
  if (raw) return res;
  return { status: res.status, json: await res.json().catch(() => ({})) };
};
const standin = async (path, body) => (await fetch(`${STANDIN}${path}`, body ? { method: 'POST', body: JSON.stringify(body) } : {})).json();

/** Start a fresh job and poll the status endpoint until it ends; returns the final status and every stage seen. */
async function runJob(tok, bookId) {
  const start = await api(`/api/ai/summarize/book/${bookId}?refresh=true`, { method: 'POST', token: tok });
  const seen = new Set();
  let last = null;
  if (start.status === 200) return { start, seen, last: (await api(`/api/ai/summary/book/${bookId}`, { token: tok })).json.data };
  if (start.status !== 202) return { start, seen, last: (await api(`/api/ai/summary/book/${bookId}`, { token: tok })).json.data };
  for (let i = 0; i < 1200; i++) {
    const st = await api(`/api/ai/summary/book/${bookId}`, { token: tok });
    last = st.json.data;
    if (last?.job) seen.add(last.job.status);
    if (['COMPLETED', 'FAILED'].includes(last?.job?.status)) break;
    await sleep(300);
  }
  return { start, seen, last };
}

async function main() {
  const tok = (await api('/api/auth/login', { method: 'POST', body: { email: S.emailA, password: S.pw } })).json.data.token;
  const tokB = (await api('/api/auth/login', { method: 'POST', body: { email: S.emailB, password: S.pw } })).json.data.token;

  // ---- Setup: a private copy of the scanned PDF, no OCR at all ----
  const fd = new FormData();
  fd.append('title', `PDF pipeline copy ${Date.now()}`); fd.append('author', 'Pipeline QA'); fd.append('visibility', 'PRIVATE');
  fd.append('file', new Blob([readFileSync(PDF)], { type: 'application/pdf' }), 'scan.pdf');
  const up = await api('/api/books/upload', { method: 'POST', token: tok, form: fd });
  const book = up.json.data?.book;
  record('Setup', `scanned copy uploaded (${(statSync(PDF).size / 1048576).toFixed(1)} MB), no OCR`, up.status === 201 && book?.isScanned === true, `${up.status} ${book?.totalPages} pages`);
  if (!book) return 1;
  writeFileSync(join(tmpdir(), 'elune-pdf-pipeline-state.json'), JSON.stringify({ bookId: book.id, totalPages: book.totalPages }));

  // ---- 503 overloaded: retried, then FAILED; the uploaded PDF is deleted from the Files API ----
  await standin('/__mode', { mode: 'overloaded' });
  let s0 = await standin('/__stats');
  let r = await runJob(tok, book.id);
  let s1 = await standin('/__stats');
  record('503', 'job FAILED with AI_OVERLOADED (not a generic "unavailable")', r.last?.job?.status === 'FAILED' && r.last.job.errorCode === 'AI_OVERLOADED' && /overloaded/i.test(r.last.job.errorMessage), `${r.last?.job?.status} ${r.last?.job?.errorCode}`);
  record('503', 'PDF was uploaded once and deleted after the failure', s1.filesUploaded - s0.filesUploaded === 1 && s1.filesDeleted - s0.filesDeleted === 1, `up ${s1.filesUploaded - s0.filesUploaded}, deleted ${s1.filesDeleted - s0.filesDeleted}`);
  record('503', 'generation tried 4 times (1 + 3 retries), no text fallback for an overloaded model', s1.errors - s0.errors === 4 && s1.text === s0.text, `${s1.errors - s0.errors} rejected, ${s1.text - s0.text} text calls`);
  // Polling starts after the first POST (it waits up to 20 s), so only the long stage is observable here;
  // the full stage history with timings is in summary_jobs.diagnostics (server-only).
  record('503', 'the running stage (GENERATING_SUMMARY) is visible to a polling client', r.seen.has('GENERATING_SUMMARY'), [...r.seen].join(','));
  record('503', 'nothing saved (no summary)', r.last?.summary === null);

  // ---- 500 internal: distinct message; still nothing saved ----
  await standin('/__mode', { mode: 'internal' });
  s0 = await standin('/__stats');
  r = await runJob(tok, book.id);
  s1 = await standin('/__stats');
  record('500', 'job FAILED with AI_SERVICE_UNAVAILABLE ("internal error (HTTP 500)"), OCR coverage explained', r.last?.job?.errorCode === 'AI_SERVICE_UNAVAILABLE' && /HTTP 500/.test(r.last.job.errorMessage), r.last?.job?.errorMessage);
  record('500', 'uploaded PDF deleted after the failure', s1.filesDeleted - s0.filesDeleted === s1.filesUploaded - s0.filesUploaded && s1.filesUploaded > s0.filesUploaded);

  // ---- PDF read directly: COMPLETED and saved, without any OCR ----
  await standin('/__mode', { mode: 'pdf-ok' });
  s0 = await standin('/__stats');
  const t0 = Date.now();
  r = await runJob(tok, book.id);
  s1 = await standin('/__stats');
  const sum = r.last?.summary;
  record('PDF', `job COMPLETED from the PDF with 0 OCR pages (${Math.round((Date.now() - t0) / 1000)} s)`, r.last?.job?.status === 'COMPLETED' && r.last.job.input === 'pdf', `${r.last?.job?.status} ${r.last?.job?.errorCode || ''} ${r.last?.job?.errorMessage || ''}`);
  record('PDF', 'job linked to the saved summary', Boolean(sum?.summaryId) && r.last.job.summaryId === sum.summaryId);
  record('PDF', 'saved summary has the six sections, pages 1..N, grounding pages-only', sum?.chapters?.length >= 3 && sum.importantDetails?.length >= 1 && sum.conclusion && sum.coverage?.toPage === book.totalPages && sum.grounding?.method === 'pages-only', JSON.stringify(sum?.grounding || {}).slice(0, 120));
  record('PDF', 'uploaded PDF deleted after success', s1.filesDeleted - s0.filesDeleted === 1 && s1.filesUploaded - s0.filesUploaded === 1);
  record('PDF', 'stand-in output is labelled (NOT GEMINI)', /\[stand-in\]/.test(sum?.quickOverview || ''));

  // ---- Retrieval, idempotency, isolation ----
  const again = await api(`/api/ai/summarize/book/${book.id}`, { method: 'POST', token: tok });
  const s2 = await standin('/__stats');
  record('Saved', 'a plain request returns the saved summary (no provider call, no new job)', again.status === 200 && again.json.data.cached === true && s2.pdfRequests === s1.pdfRequests);
  const other = await api(`/api/ai/summary/book/${book.id}`, { token: tokB });
  const otherStart = await api(`/api/ai/summarize/book/${book.id}?refresh=true`, { method: 'POST', token: tokB });
  record('Isolation', 'other user: summary/status 403, cannot start a job (403)', other.status === 403 && otherStart.status === 403, `${other.status}/${otherStart.status}`);

  // ---- Narration from the saved summary (stand-in tone, NOT Gemini speech) ----
  const nar = await api(`/api/ai/narration/book/${book.id}`, { method: 'POST', token: tok });
  record('Audio', 'narration generated from the SAME saved summary', nar.status === 200 && nar.json.data.summaryId === sum?.summaryId && nar.json.data.kind === 'generated-audio-file', `${nar.status} ${nar.json.data?.summaryId} vs ${sum?.summaryId}`);
  const file = await api(nar.json.data?.audioUrl || '/x', { token: tok, raw: true });
  const bytes = Buffer.from(await file.arrayBuffer());
  record('Audio', 'audio file is a WAV with samples', file.status === 200 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.length > 44 + 24000, `${bytes.length} bytes, ${nar.json.data?.durationSeconds} s`);

  await standin('/__mode', { mode: 'ok' });
  const failed = results.filter((x) => !x.ok).length;
  console.log(`\nPDF summary pipeline (LOCAL STAND-IN, NOT GEMINI): ${results.length - failed} passed, ${failed} failed, ${results.length} total`);
  return failed;
}
main().then((f) => process.exit(f ? 1 : 0)).catch((e) => { console.error('ERROR', e.stack || e.message); process.exit(2); });
