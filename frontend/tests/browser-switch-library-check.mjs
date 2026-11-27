/**
 * Focused browser checks for My Library, book covers and switching between books,
 * against the REAL local stack. Run after browser-e2e-local.mjs (it reuses the
 * test accounts and books recorded in $TMP/elune-e2e-state.json):
 *   Book A = 400-page text PDF with a note + bookmark on page 317, progress 317
 *   Book B = 3-page scanned PDF after OCR
 *
 * Navigation between books is client-side (history + popstate), like clicking in
 * the app, so React state survives between books exactly as for a real user.
 * Network faults are injected with the CDP Fetch domain (failed library request,
 * failing cover images, a slow reader response for book A).
 *
 * Usage (from frontend/): node tests/browser-switch-library-check.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const FRONTEND = process.env.ELUNE_URL || 'http://127.0.0.1:5173';
const API = process.env.ELUNE_API || 'http://localhost:5050';
const S = JSON.parse(readFileSync(join(tmpdir(), 'elune-e2e-state.json'), 'utf8'));

const chromePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => existsSync(p));
if (!chromePath) { console.error('NO_BROWSER'); process.exit(3); }

const results = [];
const record = (area, name, ok, detail = '') => { results.push({ ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${area}] ${name}${detail ? ' — ' + detail : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (path, { method = 'GET', token, body } = {}) => {
  const res = await fetch(`${API}${path}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => ({})) };
};
const getJson = (port, path) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }); }).on('error', reject);
});

const work = mkdtempSync(join(tmpdir(), 'elune-switch-'));
const port = 9800 + Math.floor(Math.random() * 150);
const chrome = spawn(chromePath, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${join(work, 'p')}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1400,1000'], { stdio: 'ignore' });
let ws;
const cleanup = () => { try { ws?.close(); } catch {} try { chrome.kill(); } catch {} setTimeout(() => { try { rmSync(work, { recursive: true, force: true }); } catch {} }, 500); };

let msgId = 0;
const pending = new Map();
const exceptions = [];
/** Fetch interception rules: { match(url) -> bool, action: 'fail' | { delayMs } } */
let rules = [];
const send = (method, params = {}) => new Promise((resolve) => { const id = ++msgId; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
const evalExpr = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
  return r.result?.result?.value;
};
const waitFor = async (expr, timeoutMs = 15000) => { const end = Date.now() + timeoutMs; while (Date.now() < end) { try { if (await evalExpr(expr)) return true; } catch {} await sleep(200); } return false; };
const body = () => evalExpr('document.body.innerText');
const go = async (path) => { await send('Page.navigate', { url: `${FRONTEND}${path}` }); await sleep(500); };
/** Client-side navigation: React state is kept, as when the user clicks a link. */
const spa = async (path) => { await evalExpr(`(() => { history.pushState({}, '', ${JSON.stringify(path)}); dispatchEvent(new PopStateEvent('popstate')); return true; })()`); await sleep(300); };
const canvasReady = `(() => { const c = document.querySelector('canvas'); return !!c && c.width > 0; })()`;
const readerPage = () => evalExpr(`(() => { const i = document.querySelector('input[type=number]'); return i ? Number(i.value) : null; })()`);
const readerTotal = () => evalExpr(`(() => { const t = Array.from(document.querySelectorAll('span')).map(s => s.innerText).find(t => /^\\/\\s*\\d+$/.test(t)); return t ? Number(t.replace(/\\D/g, '')) : null; })()`);
const readerTitle = () => evalExpr(`(document.querySelector('header h2') || {}).innerText || null`);
const typeInto = (selector, value) => evalExpr(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
async function login(email, password) {
  await go('/login'); await waitFor(`!!document.querySelector('input[type=email]')`);
  await typeInto('input[type=email]', email); await typeInto('input[type=password]', password);
  await evalExpr(`document.querySelector('button[type=submit]').click(), true`);
  return waitFor(`!!localStorage.getItem('elune_token') && !location.pathname.startsWith('/login')`, 10000);
}
async function signOutViaMenu(name) {
  await evalExpr(`(() => { const b = Array.from(document.querySelectorAll('nav button')).find(x => (x.textContent || '').includes(${JSON.stringify(name)})); if (b) b.click(); return !!b; })()`);
  await sleep(300);
  return evalExpr(`(() => { const b = Array.from(document.querySelectorAll('button')).find(x => /Sign ?Out/i.test(x.textContent || '')); if (!b) return false; b.click(); return true; })()`);
}
const notesTabText = async () => { await evalExpr(`document.querySelector('button[title="Notes for this book"]').click(), true`); await sleep(400); return body(); };

async function main() {
  let target = null;
  for (let i = 0; i < 40 && !target; i++) { try { target = (await getJson(port, '/json')).find((t) => t.type === 'page' && t.webSocketDebuggerUrl); } catch {} if (!target) await sleep(250); }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws')); });
  ws.onmessage = async (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails?.exception?.description?.split('\n')[0]);
    if (m.method === 'Fetch.requestPaused') {
      const { requestId, request } = m.params;
      const rule = rules.find((r) => r.match(request.url, request.method));
      if (rule?.action === 'fail') { send('Fetch.failRequest', { requestId, errorReason: 'Failed' }); return; }
      if (rule?.action?.delayMs) await sleep(rule.action.delayMs);
      send('Fetch.continueRequest', { requestId });
    }
  };
  await send('Page.enable'); await send('Runtime.enable');
  await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });

  const A = S.bookId, B = S.scannedId;
  const tokA = (await api('/api/auth/login', { method: 'POST', body: { email: S.emailA, password: S.pw } })).json.data?.token;
  const aBook = (await api(`/api/books/${A}`, { token: tokA })).json.data;
  const bBook = (await api(`/api/books/${B}`, { token: tokA })).json.data;
  const aNote = (await api(`/api/books/${A}/notes`, { token: tokA })).json.data?.notes?.[0]?.content || '';
  const bProgressBefore = (await api(`/api/reader/${B}`, { token: tokA })).json.data?.readingProgress?.currentPage || 1;

  // ---------- My Library ----------
  record('My Library', 'login through UI', await login(S.emailA, S.pw));
  // Timeline of the very first library render (diagnoses the earlier flaky failure).
  await send('Page.navigate', { url: `${FRONTEND}/library` });
  const t0 = Date.now(); const timeline = [];
  for (let i = 0; i < 40; i++) {
    const st = await evalExpr(`(() => { const t = document.body ? document.body.innerText : ''; return /Accessing your personal archives/.test(t) ? 'loading' : t.includes(${JSON.stringify(aBook.title)}) ? 'listed' : 'other'; })()`).catch(() => 'nav');
    if (timeline[timeline.length - 1]?.st !== st) timeline.push({ st, ms: Date.now() - t0 });
    if (st === 'listed') break;
    await sleep(25);
  }
  console.log(`  first library render: ${timeline.map((x) => `${x.st}@${x.ms}ms`).join(' -> ')}`);
  const listed = await waitFor(`document.body.innerText.includes(${JSON.stringify(aBook.title)}) && document.body.innerText.includes(${JSON.stringify(bBook.title)})`);
  record('My Library', 'both uploaded books listed from the backend (titles match DB)', listed);
  const ups = (await api('/api/books/my-uploads', { token: tokA })).json.data?.books || [];
  const shown = await evalExpr(`document.body.innerText`);
  record('My Library', 'every DB upload of this user appears, nothing else', ups.every((b) => shown.includes(b.title)) && !/Meditations|Deep Work/.test(shown), `${ups.length} uploads`);
  await send('Page.reload');
  record('My Library', 'books still listed after refresh', await waitFor(`document.body.innerText.includes(${JSON.stringify(aBook.title)})`));

  rules = [{ match: (u, m) => /\/api\/library(\?|$)/.test(u) && m === 'GET', action: 'fail' }];
  await send('Page.reload');
  await waitFor(`!!document.querySelector('[role=alert]')`, 8000);
  const errText = await body();
  record('My Library', 'failed library request -> error with "Try again", not "no books"', /Try again/.test(errText) && !/haven't uploaded any books/i.test(errText));
  record('My Library', 'uploads still shown when only the library request failed', errText.includes(aBook.title));
  rules = [];
  await evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /Try again/.test(b.innerText)).click(), true`);
  record('My Library', '"Try again" recovers once the server answers', await waitFor(`!document.querySelector('[role=alert]') && document.body.innerText.includes(${JSON.stringify(aBook.title)})`));

  // ---------- Covers ----------
  const coverLoaded = `Array.from(document.images).some(i => /uploads/.test(i.src) && i.complete && i.naturalWidth === 400)`;
  record('Cover', 'A cover loads in My Library (signed private URL)', await waitFor(coverLoaded, 8000));
  const signed = await evalExpr(`(Array.from(document.images).find(i => /uploads/.test(i.src)) || {}).src || ''`);
  record('Cover', 'private cover URL is signed (exp + sig)', /[?&]exp=\d+&sig=/.test(signed));
  const unsigned = await fetch(signed.split('?')[0]);
  const tampered = await fetch(signed.replace(/sig=[^&]+/, 'sig=forged'));
  record('Cover', 'unsigned and forged cover URLs are refused (404)', unsigned.status === 404 && tampered.status === 404, `${unsigned.status}/${tampered.status}`);
  rules = [{ match: (u) => /\/uploads\/.+\.(png|jpe?g|webp)/.test(u), action: 'fail' }];
  await send('Page.reload');
  await waitFor(`document.body.innerText.includes(${JSON.stringify(aBook.title)})`);
  // Wait for the condition (a fixed sleep raced the image error event).
  const tf = Date.now();
  await waitFor(`Array.from(document.images).filter(i => /uploads/.test(i.src)).length === 0`, 8000);
  console.log(`  cover fallback shown after ${Date.now() - tf} ms`);
  const broken = await evalExpr(`Array.from(document.images).filter(i => /uploads/.test(i.src)).length`);
  if (broken) console.log('  remaining <img>:', JSON.stringify(await evalExpr(`Array.from(document.images).filter(i => /uploads/.test(i.src)).map(i => ({ loading: i.loading, complete: i.complete, w: i.naturalWidth, top: Math.round(i.getBoundingClientRect().top), vh: innerHeight }))`)));
  record('Cover', 'cover that fails to load is replaced by the title placeholder (no broken image)', broken === 0, `${broken} broken <img>`);
  rules = [];
  await send('Page.reload'); await waitFor(coverLoaded, 8000);
  record('Cover', 'cover loads again after refresh (fresh signed URL)', await evalExpr(coverLoaded));
  await spa(`/book/${A}`);
  record('Cover', 'cover loads on the book detail page', await waitFor(`Array.from(document.images).some(i => /uploads/.test(i.src) && i.complete && i.naturalWidth === 400)`, 8000));

  // ---------- Switching between books (client-side, React state kept) ----------
  await spa(`/read/${A}`);
  await waitFor(canvasReady, 30000); await sleep(800);
  const aTitle = await readerTitle();
  record('Switching', 'open A: title, 400 pages, restored page 317', aTitle === aBook.title && (await readerTotal()) === 400 && (await readerPage()) === 317, `${aTitle} ${await readerTotal()} p${await readerPage()}`);
  record('Switching', "A shows its bookmark on page 317 and its note", !!(await evalExpr(`!!document.querySelector('button[title="Remove bookmark on this page"]')`)) && (await notesTabText()).includes(aNote));
  await spa('/library'); await waitFor(`document.body.innerText.includes(${JSON.stringify(bBook.title)})`);
  await spa(`/read/${B}`);
  await waitFor(`(document.querySelector('header h2') || {}).innerText === ${JSON.stringify(bBook.title)}`, 20000);
  await waitFor(canvasReady, 30000); await sleep(800);
  const bText = await body();
  record('Switching', "open B: B's title and 3 pages, its own page", (await readerTitle()) === bBook.title && (await readerTotal()) === 3 && (await readerPage()) === Math.min(bProgressBefore, 3), `p${await readerPage()} (saved ${bProgressBefore})`);
  record('Switching', "B shows none of A's note, bookmark or title", !bText.includes(aNote) && !bText.includes(aBook.title) && !(await evalExpr(`!!document.querySelector('button[title="Remove bookmark on this page"]')`)));
  record('Switching', "B's Notes tab is B's own (empty)", /No notes yet/.test(await notesTabText()));
  await spa(`/read/${A}`);
  await waitFor(`(document.querySelector('header h2') || {}).innerText === ${JSON.stringify(aBook.title)}`, 20000);
  await waitFor(canvasReady, 30000); await sleep(800);
  record('Switching', 'back to A: page 317, note and bookmark intact', (await readerPage()) === 317 && (await notesTabText()).includes(aNote) && !!(await evalExpr(`!!document.querySelector('button[title="Remove bookmark on this page"]')`)));

  // Race: A's reader data arrives AFTER the user already opened B.
  await spa('/library'); await sleep(500);
  rules = [{ match: (u) => u.includes(`/api/reader/${A}`) && !u.includes('/progress'), action: { delayMs: 3000 } }];
  await spa(`/read/${A}`); await sleep(250);
  await spa(`/read/${B}`);
  await sleep(4500); // A's slow response has landed by now
  await waitFor(canvasReady, 20000); await sleep(800);
  rules = [];
  const raceText = await body();
  record('Switching', "slow response for A cannot overwrite B (title, pages, notes stay B's)", (await readerTitle()) === bBook.title && (await readerTotal()) === 3 && !raceText.includes(aNote), `title "${await readerTitle()}" total ${await readerTotal()}`);
  await sleep(1800);
  const aProg = (await api(`/api/reader/${A}`, { token: tokA })).json.data?.readingProgress;
  const bProg = (await api(`/api/reader/${B}`, { token: tokA })).json.data?.readingProgress;
  record('Switching', "progress rows stay per book after the race (A 317, B <= 3)", aProg?.currentPage === 317 && bProg?.currentPage <= 3, `A ${aProg?.currentPage}, B ${bProg?.currentPage}`);

  // ---------- Access and persistence ----------
  await send('Page.reload'); await waitFor(canvasReady, 30000);
  record('Access', 'reader refresh keeps B', (await readerTitle()) === bBook.title);
  await spa(`/read/${A}`); await waitFor(canvasReady, 30000); await sleep(600);
  record('Access', 'opening A again restores page 317', (await readerPage()) === 317);
  record('Access', 'sign out via account menu', await signOutViaMenu('E2E Reader A'));
  await sleep(800); await go('/library'); await sleep(1000);
  record('Access', 'signed out: /library redirects to /login', (await evalExpr('location.pathname')) === '/login');
  record('Access', 'sign in again, open A', (await login(S.emailA, S.pw)) && (await go(`/read/${A}`), await waitFor(canvasReady, 30000)));
  await login(S.emailB, S.pw);
  await go(`/read/${A}`); await sleep(3000);
  record('Access', "user B cannot open A's private book in the browser", !(await evalExpr(canvasReady)) && /Unable to Open Reader/.test(await body()));
  await go('/library'); await sleep(1500);
  record('Access', "user B's My Library does not list A's books", !(await body()).includes(aBook.title));

  if (exceptions.length) console.log(`page exceptions: ${[...new Set(exceptions)].join(' | ')}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nLibrary/cover/switch check: ${results.length - failed} passed, ${failed} failed, ${results.length} total`);
  return failed;
}
main().then((f) => { cleanup(); setTimeout(() => process.exit(f ? 1 : 0), 700); }).catch((e) => { console.error('ERROR', e.stack || e.message); cleanup(); setTimeout(() => process.exit(2), 700); });
