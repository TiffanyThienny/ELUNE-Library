/**
 * Bookmarks and notes on a SCANNED book, against the real local stack (backend,
 * PostgreSQL, Tesseract). A test account uploads a scanned PDF and runs real OCR
 * on a small page range only (default 1-15; the rest of the book is not
 * processed). Then the bookmark and note flows run in the browser on page 10:
 * add, refresh, list page, open from the list, edit, delete, logout + login,
 * and user isolation.
 *
 * Usage (from frontend/, after browser-e2e-local.mjs wrote its state file):
 *   SCAN_PDF=<path to scanned pdf> node tests/browser-scanned-book-check.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const FRONTEND = process.env.ELUNE_URL || 'http://127.0.0.1:5173';
const API = process.env.ELUNE_API || 'http://localhost:5050';
const S = JSON.parse(readFileSync(join(tmpdir(), 'elune-e2e-state.json'), 'utf8'));
const PDF = process.env.SCAN_PDF;
const OCR_TO = Number(process.env.OCR_TO || 15);
const PAGE = 10;
const RUN = Date.now();
const chromePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => existsSync(p));
if (!PDF || !existsSync(PDF)) { console.error('Set SCAN_PDF to a scanned PDF'); process.exit(2); }

const results = [];
const record = (area, name, ok, detail = '') => { results.push({ ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${area}] ${name}${detail ? ' — ' + detail : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (path, { method = 'GET', token, body, form } = {}) => {
  const res = await fetch(`${API}${path}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: form || (body ? JSON.stringify(body) : undefined) });
  return { status: res.status, json: await res.json().catch(() => ({})) };
};
const getJson = (port, path) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }); }).on('error', reject);
});
const work = mkdtempSync(join(tmpdir(), 'elune-scan-'));
const port = 9600 + Math.floor(Math.random() * 90);
const chrome = spawn(chromePath, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${join(work, 'p')}`, '--no-first-run', '--disable-gpu', '--window-size=1400,1000'], { stdio: 'ignore' });
let ws, msgId = 0;
const pending = new Map();
const send = (method, params = {}) => new Promise((resolve) => { const id = ++msgId; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
const evalExpr = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 200)); return r.result?.result?.value; };
const waitFor = async (expr, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await evalExpr(expr)) return true; } catch {} await sleep(250); } return false; };
const go = async (path) => { await send('Page.navigate', { url: `${FRONTEND}${path}` }); await sleep(700); };
const clickSel = (sel) => evalExpr(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b || b.disabled) return false; b.click(); return true; })()`);
const clickText = (re) => evalExpr(`(() => { const b = Array.from(document.querySelectorAll('button')).find(x => ${re}.test((x.innerText || '').trim()) && !x.disabled); if (!b) return false; b.click(); return true; })()`);
const setValue = (sel, v, proto = 'HTMLInputElement') => evalExpr(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; Object.getOwnPropertyDescriptor(${proto}.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
const body = () => evalExpr('document.body.innerText');
const canvasReady = `(() => { const c = document.querySelector('canvas'); return !!c && c.width > 0; })()`;
const onPage = (n) => `document.body.innerText.includes('Page ${n} of ')`;
async function login(email, pw) {
  await go('/login'); await waitFor(`!!document.querySelector('input[type=email]')`);
  await setValue('input[type=email]', email); await setValue('input[type=password]', pw);
  await clickSel('button[type=submit]');
  return waitFor(`!!localStorage.getItem('elune_token') && !location.pathname.startsWith('/login')`, 10000);
}
async function logoutUi() {
  await go('/home'); await sleep(800);
  await evalExpr(`(() => { const b = Array.from(document.querySelectorAll('nav button')).find(x => /E2E Reader A/.test(x.textContent || '')); if (b) b.click(); return !!b; })()`);
  await sleep(400);
  const ok = await clickText('/Sign ?Out|Log ?out/i');
  await sleep(800);
  return ok && !(await evalExpr(`!!localStorage.getItem('elune_token')`));
}
const openBookAtPage = async (id, page) => {
  await go(`/read/${id}?page=${page}`);
  await waitFor(canvasReady, 60000);
  return waitFor(onPage(page), 20000);
};

async function main() {
  let target = null;
  for (let i = 0; i < 40 && !target; i++) { try { target = (await getJson(port, '/json')).find((t) => t.type === 'page'); } catch {} if (!target) await sleep(250); }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  await send('Page.enable'); await send('Runtime.enable');

  // ---------- Setup: upload + small real OCR sample ----------
  const tok = (await api('/api/auth/login', { method: 'POST', body: { email: S.emailA, password: S.pw } })).json.data.token;
  const fd = new FormData();
  fd.append('title', `Scanned copy ${RUN}`); fd.append('author', 'Scan QA'); fd.append('visibility', 'PRIVATE');
  fd.append('file', new Blob([readFileSync(PDF)], { type: 'application/pdf' }), 'scan.pdf');
  const t0 = Date.now();
  const up = await api('/api/books/upload', { method: 'POST', token: tok, form: fd });
  const book = up.json.data?.book;
  record('Setup', `scanned PDF uploaded (${(statSync(PDF).size / 1048576).toFixed(1)} MB) and detected as scanned`, up.status === 201 && book?.isScanned === true, `${up.status} ${book?.totalPages} pages in ${Date.now() - t0} ms`);
  const st0 = (await api(`/api/books/${book.id}/ocr`, { token: tok })).json.data;
  const start = await api(`/api/books/${book.id}/ocr`, { method: 'POST', token: tok, body: { fromPage: 1, toPage: OCR_TO } });
  const tOcr = Date.now();
  let st = null;
  for (let i = 0; i < 400; i++) { await sleep(1500); st = (await api(`/api/books/${book.id}/ocr`, { token: tok })).json.data; if (st?.job?.state !== 'running') break; }
  const secs = (Date.now() - tOcr) / 1000;
  const pg = st.job.pages;
  record('OCR sample', `pages 1-${OCR_TO} recognized in the background; the rest untouched`, [200, 202].includes(start.status) && pg.ocr + pg.empty === OCR_TO && pg.pending === book.totalPages - OCR_TO,
    `${secs.toFixed(1)} s total, ${(secs / OCR_TO).toFixed(2)} s/page; ocr ${pg.ocr}, blank ${pg.empty}, pending ${pg.pending} (was ${st0.job.pages.pending})`);
  const content = (await api(`/api/books/${book.id}/content`, { token: tok })).json.data;
  const blocks = (content.chapters || []).flatMap((c) => (c.contentBlocks || []).map((b) => ({ ...b, chapterId: b.chapterId || c.id })));
  const p10 = blocks.find((b) => b.pageNumber === PAGE);
  record('OCR sample', `page ${PAGE} has stored OCR text`, !!p10 && p10.text.length > 200, JSON.stringify((p10?.text || '').slice(0, 90)));
  console.log(`INFO stored OCR text pages 1-${OCR_TO}: ${blocks.reduce((n, b) => n + b.text.length, 0)} characters`);

  // ---------- Bookmark flow (page 10) ----------
  record('Bookmark', 'login through the UI', await login(S.emailA, S.pw));
  await go(`/read/${book.id}`); await waitFor(canvasReady, 60000); await waitFor(onPage(1), 20000);
  await setValue('input[type=number][max]', String(PAGE));
  record('Bookmark', `1-2. open the book and go to page ${PAGE} with the page field`, await waitFor(onPage(PAGE), 15000));
  await clickSel('button[title="Bookmark this page"]');
  const marked = await waitFor(`!!document.querySelector('button[title="Remove bookmark on this page"]')`, 8000);
  let bms = (await api('/api/bookmarks', { token: tok })).json.data.bookmarks.filter((b) => b.bookId === book.id);
  record('Bookmark', '3. bookmark added (button active, saved in PostgreSQL for this user/book/page)', marked && bms.length === 1 && bms[0].pageNumber === PAGE, JSON.stringify(bms.map((b) => b.pageNumber)));
  // Duplicate check: remove, then click "Bookmark this page" three times in a row (same tick).
  await clickSel('button[title="Remove bookmark on this page"]');
  await waitFor(`!!document.querySelector('button[title="Bookmark this page"]')`, 8000);
  await evalExpr(`(() => { const b = document.querySelector('button[title="Bookmark this page"]'); b.click(); b.click(); b.click(); return true; })()`);
  await waitFor(`!!document.querySelector('button[title="Remove bookmark on this page"]')`, 8000); await sleep(1500);
  const dupApi = await api(`/api/books/${book.id}/bookmarks`, { method: 'POST', token: tok, body: { chapterId: p10.chapterId, contentBlockId: p10.id, pageNumber: PAGE } });
  bms = (await api('/api/bookmarks', { token: tok })).json.data.bookmarks.filter((b) => b.bookId === book.id);
  record('Bookmark', 'triple click + a direct duplicate API request still leave exactly one bookmark', bms.length === 1 && bms[0].pageNumber === PAGE, `${bms.length} rows; duplicate POST -> ${dupApi.status}`);
  await sleep(1500); // reading progress is saved
  await send('Page.reload'); await sleep(800); await waitFor(canvasReady, 60000);
  const backOnPage = await waitFor(onPage(PAGE), 20000);
  const stillMarked = await waitFor(`!!document.querySelector('button[title="Remove bookmark on this page"]')`, 8000);
  record('Bookmark', `4-5. after refresh: reader back on page ${PAGE}, bookmark still active`, backOnPage && stillMarked);
  await go('/bookmarks'); await waitFor(`document.body.innerText.includes(${JSON.stringify(book.title)})`, 10000);
  const bmText = await body();
  record('Bookmark', '6-7. Bookmarks page lists it with the book title and page', bmText.includes(book.title) && new RegExp(`Page ${PAGE}\\b`).test(bmText));
  await go(`/read/${book.id}?page=1`); await waitFor(onPage(1), 30000); await sleep(1500); // move away first
  await go('/bookmarks'); await waitFor(`document.body.innerText.includes(${JSON.stringify(book.title)})`, 10000);
  await evalExpr(`(() => { const card = Array.from(document.querySelectorAll('div')).filter(d => d.innerText && d.innerText.includes(${JSON.stringify(book.title)}) && d.querySelector('button')).pop(); if (card) card.click(); return !!card; })()`);
  await waitFor(`location.pathname === '/read/${book.id}'`, 8000); await waitFor(canvasReady, 60000);
  record('Bookmark', `8-9. clicking it opens the reader on page ${PAGE}`, await waitFor(onPage(PAGE), 20000), await evalExpr('location.pathname + location.search'));
  await clickSel('button[title="Remove bookmark on this page"]');
  const unmarked = await waitFor(`!!document.querySelector('button[title="Bookmark this page"]')`, 8000);
  await go('/bookmarks'); await sleep(1800);
  const bmAfter = (await api('/api/bookmarks', { token: tok })).json.data.bookmarks.filter((b) => b.bookId === book.id);
  record('Bookmark', '10-11. removed: button inactive, gone from the Bookmarks page and the database', unmarked && !(await body()).includes(book.title) && bmAfter.length === 0);
  // A bookmark that should survive the logout:
  await openBookAtPage(book.id, 12);
  await clickSel('button[title="Bookmark this page"]'); await waitFor(`!!document.querySelector('button[title="Remove bookmark on this page"]')`, 8000);

  // ---------- Notes flow (page 10) ----------
  await openBookAtPage(book.id, PAGE);
  await clickSel('button[title="Notes for this book"]'); await waitFor(`!!document.querySelector('#new-note')`, 8000);
  const noteText = `Catatan halaman ${PAGE} — QA ${RUN}`;
  await setValue('#new-note', noteText, 'HTMLTextAreaElement'); await clickText('/^Save note$/');
  const saved = await waitFor(`document.body.innerText.includes(${JSON.stringify(noteText)}) && document.body.innerText.includes('Note saved on page ${PAGE}')`, 8000);
  let notes = (await api(`/api/books/${book.id}/notes`, { token: tok })).json.data.notes;
  record('Notes', `1. note created for page ${PAGE} (UI confirms only after the server saved it; row in PostgreSQL)`, saved && notes.length === 1 && notes[0].pageNumber === PAGE && notes[0].content === noteText);
  await send('Page.reload'); await sleep(800); await waitFor(canvasReady, 60000);
  await clickSel('button[title="Notes for this book"]'); await sleep(600);
  record('Notes', '2-3. after refresh the note is still there', await waitFor(`document.body.innerText.includes(${JSON.stringify(noteText)})`, 8000));
  const edited = `${noteText} (diedit)`;
  await clickSel('button[title="Edit note"]'); await waitFor(`!!document.querySelector('textarea[aria-label="Edit note text"]')`, 5000);
  await setValue('textarea[aria-label="Edit note text"]', edited, 'HTMLTextAreaElement'); await clickText('/^Save changes$/');
  await waitFor(`document.body.innerText.includes(${JSON.stringify(edited)})`, 8000);
  notes = (await api(`/api/books/${book.id}/notes`, { token: tok })).json.data.notes;
  record('Notes', '4-5. edited: new text shown and stored', notes.length === 1 && notes[0].content === edited);
  await go('/notes'); await waitFor(`document.body.innerText.includes(${JSON.stringify(edited)})`, 10000);
  const nText = await body();
  record('Notes', '6-7. Notes page shows it with book title and page', nText.includes(edited) && nText.includes(book.title) && new RegExp(`Page ${PAGE}\\b`).test(nText));
  await go(`/read/${book.id}?page=1`); await waitFor(onPage(1), 30000); await sleep(1500);
  await go('/notes'); await waitFor(`document.body.innerText.includes(${JSON.stringify(edited)})`, 10000);
  await evalExpr(`(() => { const card = Array.from(document.querySelectorAll('div')).filter(d => d.innerText && d.innerText.includes(${JSON.stringify(edited)}) && d.querySelector('button')).pop(); if (card) card.click(); return !!card; })()`);
  await waitFor(`location.pathname === '/read/${book.id}'`, 8000); await waitFor(canvasReady, 60000);
  record('Notes', `8-9. clicking it opens the book on page ${PAGE}`, await waitFor(onPage(PAGE), 20000));
  await clickSel('button[title="Notes for this book"]'); await sleep(500);
  await clickSel('button[title="Delete note"]'); await sleep(500);
  const asked = !!(await evalExpr(`!!document.querySelector('[role=alertdialog][aria-label="Confirm note deletion"]')`));
  const notYet = (await api(`/api/books/${book.id}/notes`, { token: tok })).json.data.notes.length === 1;
  record('Notes', '10a. delete asks for confirmation; nothing deleted yet', asked && notYet);
  await evalExpr(`(() => { const b = Array.from(document.querySelectorAll('[role=alertdialog] button')).find(x => x.innerText.trim() === 'Delete'); if (b) b.click(); return !!b; })()`);
  await waitFor(`!document.body.innerText.includes(${JSON.stringify(edited)})`, 8000);
  await go('/notes'); await sleep(1800);
  notes = (await api(`/api/books/${book.id}/notes`, { token: tok })).json.data.notes;
  record('Notes', '10-11. confirmed: gone from the reader, the Notes page and the database', !(await body()).includes(edited) && notes.length === 0);
  // A note that should survive the logout:
  const keepNote = `Catatan tetap ${RUN}`;
  await openBookAtPage(book.id, PAGE);
  await clickSel('button[title="Notes for this book"]'); await waitFor(`!!document.querySelector('#new-note')`, 8000);
  await setValue('#new-note', keepNote, 'HTMLTextAreaElement'); await clickText('/^Save note$/');
  await waitFor(`document.body.innerText.includes(${JSON.stringify(keepNote)})`, 8000);

  // ---------- Logout / login persistence ----------
  record('Persistence', '12. logout through the account menu clears the session', await logoutUi());
  await go('/bookmarks'); await sleep(1200);
  record('Persistence', 'logged out: Bookmarks page redirects to login', (await evalExpr('location.pathname')) === '/login');
  await login(S.emailA, S.pw);
  await go('/bookmarks'); await waitFor(`document.body.innerText.includes(${JSON.stringify(book.title)})`, 10000);
  const bAfter = await body();
  await go('/notes'); await waitFor(`document.body.innerText.includes(${JSON.stringify(keepNote)})`, 10000);
  const nAfter = await body();
  const bmRows = (await api('/api/bookmarks', { token: tok })).json.data.bookmarks.filter((b) => b.bookId === book.id).map((b) => b.pageNumber);
  record('Persistence', '13. after login: page-12 bookmark and the kept note are there; deleted ones stay deleted', bAfter.includes(book.title) && /Page 12\b/.test(bAfter) && JSON.stringify(bmRows) === '[12]' && nAfter.includes(keepNote) && !nAfter.includes(edited), `bookmark pages ${JSON.stringify(bmRows)}`);
  await openBookAtPage(book.id, PAGE);
  record('Persistence', `reader after login: page ${PAGE} not bookmarked (it was removed)`, !!(await evalExpr(`!!document.querySelector('button[title="Bookmark this page"]')`)));

  // ---------- User isolation ----------
  const tokB = (await api('/api/auth/login', { method: 'POST', body: { email: S.emailB, password: S.pw } })).json.data.token;
  const bB = (await api('/api/bookmarks', { token: tokB })).json.data.bookmarks;
  const nB = (await api('/api/notes', { token: tokB })).json.data.notes;
  const bookB = await api(`/api/books/${book.id}/content`, { token: tokB });
  const notesB = await api(`/api/books/${book.id}/notes`, { token: tokB });
  const aNote = (await api(`/api/books/${book.id}/notes`, { token: tok })).json.data.notes[0];
  const editB = await api(`/api/notes/${aNote.id}`, { method: 'PUT', token: tokB, body: { content: 'hijack' } });
  const stillA = (await api(`/api/books/${book.id}/notes`, { token: tok })).json.data.notes[0];
  record('Isolation', "user B sees none of A's bookmarks/notes, cannot open A's private scanned book, its notes, or edit A's note",
    !bB.some((b) => b.bookId === book.id) && !nB.some((n) => n.bookId === book.id) && [403, 404].includes(bookB.status) && [403, 404].includes(notesB.status) && [403, 404].includes(editB.status) && stillA.content === keepNote,
    `content ${bookB.status}, notes ${notesB.status}, edit ${editB.status}`);
  const noAuth = await api(`/api/books/${book.id}/notes`);
  record('Isolation', 'no token -> 401', noAuth.status === 401, `${noAuth.status}`);

  console.log(`INFO test book ${book.id} (owned by the test account) is kept for later checks.`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nScanned-book bookmark/notes check: ${results.length - failed} passed, ${failed} failed, ${results.length} total`);
  return failed;
}
main().then((f) => { try { ws.close(); } catch {} chrome.kill(); setTimeout(() => { rmSync(work, { recursive: true, force: true }); process.exit(f ? 1 : 0); }, 700); })
  .catch((e) => { console.error('ERROR', e.stack || e.message); chrome.kill(); setTimeout(() => process.exit(2), 700); });
