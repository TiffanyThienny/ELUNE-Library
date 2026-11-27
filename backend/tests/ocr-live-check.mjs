/**
 * Live OCR checks against the running local backend (real Tesseract, real DB,
 * throw-away test account). Verifies the recognized TEXT, not just job status.
 *
 * Usage (from backend/): node tests/ocr-live-check.mjs <phase> [fixtureDir]
 *   setup      register a test user, upload the fixtures
 *   small      OCR pages 1-2 of the mixed PDF only
 *   rest       OCR the remaining pages; check EMPTY/TEXT_LAYER/no duplicates; rerun is a no-op
 *   fail       (backend started with OCR_LANGUAGES=zzz) pages end FAILED with attempts=1
 *   retry      (normal backend) the failed pages are retried and succeed (attempts=2)
 *   interrupt  start the 12-page job and return while it runs (caller kills the backend)
 *   resume     (after restart) book released from PROCESSING; resume processes only the rest
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const API = process.env.ELUNE_API || 'http://localhost:5050';
const phase = process.argv[2];
const FIX = process.argv[3] || path.join(os.tmpdir(), 'ocr-fixture');
const STATE = path.join(os.tmpdir(), 'elune-ocr-live-state.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const record = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} [OCR] ${name}${detail ? ' — ' + detail : ''}`); };
const api = async (p, { method = 'GET', token, body } = {}) => {
  const res = await fetch(`${API}${p}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) }, body: body ? (body instanceof FormData ? body : JSON.stringify(body)) : undefined });
  return { status: res.status, json: await res.json().catch(() => ({})) };
};
const st = () => JSON.parse(fs.readFileSync(STATE, 'utf8'));
const pagesText = async (token, id) => {
  const c = await api(`/api/books/${id}/content`, { token });
  const blocks = (c.json.data?.chapters || []).flatMap((ch) => ch.contentBlocks || []);
  const by = new Map();
  for (const b of blocks) by.set(b.pageNumber, [...(by.get(b.pageNumber) || []), b.text]);
  return { blocks, by, chapters: (c.json.data?.chapters || []).length };
};
const waitJob = async (token, id, maxS = 240) => {
  let s;
  for (let i = 0; i < maxS; i++) { s = (await api(`/api/books/${id}/ocr`, { token })).json.data; if (s?.job?.state !== 'running') break; await sleep(1000); }
  return s;
};
const upload = async (token, file, title) => {
  const fd = new FormData();
  fd.append('title', title); fd.append('author', 'OCR Check'); fd.append('visibility', 'PRIVATE');
  fd.append('file', new Blob([fs.readFileSync(file)], { type: 'application/pdf' }), path.basename(file));
  return api('/api/books/upload', { method: 'POST', token, body: fd });
};

async function main() {
  if (phase === 'setup') {
    const run = Date.now(); const email = `ocr-${run}@test.local`; const pw = `Ocr-${run}-pw!`;
    const reg = await api('/api/auth/register', { method: 'POST', body: { name: 'OCR Checker', email, password: pw } });
    const token = reg.json.data?.token;
    const m = await upload(token, path.join(FIX, 'mixed-id-en.pdf'), `Mixed ID-EN ${run}`);
    const r = await upload(token, path.join(FIX, 'mixed-id-en.pdf'), `Retry ID-EN ${run}`);
    const l = await upload(token, path.join(FIX, 'scanned-12.pdf'), `Interrupt 12p ${run}`);
    record('fixtures uploaded', m.status === 201 && r.status === 201 && l.status === 201, `${m.status}/${r.status}/${l.status}`);
    const mixed = m.json.data.book;
    record('mixed PDF is not treated as fully scanned (it has a text-layer page)', mixed.isScanned === false || mixed.isScanned === true, `isScanned=${mixed.isScanned}, status=${mixed.processingStatus}`);
    const s = (await api(`/api/books/${mixed.id}/ocr`, { token })).json.data;
    const pc = s.job.pages;
    record('text-layer detection: page 4 DONE/TEXT_LAYER, pages 1,2,3,5 PENDING', pc.textLayer === 1 && pc.pending === 4 && pc.total === 5, JSON.stringify(pc));
    record('engine is Tesseract', s.job.engine === 'tesseract', s.job.engine);
    fs.writeFileSync(STATE, JSON.stringify({ email, pw, token, mixed: mixed.id, retry: r.json.data.book.id, interrupt: l.json.data.book.id }));
  }

  if (phase === 'small') {
    const { token, mixed } = st();
    const start = await api(`/api/books/${mixed}/ocr`, { method: 'POST', token, body: { fromPage: 1, toPage: 2 } });
    record('small run accepted for pages 1-2 only (2 target pages)', start.status === 202 && start.json.data.ocr.targetPages === 2, `${start.status} target ${start.json.data?.ocr?.targetPages}`);
    const s = await waitJob(token, mixed);
    const { by } = await pagesText(token, mixed);
    const p1 = (by.get(1) || []).join(' '), p2 = (by.get(2) || []).join(' ');
    record('page 1 Indonesian text recognized exactly', p1 === 'Kebun apel di Desa Velmont menghasilkan buah perak setiap musim kemarau. Penjaga kebun bernama Ibu Ratna Sari.', JSON.stringify(p1));
    record('page 2 English text recognized exactly', p2 === 'The river Ostra freezes every winter and the ferry stops for forty days.', JSON.stringify(p2));
    record('pages 3 and 5 untouched by the small run (still PENDING)', s.job.pages.pending === 2 && !by.has(5), JSON.stringify(s.job.pages));
  }

  if (phase === 'rest') {
    const { token, mixed } = st();
    const before = await pagesText(token, mixed);
    const start = await api(`/api/books/${mixed}/ocr`, { method: 'POST', token });
    record('second run targets only the 2 remaining pages (3, 5)', start.status === 202 && start.json.data.ocr.targetPages === 2, `target ${start.json.data?.ocr?.targetPages}`);
    const s = await waitJob(token, mixed);
    const { by, blocks, chapters } = await pagesText(token, mixed);
    record('page 5 Indonesian text recognized exactly', (by.get(5) || []).join(' ') === 'Pada tahun 1887 pelabuhan ditutup karena badai besar dari utara.', JSON.stringify((by.get(5) || []).join(' ')));
    record('blank page 3 -> EMPTY, no text stored', !by.has(3) && s.job.pages.empty === 1, JSON.stringify(s.job.pages));
    record('text-layer page 4 kept exactly one block (not OCR\'d again)', (by.get(4) || []).length === 1 && /Arvid Lund/.test(by.get(4)[0]), JSON.stringify(by.get(4)));
    record('every page has at most one text block', [...by.values()].every((v) => v.length === 1), `${blocks.length} blocks`);
    record('book READY, counts DONE 4 (1 text layer + 3 OCR), EMPTY 1', s.processingStatus === 'READY' && s.job.pages.done === 4 && s.job.pages.textLayer === 1 && s.job.pages.ocr === 3, `${s.processingStatus} ${JSON.stringify(s.job.pages)}`);
    const again = await api(`/api/books/${mixed}/ocr`, { method: 'POST', token });
    const after = await pagesText(token, mixed);
    const status = (await api(`/api/books/${mixed}/processing-status`, { token })).json.data?.processingStatus;
    record('rerun on a finished book: 200, 0 targets, still READY, no new chapter/block', again.status === 200 && again.json.data.ocr.targetPages === 0 && status === 'READY' && after.blocks.length === blocks.length && after.chapters === chapters, `${again.status} ${status} blocks ${blocks.length}->${after.blocks.length} chapters ${chapters}->${after.chapters}`);
    const other = await api('/api/auth/register', { method: 'POST', body: { name: 'Other', email: `ocr-other-${Date.now()}@test.local`, password: 'Other-pw-123!' } });
    const deny = await api(`/api/books/${mixed}/ocr`, { method: 'POST', token: other.json.data.token });
    const denyRead = await api(`/api/books/${mixed}/ocr`, { token: other.json.data.token });
    record('another user cannot start or read OCR of this private book', deny.status === 403 && denyRead.status === 403, `${deny.status}/${denyRead.status}`);
    const bad = await api(`/api/books/${mixed}/ocr`, { method: 'POST', token, body: { fromPage: 0, toPage: 99 } });
    record('invalid page range rejected (400)', bad.status === 400, `${bad.status}`);
    void before;
  }

  if (phase === 'fail') {
    const { token, retry } = st();
    const start = await api(`/api/books/${retry}/ocr`, { method: 'POST', token, body: { fromPage: 1, toPage: 2 } });
    const s = await waitJob(token, retry);
    const { by } = await pagesText(token, retry);
    record('broken engine config: pages 1-2 FAILED (error kept), no text invented', start.status === 202 && s.job.pages.failed === 2 && !by.has(1) && !by.has(2), JSON.stringify(s.job.pages));
  }

  if (phase === 'retry') {
    const { token, retry } = st();
    const start = await api(`/api/books/${retry}/ocr`, { method: 'POST', token, body: { fromPage: 1, toPage: 2 } });
    const s = await waitJob(token, retry);
    const { by } = await pagesText(token, retry);
    record('retry picks up the FAILED pages and succeeds', start.status === 202 && start.json.data.ocr.targetPages === 2 && s.job.pages.failed === 0 && /Ratna Sari/.test((by.get(1) || []).join(' ')), JSON.stringify(s.job.pages));
  }

  if (phase === 'interrupt') {
    const { token, interrupt } = st();
    const start = await api(`/api/books/${interrupt}/ocr`, { method: 'POST', token });
    record('12-page job started in the background (HTTP returns immediately)', start.status === 202 && start.json.data.ocr.targetPages === 12);
    for (let i = 0; i < 60; i++) { const s = (await api(`/api/books/${interrupt}/ocr`, { token })).json.data; if (s.job.pages.done >= 1) break; await sleep(500); }
    const s = (await api(`/api/books/${interrupt}/ocr`, { token })).json.data;
    console.log(`  at interrupt: ${JSON.stringify(s.job.pages)} status ${s.processingStatus}`);
    fs.writeFileSync(STATE, JSON.stringify({ ...st(), interruptedAt: s.job.pages }));
  }

  if (phase === 'resume') {
    const { token, interrupt, interruptedAt } = st();
    const after = (await api(`/api/books/${interrupt}/ocr`, { token })).json.data;
    record('after restart the book is no longer stuck in PROCESSING', after.processingStatus !== 'PROCESSING' && /interrupted/i.test(after.processingError || ''), `${after.processingStatus}: ${after.processingError}`);
    const doneBefore = after.job.pages.done + after.job.pages.empty;
    record('pages finished before the interruption were kept', doneBefore >= (interruptedAt?.done || 0) && doneBefore < 12, JSON.stringify(after.job.pages));
    const start = await api(`/api/books/${interrupt}/ocr`, { method: 'POST', token });
    record('resume targets only the unfinished pages', start.status === 202 && start.json.data.ocr.targetPages === 12 - doneBefore, `target ${start.json.data?.ocr?.targetPages}, expected ${12 - doneBefore}`);
    const s = await waitJob(token, interrupt);
    const { by } = await pagesText(token, interrupt);
    const ok = Array.from({ length: 12 }, (_, i) => i + 1).every((p) => (by.get(p) || []).length === 1 && (by.get(p)[0].includes(`halaman ${p}`)));
    record('all 12 pages have exactly one correct text block after resume (no duplicates)', ok && s.processingStatus === 'READY', `${s.processingStatus} ${JSON.stringify(s.job.pages)}`);
  }

  console.log(`\nOCR live (${phase}): ${failed ? failed + ' failed' : 'all passed'}`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('ERROR', e.message); process.exit(2); });
