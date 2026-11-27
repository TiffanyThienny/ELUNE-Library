/**
 * End-to-end QA against the REAL local stack (no mock data):
 *   frontend  http://127.0.0.1:5173  (built with VITE_API_URL -> backend)
 *   backend   http://localhost:5050  (isolated database)
 *
 * Drives headless Chrome over CDP (no new dependency) with fresh, throw-away
 * test accounts and generated fixtures:
 *   - a 400-page text PDF with known facts on pages 3, 18, 317 and 400
 *   - a 3-page scanned PDF (JPEG page images, no text layer) for OCR
 *   - a PNG cover
 * Every UI result is cross-checked through the backend API.
 *
 * Usage (from frontend/):
 *   node tests/browser-e2e-local.mjs            full run; writes state to $TMP/elune-e2e-state.json
 *   PHASE=verify node tests/browser-e2e-local.mjs   after a backend restart: re-check persisted data
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const FRONTEND = process.env.ELUNE_URL || 'http://127.0.0.1:5173';
const API = process.env.ELUNE_API || 'http://localhost:5050';
const PHASE = process.env.PHASE || 'all';
const STATE_FILE = join(tmpdir(), 'elune-e2e-state.json');
const RUN = Date.now();
const PW = `E2e-${RUN}-pw!`;

const CHROME_PATHS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];
const chromePath = CHROME_PATHS.find((p) => existsSync(p));
if (!chromePath) { console.error('NO_BROWSER'); process.exit(3); }

const results = [];
const record = (area, name, ok, detail = '') => {
  results.push({ area, name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${area}] ${name}${detail ? ' — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (path, { method = 'GET', token, body, raw } = {}) => {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? (body instanceof FormData ? body : JSON.stringify(body)) : undefined,
  });
  if (raw) return res;
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
};

// ---------- fixtures ----------
const esc = (t) => t.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
function pdfFromObjects(objs) {
  let out = '%PDF-1.4\n';
  const parts = [Buffer.from(out, 'latin1')];
  const offsets = [];
  let len = parts[0].length;
  objs.forEach((o, i) => {
    offsets.push(len);
    const head = Buffer.from(`${i + 1} 0 obj\n`, 'latin1');
    const body = Buffer.isBuffer(o) ? o : Buffer.from(o, 'latin1');
    const tail = Buffer.from('\nendobj\n', 'latin1');
    parts.push(head, body, tail);
    len += head.length + body.length + tail.length;
  });
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach((off) => { xref += `${String(off).padStart(10, '0')} 00000 n \n`; });
  xref += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${len}\n%%EOF\n`;
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}
const FACTS = {
  3: 'The lighthouse keeper of Port Selene is named Arvid Lund.',
  18: 'The harbor council bans lanterns made of copper after the storm.',
  317: 'The great lens of the lighthouse was ground from blue Varrow glass.',
  400: 'In the final chapter Arvid hands the lighthouse key to his niece Mira.',
};
function buildTextPdf(pages = 400) {
  // objects: 1 catalog, 2 pages, 3 font, then (page, content) pairs
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', null, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const kids = [];
  for (let p = 1; p <= pages; p++) {
    const lines = [`Chronicle of Port Selene - page ${p}.`, `This page describes ordinary harbor life on day ${p} of the year.`];
    if (FACTS[p]) lines.push(FACTS[p]);
    const ops = lines.map((l, i) => `BT /F1 12 Tf 50 ${740 - i * 20} Td (${esc(l)}) Tj ET`).join('\n');
    const pageObj = objs.length + 1;
    kids.push(`${pageObj} 0 R`);
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${pageObj + 1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    objs.push(`<< /Length ${ops.length} >>\nstream\n${ops}\nendstream`);
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>`;
  return pdfFromObjects(objs);
}
function buildImagePdf(jpegs) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', null];
  const kids = [];
  jpegs.forEach(({ data, w, h }) => {
    const page = objs.length + 1;
    kids.push(`${page} 0 R`);
    const draw = `q 612 0 0 792 0 0 cm /Im0 Do Q`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${page + 1} 0 R /Resources << /XObject << /Im0 ${page + 2} 0 R >> >> >>`);
    objs.push(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
    objs.push(Buffer.concat([
      Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${data.length} >>\nstream\n`, 'latin1'),
      data,
      Buffer.from('\nendstream', 'latin1'),
    ]));
  });
  objs[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${jpegs.length} >>`;
  return pdfFromObjects(objs);
}

// ---------- CDP ----------
const getJson = (port, path) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path }, (res) => {
    let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
  }).on('error', reject);
});
const work = mkdtempSync(join(tmpdir(), 'elune-e2e-'));
const userDir = join(work, 'profile');
const port = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(chromePath, [
  '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${userDir}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1400,1000',
], { stdio: 'ignore' });
let ws;
const cleanup = () => { try { ws?.close(); } catch {} try { chrome.kill(); } catch {} setTimeout(() => { try { rmSync(work, { recursive: true, force: true }); } catch {} }, 500); };

let msgId = 0;
const pending = new Map();
const consoleErrors = [];
const send = (method, params = {}) => new Promise((resolve) => { const id = ++msgId; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
const evalExpr = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
  return r.result?.result?.value;
};
const waitFor = async (expr, timeoutMs = 15000) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { try { if (await evalExpr(expr)) return true; } catch {} await sleep(250); }
  return false;
};
const go = async (path) => { await send('Page.navigate', { url: `${FRONTEND}${path}` }); await sleep(600); };
const body = () => evalExpr('document.body.innerText');
// React-controlled input: use the native setter so onChange fires.
const typeInto = (selector, value) => evalExpr(`(() => {
  const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false;
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
const clickText = (re, tag = 'button') => evalExpr(`(() => { const b = Array.from(document.querySelectorAll(${JSON.stringify(tag)})).find(x => ${re}.test((x.innerText || x.title || x.getAttribute('aria-label') || '').trim()) && !x.disabled); if (!b) return false; b.click(); return true; })()`);
const clickSel = (sel) => evalExpr(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b) return false; b.click(); return true; })()`);
async function setFile(selector, filePath) {
  const doc = await send('DOM.getDocument', { depth: 1 });
  const q = await send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector });
  if (!q.result?.nodeId) return false;
  const r = await send('DOM.setFileInputFiles', { nodeId: q.result.nodeId, files: [filePath] });
  return !r.error;
}
const readerPage = () => evalExpr(`(() => { const i = document.querySelector('input[type=number]'); return i ? Number(i.value) : null; })()`);
const readerTotal = () => evalExpr(`(() => { const m = document.body.innerText.match(/Page\\s*\\n?\\s*\\d*\\s*\\/\\s*(\\d+)/); const t = Array.from(document.querySelectorAll('span')).map(s => s.innerText).find(t => /^\\/\\s*\\d+$/.test(t)); return t ? Number(t.replace(/\\D/g, '')) : null; })()`);
const setReaderPage = (n) => typeInto('input[type=number]', String(n));
const tokenInPage = () => evalExpr(`localStorage.getItem('elune_token')`);

async function connect() {
  let target = null;
  for (let i = 0; i < 40 && !target; i++) {
    try { target = (await getJson(port, '/json')).find((t) => t.type === 'page' && t.webSocketDebuggerUrl); } catch {}
    if (!target) await sleep(250);
  }
  if (!target) throw new Error('CDP target not found');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') consoleErrors.push(m.params.exceptionDetails?.exception?.description?.split('\n')[0] || 'exception');
  };
  await send('Page.enable'); await send('Runtime.enable'); await send('DOM.enable');
}

async function login(email, password) {
  await go('/login');
  await waitFor(`!!document.querySelector('input[type=email]')`);
  await typeInto('input[type=email]', email);
  await typeInto('input[type=password]', password);
  await clickSel('button[type=submit]');
  return waitFor(`!!localStorage.getItem('elune_token') && !location.pathname.startsWith('/login')`, 10000);
}

// ---------- phases ----------
async function fullRun() {
  // Fixtures (scanned pages + cover rendered by the browser's own canvas).
  await go('/');
  const textPdfPath = join(work, 'chronicle-400.pdf');
  writeFileSync(textPdfPath, buildTextPdf(400));
  const art = await evalExpr(`(() => {
    const page = (lines, blank) => { const c = document.createElement('canvas'); c.width = 1240; c.height = 1604; const x = c.getContext('2d');
      x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.fillStyle = '#000'; x.font = '56px Arial';
      if (!blank) lines.forEach((l, i) => x.fillText(l, 90, 200 + i * 110));
      return c.toDataURL('image/jpeg', 0.92).split(',')[1]; };
    const cover = (() => { const c = document.createElement('canvas'); c.width = 400; c.height = 600; const x = c.getContext('2d');
      x.fillStyle = '#4A3E3D'; x.fillRect(0, 0, 400, 600); x.fillStyle = '#FAF0E6'; x.font = 'bold 40px Georgia'; x.fillText('PORT SELENE', 40, 300);
      return c.toDataURL('image/png').split(',')[1]; })();
    return { p1: page(['The orchard of Velmont', 'grows silver pears.']), p2: page(['The river Ostra freezes', 'every winter.']), p3: page([], true), cover, w: 1240, h: 1604 };
  })()`);
  const scannedPath = join(work, 'scanned-3.pdf');
  writeFileSync(scannedPath, buildImagePdf([art.p1, art.p2, art.p3].map((b) => ({ data: Buffer.from(b, 'base64'), w: art.w, h: art.h }))));
  const coverPath = join(work, 'cover.png');
  writeFileSync(coverPath, Buffer.from(art.cover, 'base64'));

  // 1. Registration through the UI (user A)
  const emailA = `e2e-a-${RUN}@test.local`;
  await go('/register');
  await waitFor(`!!document.querySelector('input[type=email]')`);
  await typeInto('input[type=text]', 'E2E Reader A');
  await typeInto('input[type=email]', emailA);
  await typeInto('input[type=password]', PW);
  await clickSel('button[type=submit]');
  const registered = await waitFor(`location.pathname === '/home' && !!localStorage.getItem('elune_token')`, 10000);
  record('Authentication', 'register through UI -> /home with JWT', registered);
  const tokenA = await tokenInPage();
  const me = await api('/api/auth/me', { token: tokenA });
  record('User profile', 'GET /api/auth/me returns the registered user (role USER)', me.status === 200 && me.json.data?.user?.email === emailA && me.json.data.user.role === 'USER');
  const userAId = me.json.data?.user?.id;

  // 2. Explore / Home render with the real backend
  await go('/explore');
  record('Explore', 'Explore page renders without errors', await waitFor(`document.body.innerText.length > 50`), '');
  const explore = await api('/api/books');
  record('Explore', 'public catalog API responds', explore.status === 200 && Array.isArray(explore.json.data?.books));
  await go('/home');
  record('Home', 'Home dashboard renders', await waitFor(`document.body.innerText.length > 50 && !/Something went wrong/i.test(document.body.innerText)`));

  // 3. Upload through the UI (PDF + cover, private)
  await go('/upload');
  await waitFor(`!!document.querySelector('input[aria-label="Book file"]')`);
  const bookTitle = `Chronicle of Port Selene ${RUN}`;
  await typeInto('input[placeholder="e.g. Nicomachean Ethics"]', bookTitle);
  await typeInto('input[placeholder="e.g. Aristotle"]', 'E2E Author');
  const fileSet = await setFile('input[aria-label="Book file"]', textPdfPath);
  const coverSet = await setFile('input[aria-label="Cover image"]', coverPath);
  record('Upload', 'PDF and cover attached to the upload form', fileSet && coverSet);
  await sleep(800);
  await clickSel('button[type=submit]');
  const uploaded = await waitFor(`location.pathname === '/library'`, 120000);
  const ups = await api('/api/books/my-uploads', { token: tokenA });
  const book = (ups.json.data?.books || []).find((b) => b.title === bookTitle);
  record('Upload', 'upload completes and redirects to My Library', uploaded, uploaded ? '' : (await body()).slice(0, 200));
  record('Upload', 'book persisted with owner, PRIVATE/APPROVED, READY, 400 pages', !!book && book.uploadedBy === userAId && book.visibility === 'PRIVATE' && book.status === 'APPROVED' && book.totalPages === 400, book ? `${book.visibility}/${book.status}/${book.totalPages}` : 'not found');
  const bookId = book?.id;
  record('Cover', 'cover stored and returned as an (owner-signed) URL', !!book?.coverUrl && /\/uploads\/.+\.(png|jpe?g|webp)/.test(book.coverUrl), book?.coverUrl ? book.coverUrl.split('?')[0] : 'none');
  if (book?.coverUrl) {
    const coverRes = await fetch(book.coverUrl.startsWith('http') ? book.coverUrl : `${API}${book.coverUrl}`);
    const anon = await fetch(`${API}${book.coverUrl.split('?')[0]}`);
    record('Cover', 'signed cover loads (200 image); unsigned URL of a private cover is refused', coverRes.status === 200 && /image/.test(coverRes.headers.get('content-type') || '') && anon.status === 404, `signed ${coverRes.status}, unsigned ${anon.status}`);
  }
  // Evidence for the wait below: what the page shows at the moment the URL changed.
  const atRedirect = await body();
  console.log(`  library at redirect: loading=${/Accessing your personal archives/.test(atRedirect)} title=${atRedirect.includes(bookTitle)}`);
  const t0 = Date.now();
  await waitFor(`document.body.innerText.includes(${JSON.stringify(bookTitle)})`, 15000);
  console.log(`  library title rendered ${Date.now() - t0} ms after the redirect check`);
  await waitFor(`Array.from(document.images).some(i => i.complete && i.naturalWidth === 400 && /uploads/.test(i.src))`, 10000);
  const libText = await body();
  record('My Library', 'uploaded title appears in My Library', libText.includes(bookTitle));
  const libraryImg = await evalExpr(`Array.from(document.images).some(i => i.complete && i.naturalWidth === 400 && /uploads/.test(i.src))`);
  record('Cover', 'cover image actually renders in My Library', !!libraryImg);

  // 4. Text extraction (server side)
  const content = await api(`/api/books/${bookId}/content`, { token: tokenA });
  const blocks = (content.json.data?.chapters || []).flatMap((c) => c.contentBlocks || []);
  const onPage = (p) => blocks.filter((b) => b.pageNumber === p).map((b) => b.text).join(' ');
  record('Text extraction', 'extracted text keeps page numbers (facts found on pages 3, 18, 317, 400)', Object.entries(FACTS).every(([p, f]) => onPage(Number(p)).includes(f)), `${blocks.length} blocks`);
  const ordered = blocks.every((b, i) => i === 0 || (blocks[i - 1].pageNumber || 0) <= (b.pageNumber || 0));
  record('Text extraction', 'page order preserved', ordered);

  // 5. Reader: render, page count, navigation, zoom, progress
  await go(`/read/${bookId}`);
  const rendered = await waitFor(`(() => { const c = document.querySelector('canvas'); return !!c && c.width > 0; })()`, 30000);
  record('PDF reader', 'owner opens own private PDF (canvas rendered, no access error)', rendered && !/Access denied|permission/i.test(await body()));
  record('PDF reader', 'real page count shown (400)', (await readerTotal()) === 400, `shown ${await readerTotal()}`);
  const p1Progress = await api(`/api/reader/${bookId}`, { token: tokenA });
  await clickText('/Next Page/');
  await sleep(500);
  record('PDF navigation', 'Next Page -> page 2', (await readerPage()) === 2);
  await clickText('/Prev Page/');
  await sleep(500);
  record('PDF navigation', 'Prev Page -> page 1', (await readerPage()) === 1);
  const w0 = await evalExpr(`document.querySelector('canvas').width`);
  await clickSel('button[title="Zoom In"]'); await sleep(1200);
  const w1 = await evalExpr(`document.querySelector('canvas').width`);
  await clickSel('button[title="Zoom Out"]'); await clickSel('button[title="Zoom Out"]'); await sleep(1200);
  const w2 = await evalExpr(`document.querySelector('canvas').width`);
  record('PDF zoom', 'zoom in enlarges and zoom out shrinks the rendered page', w1 > w0 && w2 < w1, `${w0} -> ${w1} -> ${w2}`);

  const progressAt = async (page, expectPct) => {
    await setReaderPage(page);
    await sleep(2200); // > 1.2 s debounce
    const ui = await evalExpr(`(() => { const el = Array.from(document.querySelectorAll('[title^="Reading Progress"]'))[0]; return el ? Number((el.getAttribute('title').match(/(\\d+)%/) || [])[1]) : null; })()`);
    const db = await api(`/api/reader/${bookId}`, { token: tokenA });
    const rp = db.json.data?.readingProgress || {};
    record('Reading Progress', `page ${page}/400 -> ${expectPct}% (UI and DB)`, ui === expectPct && rp.currentPage === page && Math.round(rp.progressPercentage) === expectPct, `ui=${ui}% db=page ${rp.currentPage}, ${rp.progressPercentage}%`);
  };
  await progressAt(18, 4);
  await progressAt(317, 79);
  await progressAt(400, 100);
  await progressAt(1, 0);
  await progressAt(317, 79);
  await send('Page.reload'); await waitFor(`!!document.querySelector('canvas') && document.querySelector('canvas').width > 0`, 30000); await sleep(1000);
  record('Reading Progress', 'after refresh the reader restores page 317', (await readerPage()) === 317, `page ${await readerPage()}`);

  // 6. Bookmark on page 317, survives refresh, listed, navigates back
  await clickSel('button[title="Bookmark this page"]'); await sleep(1200);
  const bm = await api(`/api/books/${bookId}/bookmarks`, { token: tokenA });
  const bm317 = (bm.json.data?.bookmarks || []).find((b) => b.pageNumber === 317);
  record('Bookmarks', 'bookmark on page 317 persisted for this user/book', !!bm317 && bm317.userId === userAId && bm317.bookId === bookId);
  await send('Page.reload'); await waitFor(`!!document.querySelector('button[title="Remove bookmark on this page"]')`, 20000);
  record('Bookmarks', 'after refresh page 317 shows as bookmarked', !!(await evalExpr(`!!document.querySelector('button[title="Remove bookmark on this page"]')`)));
  await setReaderPage(5); await sleep(2200);
  await go(`/read/${bookId}?page=317`);
  await waitFor(`!!document.querySelector('canvas') && document.querySelector('canvas').width > 0`, 30000); await sleep(1500);
  record('Bookmarks', 'opening the bookmark link (?page=317) shows page 317', (await readerPage()) === 317, `page ${await readerPage()}`);
  await go('/bookmarks');
  await sleep(1500);
  const bmPage = await body();
  record('Bookmarks', 'Bookmarks page lists the bookmark with the real book title', bmPage.includes(bookTitle) && !/Book Title/.test(bmPage) && /Page 317/.test(bmPage));

  // 7. Notes: add through the UI, refresh, edit, empty rejected
  await go(`/read/${bookId}`);
  await waitFor(`!!document.querySelector('canvas') && document.querySelector('canvas').width > 0`, 30000);
  await clickSel('button[title="Notes for this book"]'); await sleep(500);
  const hasNoteForm = await evalExpr(`!!document.querySelector('textarea')`);
  record('Notes', 'Notes tab offers an "add note" form', hasNoteForm);
  if (hasNoteForm) {
    const saveBtn = `Array.from(document.querySelectorAll('button')).find(b => /Save note/i.test(b.innerText))`;
    await typeInto('textarea', '   ');
    record('Notes', 'empty note cannot be saved', !!(await evalExpr(`(${saveBtn})?.disabled === true`)));
    const noteText = `E2E note ${RUN}: Arvid Lund keeps the light.`;
    await typeInto('textarea', noteText);
    await evalExpr(`(() => { const b = ${saveBtn}; b.click(); b.click(); return true; })()`); // double click: must create ONE note
    await sleep(1500);
    const notes = await api(`/api/books/${bookId}/notes`, { token: tokenA });
    const mine = (notes.json.data?.notes || []).filter((n) => n.content === noteText);
    record('Notes', 'note persisted once (double-click guarded) for this user/book/page', mine.length === 1 && mine[0].userId === userAId && mine[0].pageNumber === (await readerPage()), `${mine.length} rows`);
    record('Notes', 'success message shown', /Note saved/i.test(await body()));
    await send('Page.reload'); await waitFor(`!!document.querySelector('canvas')`, 30000);
    await clickSel('button[title="Notes for this book"]'); await sleep(800);
    record('Notes', 'note shown after refresh', (await body()).includes(noteText));
    if (mine[0]) {
      const edited = `${noteText} (edited)`;
      const ok = await clickSel('button[title="Edit note"]');
      await sleep(300);
      await evalExpr(`(() => { const t = document.querySelectorAll('textarea'); const el = t[t.length - 1]; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, ${JSON.stringify(edited)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      await clickText('/^Save changes$/'); await sleep(1200);
      const after = await api(`/api/books/${bookId}/notes`, { token: tokenA });
      record('Notes', 'note edited and persisted', ok && (after.json.data?.notes || []).some((n) => n.id === mine[0].id && n.content === edited));
      const notePage = mine[0].pageNumber;
      await setReaderPage(notePage === 2 ? 3 : 2); await sleep(600);
      await clickSel(`button[title="Go to page ${notePage}"]`); await sleep(900);
      record('Notes', `"Jump" moves the PDF to the note's page (${notePage})`, (await readerPage()) === notePage, `page ${await readerPage()}`);
      const lists = await api('/api/notes', { token: tokenA });
      await go('/notes'); await sleep(1500);
      const notesPage = await body();
      record('Notes', 'Notes page shows the real book title (not a placeholder)', notesPage.includes(bookTitle) && !/Book Title/.test(notesPage), lists.status === 200 ? '' : `api ${lists.status}`);
      await go(`/read/${bookId}`); await waitFor(`!!document.querySelector('canvas') && document.querySelector('canvas').width > 0`, 30000);
    }
  }

  // 8. Summary / Q&A / Audio without a Gemini key: explicit configuration error, no fake content
  await clickSel('button[title="AI Summary of this book"]'); await sleep(300);
  await clickText('/Generate Book Summary/'); await sleep(2500);
  const sumText = await body();
  const aiConfigured = !/AI is not configured/i.test(sumText) && /Book Summary/.test(sumText) && !/unavailable/i.test(sumText);
  record('Full-book Summary', aiConfigured ? 'AI summary generated' : 'without GEMINI_API_KEY: clear "AI is not configured" error naming GEMINI_API_KEY', aiConfigured || (/AI is not configured/i.test(sumText) && /GEMINI_API_KEY/.test(sumText)));
  const listenDisabled = await evalExpr(`(() => { const b = Array.from(document.querySelectorAll('button')).find(x => /Listen/.test(x.innerText)); return b ? b.disabled : null; })()`);
  record('Audio', aiConfigured ? 'Listen enabled for the generated summary' : 'Listen disabled while there is no generated summary', aiConfigured ? listenDisabled === false : listenDisabled === true);
  await clickSel('button[title="Ask about this book"]'); await sleep(300);
  await typeInto('input[type=text]', 'Who is the lighthouse keeper of Port Selene?');
  await evalExpr(`(() => { const f = document.querySelector('input[type=text]').closest('form'); if (f) { f.requestSubmit(); return true; } return false; })()`);
  await sleep(3000);
  const qaText = await body();
  record('Q&A', aiConfigured ? 'answer mentions Arvid Lund' : 'without GEMINI_API_KEY: error shown, no passage posing as an answer', aiConfigured ? /Arvid Lund/.test(qaText) : /GEMINI_API_KEY/.test(qaText) && !/most relevant passage/i.test(qaText));
  const chats = await api(`/api/ai/chat/${bookId}`, { token: tokenA });
  record('Q&A', aiConfigured ? 'Q&A history saved' : 'no Q&A history row saved without an AI answer', aiConfigured ? (chats.json.data?.chats || []).length > 0 : (chats.json.data?.chats || []).length === 0);

  // 9. OCR on a small scanned PDF (3 pages, page 3 blank)
  const fd = new FormData();
  fd.append('title', `Scanned Velmont ${RUN}`); fd.append('author', 'Scanner'); fd.append('visibility', 'PRIVATE');
  fd.append('file', new Blob([readFileSync(scannedPath)], { type: 'application/pdf' }), 'scanned-3.pdf');
  const up2 = await api('/api/books/upload', { method: 'POST', token: tokenA, body: fd });
  const scanned = up2.json.data?.book;
  record('OCR', 'scanned PDF detected (isScanned, no fake text)', up2.status === 201 && scanned?.isScanned === true, `status ${up2.status}`);
  const preOcr = await api(`/api/ai/summarize/book/${scanned?.id}`, { method: 'POST', token: tokenA });
  // Without AI: explicit 503/422. With AI: the only possible input is the PDF itself, so the
  // result is either a summary read from the PDF (input 'pdf') or an explicit typed error.
  record('OCR', aiConfigured ? 'summary before OCR: read from the PDF itself, or an explicit error (never metadata)' : 'summary before OCR without AI -> explicit error',
    aiConfigured
      ? (preOcr.status === 200 && preOcr.json.data?.input === 'pdf') || (preOcr.status >= 400 && typeof preOcr.json.error === 'string' && !preOcr.json.data)
      : [422, 503].includes(preOcr.status) && typeof preOcr.json.error === 'string',
    `${preOcr.status} ${preOcr.json.error || preOcr.json.data?.input}`);
  const start = await api(`/api/books/${scanned?.id}/ocr`, { method: 'POST', token: tokenA });
  let ocr = start.json.data?.ocr;
  for (let i = 0; i < 120 && ocr && !['completed', 'failed'].includes(ocr.state); i++) { await sleep(1000); ocr = (await api(`/api/books/${scanned.id}/ocr`, { token: tokenA })).json.data?.job; }
  const sContent = await api(`/api/books/${scanned?.id}/content`, { token: tokenA });
  const sBlocks = (sContent.json.data?.chapters || []).flatMap((c) => c.contentBlocks || []);
  const sPage = (p) => sBlocks.filter((b) => b.pageNumber === p).map((b) => b.text).join(' ');
  record('OCR', 'OCR job completes', ocr?.state === 'completed', `state ${ocr?.state}, pagesDone ${ocr?.pagesDone}/${ocr?.totalPages}, withText ${ocr?.pagesWithText}${ocr?.error ? ', ' + ocr.error : ''}`);
  record('OCR', 'page 1 text recognized with page reference', /orchard/i.test(sPage(1)) && /silver pears/i.test(sPage(1)), JSON.stringify(sPage(1)).slice(0, 80));
  record('OCR', 'page 2 text recognized with page reference', /river Ostra/i.test(sPage(2)) && /winter/i.test(sPage(2)), JSON.stringify(sPage(2)).slice(0, 80));
  record('OCR', 'blank page 3 stores no fabricated text', sPage(3).trim().length === 0, JSON.stringify(sPage(3)).slice(0, 60));
  const chaptersBefore = (sContent.json.data?.chapters || []).length;
  const rerun = await api(`/api/books/${scanned?.id}/ocr`, { method: 'POST', token: tokenA });
  const statusAfterRerun = (await api(`/api/books/${scanned?.id}/processing-status`, { token: tokenA })).json.data?.processingStatus;
  for (let i = 0; i < 60; i++) { const j = (await api(`/api/books/${scanned.id}/ocr`, { token: tokenA })).json.data?.job; if (!j || j.state !== 'running') break; await sleep(1000); }
  const sContent2 = await api(`/api/books/${scanned?.id}/content`, { token: tokenA });
  const sBlocks2 = (sContent2.json.data?.chapters || []).flatMap((c) => c.contentBlocks || []);
  const chaptersAfter = (sContent2.json.data?.chapters || []).length;
  record('OCR', 'running OCR again on a finished book does nothing: 200, not PROCESSING, no new chapter or block',
    rerun.status === 200 && rerun.json.data?.ocr?.state === 'completed' && statusAfterRerun === 'READY' && chaptersAfter === chaptersBefore && sBlocks2.length === sBlocks.length,
    `rerun ${rerun.status} ${rerun.json.data?.ocr?.state}, status ${statusAfterRerun}, chapters ${chaptersBefore} -> ${chaptersAfter}, blocks ${sBlocks.length} -> ${sBlocks2.length}`);

  // 10. Switching books: no content from the previous book
  await go(`/read/${scanned?.id}`);
  await waitFor(`!!document.querySelector('canvas') && document.querySelector('canvas').width > 0`, 30000); await sleep(1000);
  const switched = await body();
  if ((await readerTotal()) !== 3) console.log('  SWITCH BODY:', JSON.stringify(switched.slice(0, 600)));
  record('PDF reader', 'switching books shows the other book (3 pages, own page 1), nothing from the previous book', (await readerTotal()) === 3 && (await readerPage()) === 1 && !switched.includes(bookTitle) && !switched.includes('E2E note'), `total ${await readerTotal()} page ${await readerPage()}`);

  // 11. Another user cannot reach A's private book
  const emailB = `e2e-b-${RUN}@test.local`;
  const regB = await api('/api/auth/register', { method: 'POST', body: { name: 'E2E Reader B', email: emailB, password: PW } });
  const tokenB = regB.json.data?.token;
  const bChecks = await Promise.all([
    api(`/api/books/${bookId}`, { token: tokenB }), api(`/api/reader/${bookId}`, { token: tokenB }),
    api(`/api/books/${bookId}/file`, { token: tokenB, raw: true }), api(`/api/books/${bookId}/content`, { token: tokenB }),
    api(`/api/books/${bookId}/notes`, { token: tokenB }), api(`/api/ai/summarize/book/${bookId}`, { method: 'POST', token: tokenB }),
    api(`/api/books/${bookId}/file`, { raw: true }),
  ]);
  const codes = bChecks.map((r) => r.status);
  record('Access control', "user B gets 403 on A's private book (detail, reader, file, content, notes, AI); guest 403 on file", codes.slice(0, 6).every((c) => c === 403) && codes[6] === 403, codes.join(','));
  await login(emailB, PW);
  await go(`/read/${bookId}`); await sleep(3000);
  const bView = await body();
  record('Access control', "user B's browser shows an error, not A's PDF", !(await evalExpr(`(() => { const c = document.querySelector('canvas'); return !!c && c.width > 0; })()`)) && /Unable to Open Reader|permission|denied/i.test(bView));
  record('Access control', "user B's bookmark/note lists do not include A's data", !(await api('/api/notes', { token: tokenB })).json.data?.notes?.length && !(await api('/api/bookmarks', { token: tokenB })).json.data?.bookmarks?.length);

  // 12. Admin: role-gated
  const adminStatsUser = await api('/api/admin/statistics', { token: tokenA });
  record('Admin', 'ordinary user gets 403 on admin API', adminStatsUser.status === 403);
  const adminRes = await api('/api/auth/login', { method: 'POST', body: { email: process.env.ELUNE_ADMIN_EMAIL || '', password: process.env.ELUNE_ADMIN_PASSWORD || '' } });
  if (adminRes.status === 200 && adminRes.json.data?.user?.role === 'ADMIN') {
    const tAdm = adminRes.json.data.token;
    const [st, us, bk] = await Promise.all([api('/api/admin/statistics', { token: tAdm }), api('/api/admin/users', { token: tAdm }), api('/api/admin/books', { token: tAdm })]);
    record('Admin', 'admin can read statistics, users and all books', st.status === 200 && us.status === 200 && bk.status === 200 && (us.json.data?.users || []).some((u) => u.email === emailA));
    record('Admin', "admin can open a user's private book (existing policy)", (await api(`/api/books/${bookId}`, { token: tAdm })).status === 200);
    await login(process.env.ELUNE_ADMIN_EMAIL, process.env.ELUNE_ADMIN_PASSWORD);
    await go('/admin/users'); await sleep(2000);
    record('Admin', 'admin users page lists the test user', (await body()).includes(emailA));
  } else {
    record('Admin', 'admin login (set ELUNE_ADMIN_EMAIL / ELUNE_ADMIN_PASSWORD)', false, 'no admin credentials supplied');
  }

  // 13. Logout and protected routes
  await login(emailA, PW);
  await go('/home'); await sleep(800);
  // "Sign Out" lives in a (hidden) account menu: find it by textContent.
  // "Sign Out" is rendered only inside the opened account menu (the button showing the user's name).
  await evalExpr(`(() => { const b = Array.from(document.querySelectorAll('nav button')).find(x => /E2E Reader A/.test(x.textContent || '')); if (b) b.click(); return !!b; })()`);
  await sleep(400);
  const loggedOut = await evalExpr(`(() => { const b = Array.from(document.querySelectorAll('button')).find(x => /Sign ?Out|Log ?out/i.test(x.textContent || '')); if (!b) return false; b.click(); return true; })()`);
  await sleep(800);
  await go('/library'); await sleep(1200);
  record('Authentication', 'after logout, /library redirects to /login', loggedOut && (await evalExpr('location.pathname')) === '/login', `path ${await evalExpr('location.pathname')}`);
  record('Authentication', 'logout clears token', !(await tokenInPage()));
  const bad = await api('/api/library', { token: 'not-a-jwt' });
  record('Authentication', 'invalid token -> 401', bad.status === 401);
  const relog = await login(emailA, PW);
  record('Authentication', 'login through UI', relog);

  writeFileSync(STATE_FILE, JSON.stringify({ emailA, emailB, pw: PW, bookId, scannedId: scanned?.id, bookTitle, userAId }));
  if (consoleErrors.length) console.log(`page exceptions: ${[...new Set(consoleErrors)].slice(0, 5).join(' | ')}`);
}

async function verifyPersisted() {
  const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  const l = await api('/api/auth/login', { method: 'POST', body: { email: s.emailA, password: s.pw } });
  const t = l.json.data?.token;
  record('Database persistence', 'after backend restart: login works', l.status === 200 && !!t);
  const [rd, bm, nt, ups] = await Promise.all([api(`/api/reader/${s.bookId}`, { token: t }), api(`/api/books/${s.bookId}/bookmarks`, { token: t }), api(`/api/books/${s.bookId}/notes`, { token: t }), api('/api/books/my-uploads', { token: t })]);
  record('Database persistence', 'after restart: progress still page 317 / 79%', rd.json.data?.readingProgress?.currentPage === 317 && Math.round(rd.json.data.readingProgress.progressPercentage) === 79, JSON.stringify(rd.json.data?.readingProgress || {}).slice(0, 120));
  record('Database persistence', 'after restart: bookmark and note present', (bm.json.data?.bookmarks || []).some((b) => b.pageNumber === 317) && (nt.json.data?.notes || []).length === 1);
  record('Database persistence', 'after restart: both uploads present', [s.bookId, s.scannedId].every((id) => (ups.json.data?.books || []).some((b) => b.id === id)));
  const file = await api(`/api/books/${s.bookId}/file`, { token: t, raw: true });
  record('File storage', 'after restart: owner still streams the stored PDF (200 application/pdf)', file.status === 200 && /pdf/.test(file.headers.get('content-type') || ''));
  await login(s.emailA, s.pw);
  await go(`/read/${s.bookId}`);
  const ok = await waitFor(`!!document.querySelector('canvas') && document.querySelector('canvas').width > 0`, 30000); await sleep(1000);
  record('Database persistence', 'after restart: reader reopens at page 317 in the browser', ok && (await readerPage()) === 317, `page ${await readerPage()}`);
}

async function main() {
  await connect();
  if (PHASE === 'verify') await verifyPersisted(); else await fullRun();
  const failed = results.filter((r) => !r.ok);
  console.log(`\nE2E (${PHASE}): ${results.length - failed.length} passed, ${failed.length} failed, ${results.length} total`);
  return failed.length;
}
main().then((f) => { cleanup(); setTimeout(() => process.exit(f ? 1 : 0), 700); }).catch((e) => { console.error('ERROR', e.stack || e.message); cleanup(); setTimeout(() => process.exit(2), 700); });
