/**
 * Browser check of the OCR panel (Summary tab) against the REAL local stack with
 * Tesseract. Small job only: pages 1-3 of a 12-page scanned Indonesian PDF. A
 * 60-page PDF is used ONLY to show that a large job needs explicit confirmation;
 * that job is cancelled, never run.
 *
 * Usage (from frontend/): node tests/browser-ocr-ui-check.mjs   (after browser-e2e-local.mjs)
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const FRONTEND = process.env.ELUNE_URL || 'http://127.0.0.1:5173';
const API = process.env.ELUNE_API || 'http://localhost:5050';
const S = JSON.parse(readFileSync(join(tmpdir(), 'elune-e2e-state.json'), 'utf8'));
const FIX = join(tmpdir(), 'ocr-fixture');
const RUN = Date.now();
const chromePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => existsSync(p));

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
const work = mkdtempSync(join(tmpdir(), 'elune-ocrui-'));
const port = 9500 + Math.floor(Math.random() * 90);
const chrome = spawn(chromePath, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${join(work, 'p')}`, '--no-first-run', '--disable-gpu', '--window-size=1400,1000'], { stdio: 'ignore' });
let ws, msgId = 0;
const pending = new Map();
const send = (method, params = {}) => new Promise((resolve) => { const id = ++msgId; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
const evalExpr = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 200)); return r.result?.result?.value; };
const waitFor = async (expr, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await evalExpr(expr)) return true; } catch {} await sleep(250); } return false; };
const go = async (path) => { await send('Page.navigate', { url: `${FRONTEND}${path}` }); await sleep(600); };
const clickSel = (sel) => evalExpr(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b || b.disabled) return false; b.click(); return true; })()`);
const clickText = (re) => evalExpr(`(() => { const b = Array.from(document.querySelectorAll('button')).find(x => ${re}.test((x.innerText || '').trim()) && !x.disabled); if (!b) return false; b.click(); return true; })()`);
const setValue = (sel, v) => evalExpr(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
const panelText = () => evalExpr(`(document.querySelector('[data-ocr-panel]') || {}).innerText || ''`);
const upload = async (token, file, title) => { const fd = new FormData(); fd.append('title', title); fd.append('author', 'OCR UI'); fd.append('visibility', 'PRIVATE'); fd.append('file', new Blob([readFileSync(file)], { type: 'application/pdf' }), 'f.pdf'); return api('/api/books/upload', { method: 'POST', token, form: fd }); };

async function main() {
  let target = null;
  for (let i = 0; i < 40 && !target; i++) { try { target = (await getJson(port, '/json')).find((t) => t.type === 'page'); } catch {} if (!target) await sleep(250); }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  await send('Page.enable'); await send('Runtime.enable');

  const tok = (await api('/api/auth/login', { method: 'POST', body: { email: S.emailA, password: S.pw } })).json.data.token;
  const small = (await upload(tok, join(FIX, 'scanned-12.pdf'), `OCR UI 12p ${RUN}`)).json.data.book;
  const large = (await upload(tok, join(FIX, 'scanned-60.pdf'), `OCR UI 60p ${RUN}`)).json.data.book;

  await go('/login'); await waitFor(`!!document.querySelector('input[type=email]')`);
  await setValue('input[type=email]', S.emailA); await setValue('input[type=password]', S.pw);
  await clickSel('button[type=submit]'); await waitFor(`!!localStorage.getItem('elune_token') && location.pathname !== '/login'`);

  // Small job through the UI (pages 1-3)
  await go(`/read/${small.id}`); await waitFor(`!!document.querySelector('[data-ocr-panel]')`, 30000);
  record('OCR UI', 'panel shows 12 pages waiting for text recognition', /12 waiting/.test(await panelText()), JSON.stringify(await panelText()).slice(0, 120));
  record('OCR UI', 'notes are not possible yet (no recognized text)', /no recognized text yet/i.test(await (async () => { await clickSel('button[title="Notes for this book"]'); await sleep(300); const t = await evalExpr('document.body.innerText'); await clickSel('button[title="AI Summary of this book"]'); await sleep(300); return t; })()));
  await setValue('input[aria-label="OCR from page"]', '1'); await setValue('input[aria-label="OCR to page"]', '3');
  await clickText('/^Run text recognition$/');
  const sawRunning = await waitFor(`/Recognizing|OCR in progress/.test((document.querySelector('[data-ocr-panel]') || {}).innerText || '')`, 8000);
  record('OCR UI', 'job starts in the background and the panel shows progress', sawRunning);
  await waitFor(`/3 recognized by OCR, 9 waiting/.test((document.querySelector('[data-ocr-panel]') || {}).innerText || '')`, 120000);
  record('OCR UI', 'only pages 1-3 were processed (3 recognized, 9 still waiting)', /3 recognized by OCR, 9 waiting/.test(await panelText()), JSON.stringify(await panelText()).slice(0, 140));
  const content = await api(`/api/books/${small.id}/content`, { token: tok });
  const by = new Map((content.json.data?.chapters || []).flatMap((c) => c.contentBlocks || []).map((b) => [b.pageNumber, b.text]));
  record('OCR UI', 'recognized text is correct Indonesian, stored per page (pages 1-3 only)', [1, 2, 3].every((p) => by.get(p) === `Ini adalah halaman ${p} dari arsip pelabuhan. Catatan nomor ${p} disimpan dengan rapi.`) && !by.has(4), JSON.stringify(by.get(2)));
  await sleep(1500); // the reader reloads the book after the job
  await clickSel('button[title="Notes for this book"]'); await sleep(400);
  record('OCR UI', 'after OCR, notes can be added (book reloaded with the new text)', !!(await evalExpr(`!!document.querySelector('#new-note')`)));
  await clickSel('button[title="AI Summary of this book"]'); await sleep(300);
  await clickText('/Generate Book Summary/'); await waitFor(`/AI is not configured|Gemini daily quota reached|Gemini rate limit reached|Gemini temporarily overloaded|Gemini internal error|Configured Gemini model unavailable|Invalid API authentication|AI-generated summary|PDF processing failed|Summary could not be verified|This PDF needs OCR/.test(document.body.innerText)`, 30000);
  const sumMsg = await evalExpr('document.body.innerText');
  // With text now present the answer depends on the AI setup (not configured / quota / a real
  // summary), but it must never be "needs OCR" any more.
  record('OCR UI', 'after OCR the summary no longer says "needs OCR" (shows the AI state or a summary)', /AI is not configured|Gemini daily quota reached|Gemini rate limit reached|Gemini temporarily overloaded|Gemini internal error|Configured Gemini model unavailable|Invalid API authentication|AI-generated summary/.test(sumMsg) && !/This PDF needs OCR/.test(sumMsg), (sumMsg.match(/AI is not configured|Gemini daily quota reached|Gemini rate limit reached|Gemini temporarily overloaded|Gemini internal error|Configured Gemini model unavailable|Invalid API authentication|AI-generated summary/) || ['?'])[0]);

  // Large job: explicit confirmation required; cancelling starts nothing
  await go(`/read/${large.id}`); await waitFor(`!!document.querySelector('[data-ocr-panel]')`, 30000);
  await clickText('/^Run text recognition$/'); await sleep(400);
  const dialog = await evalExpr(`(document.querySelector('[role=alertdialog]') || {}).innerText || ''`);
  record('OCR UI', '60-page job asks for explicit confirmation first', /up to 60 pages/.test(dialog), JSON.stringify(dialog).slice(0, 100));
  await clickText('/^Cancel$/'); await sleep(1500);
  const st = (await api(`/api/books/${large.id}/ocr`, { token: tok })).json.data;
  record('OCR UI', 'cancel: no job started, all 60 pages still waiting, book not PROCESSING', st.job.state !== 'running' && st.job.pages.pending === 60 && st.processingStatus !== 'PROCESSING', `${st.job.state} pending ${st.job.pages.pending} ${st.processingStatus}`);

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nOCR UI check: ${results.length - failed} passed, ${failed} failed, ${results.length} total`);
  return failed;
}
main().then((f) => { try { ws.close(); } catch {} chrome.kill(); setTimeout(() => { rmSync(work, { recursive: true, force: true }); process.exit(f ? 1 : 0); }, 700); })
  .catch((e) => { console.error('ERROR', e.stack || e.message); chrome.kill(); setTimeout(() => process.exit(2), 700); });
