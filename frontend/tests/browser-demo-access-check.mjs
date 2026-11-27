/**
 * Real-browser regression check for the production "Access denied — You no
 * longer have access to this book" bug (browser-only demo mode).
 *
 * Scenario reproduced exactly as on https://elune-gis.vercel.app:
 *  - the page is served over HTTPS and was built without VITE_API_URL (demo mode,
 *    API_BASE_URL = http://localhost:5000);
 *  - the signed-in demo user owns a private demo book "uploaded-1795064715788";
 *  - its PDF is cached in this browser's IndexedDB;
 *  - some unrelated server may be listening on http://localhost:5000 and answers
 *    404 for that id (on the reporting machine: another project's dev backend).
 *
 * Everything is seeded in a throw-away Chrome profile. No data is sent anywhere
 * except the reader's own requests, which are recorded and reported.
 *
 * Usage (from frontend/):
 *   ELUNE_URL=https://127.0.0.1:8443 node tests/browser-demo-access-check.mjs
 *   ELUNE_URL=https://elune-gis.vercel.app node tests/browser-demo-access-check.mjs   (current live build)
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const FRONTEND = (process.env.ELUNE_URL || 'https://127.0.0.1:8443').replace(/\/$/, '');
const BOOK_ID = 'uploaded-1795064715788';
const USER = { id: 'usr_regression_owner', name: 'Regression Owner', email: 'owner@regression.local', role: 'USER' };

const CHROME_PATHS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];
const chromePath = CHROME_PATHS.find((p) => existsSync(p));
if (!chromePath) { console.error('NO_BROWSER'); process.exit(3); }

const results = [];
const record = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
const getJson = (port, path) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path }, (res) => {
    let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
  }).on('error', reject);
});

/** A small valid 2-page PDF with correct xref offsets. */
function buildPdf() {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 7 0 R >> >> >>',
    null, // 4: page 1 stream
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >>',
    null, // 6: page 2 stream
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const stream = (t) => { const s = `BT /F1 18 Tf 30 100 Td (${t}) Tj ET`; return `<< /Length ${s.length} >>\nstream\n${s}\nendstream`; };
  objs[3] = stream('Regression page one');
  objs[5] = stream('Regression page two');
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach((off) => { out += `${String(off).padStart(10, '0')} 00000 n \n`; });
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}

const userDir = mkdtempSync(join(tmpdir(), 'elune-cdp-access-'));
const port = 9222 + Math.floor(Math.random() * 500);
const chrome = spawn(chromePath, [
  '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${userDir}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1280,900',
  // Only for the local self-signed HTTPS test server; harmless for the real site.
  '--ignore-certificate-errors',
  // A real visitor may have clicked "Allow" on Chrome's local-network prompt; the
  // bug only shows then. Disable the check so a stray localhost server can answer.
  '--disable-features=LocalNetworkAccessChecks',
], { stdio: 'ignore' });

let ws;
const cleanup = () => { try { ws?.close(); } catch {} try { chrome.kill(); } catch {} try { rmSync(userDir, { recursive: true, force: true }); } catch {} };

async function main() {
  let target = null;
  for (let i = 0; i < 40 && !target; i++) {
    try { target = (await getJson(port, '/json')).find((t) => t.type === 'page' && t.webSocketDebuggerUrl); } catch {}
    if (!target) await new Promise((r) => setTimeout(r, 250));
  }
  if (!target) throw new Error('CDP target not found');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });

  let msgId = 0;
  const pending = new Map();
  const localhostRequests = [];
  const localhostIds = new Set();
  const localhostOutcomes = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Network.requestWillBeSent' && /localhost:5000|127\.0\.0\.1:5000/.test(m.params.request.url)) {
      localhostIds.add(m.params.requestId);
      localhostRequests.push(`${m.params.request.method} ${m.params.request.url.replace(/^https?:\/\/[^/]+/, '')}`);
    }
    if (m.method === 'Network.responseReceived' && localhostIds.has(m.params.requestId)) {
      localhostOutcomes.push(`HTTP ${m.params.response.status}`);
    }
    if (m.method === 'Network.loadingFailed' && localhostIds.has(m.params.requestId)) {
      localhostOutcomes.push(`failed: ${m.params.errorText}${m.params.blockedReason ? ' / ' + m.params.blockedReason : ''}${m.params.corsErrorStatus ? ' / ' + m.params.corsErrorStatus.corsError : ''}`);
    }
  };
  const send = (method, params = {}) => new Promise((resolve) => { const id = ++msgId; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
  const evalExpr = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
    return r.result?.result?.value;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (expr, timeoutMs = 15000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) { try { if (await evalExpr(expr)) return true; } catch {} await sleep(250); }
    return false;
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');

  // 1. Open the origin and seed the demo store exactly like a demo upload does.
  await send('Page.navigate', { url: `${FRONTEND}/` });
  record('app boots over HTTPS', await waitFor('document.body.innerText.length > 0'), FRONTEND);
  const book = {
    id: BOOK_ID, title: 'Regression Book', author: 'Tester', description: 'seeded', categoryId: 'cat-philosophy',
    totalPages: 2, language: 'English', fileType: 'CANONICAL', visibility: 'PRIVATE', status: 'APPROVED', isScanned: true,
    uploadedBy: USER.id, uploader: { id: USER.id, name: USER.name, email: USER.email },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), chapters: [],
  };
  const seeded = await evalExpr(`(async () => {
    localStorage.setItem('elune_user', ${JSON.stringify(JSON.stringify(USER))});
    localStorage.setItem('elune_token', 'jwt_token_${USER.id}');
    localStorage.setItem('elune_user_uploads', ${JSON.stringify(JSON.stringify([book]))});
    localStorage.setItem('elune_my_library', ${JSON.stringify(JSON.stringify([book]))});
    const bytes = new TextEncoder().encode(${JSON.stringify(buildPdf())});
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('elune_library_db', 2);
      r.onupgradeneeded = () => { const d = r.result;
        if (!d.objectStoreNames.contains('books')) d.createObjectStore('books', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('pdf_files')) d.createObjectStore('pdf_files', { keyPath: 'cacheKey' }); };
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    await new Promise((res, rej) => { const tx = db.transaction(['pdf_files'], 'readwrite');
      tx.objectStore('pdf_files').put({ cacheKey: '${USER.id}::${BOOK_ID}', userId: '${USER.id}', bookId: '${BOOK_ID}', data: new Blob([bytes], { type: 'application/pdf' }), timestamp: Date.now() });
      tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
    db.close();
    return true;
  })()`);
  record('demo user, private demo book and cached PDF seeded', seeded === true);

  // 2. Open the reader for the owner's own book.
  await send('Page.navigate', { url: `${FRONTEND}/read/${BOOK_ID}` });
  const settled = await waitFor(`document.body.innerText.includes('Access denied') || document.body.innerText.includes('Page') && !!document.querySelector('canvas')`, 20000);
  await sleep(1500); // let the canvas render finish
  const body = await evalExpr('document.body.innerText');
  const denied = body.includes('Access denied') || body.includes('no longer have access');
  record('reader settled', settled);
  record('owner is NOT shown "Access denied"', !denied, denied ? 'got: Access denied / no longer have access' : '');
  const canvasOk = await evalExpr(`(() => { const c = document.querySelector('canvas'); return !!c && c.width > 0 && c.height > 0; })()`);
  record('PDF page rendered on canvas', !!canvasOk);
  const pageCount = await evalExpr(`(document.body.innerText.match(/\\/\\s*(\\d+)/) || [])[1] || null`);
  record('real page count shown (2)', pageCount === '2', `shown: ${pageCount}`);

  // 3. The cached PDF must still exist (the bug deleted it).
  const stillCached = await evalExpr(`(async () => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('elune_library_db'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const v = await new Promise((res) => { const tx = db.transaction(['pdf_files'], 'readonly'); const q = tx.objectStore('pdf_files').get('${USER.id}::${BOOK_ID}'); q.onsuccess = () => res(!!q.result); q.onerror = () => res(false); });
    db.close(); return v;
  })()`);
  record('cached PDF is kept (not purged)', stillCached === true);

  // 4. The page must not have asked http://localhost:5000 about the demo book.
  const probe = localhostRequests.filter((r) => r.includes(BOOK_ID));
  record('no request to localhost:5000 about the demo book', probe.length === 0, probe.length ? probe.join(', ') : '');

  // 5. Another demo user in the same browser does not get the owner's cached PDF.
  await evalExpr(`localStorage.setItem('elune_user', ${JSON.stringify(JSON.stringify({ id: 'usr_regression_other', name: 'Other', email: 'other@regression.local', role: 'USER' }))}); localStorage.setItem('elune_token', 'jwt_token_usr_regression_other'); true`);
  await send('Page.navigate', { url: `${FRONTEND}/read/${BOOK_ID}` });
  await sleep(4000);
  const otherCanvas = await evalExpr(`(() => { const c = document.querySelector('canvas'); return !!c && c.width > 0; })()`);
  record("another user never sees the owner's cached PDF", !otherCanvas);

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nlocalhost:5000 requests seen: ${localhostRequests.length ? localhostRequests.join(' | ') : 'none'}`);
  console.log(`localhost:5000 outcomes: ${localhostOutcomes.length ? localhostOutcomes.join(' | ') : 'none'}`);
  console.log(`Demo access check: ${results.length - failed} passed, ${failed} failed, ${results.length} total`);
  return failed;
}

main().then((f) => { cleanup(); process.exit(f ? 1 : 0); }).catch((e) => { console.error('ERROR', e.message); cleanup(); process.exit(2); });
