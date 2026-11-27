/**
 * Browser check of the Summary / Q&A / generated-audio PIPELINES against the
 * LOCAL GEMINI STAND-IN (backend/tests/gemini-standin.mjs). NOT GEMINI: every text
 * starts with "[stand-in]" and the "speech" is a test tone. What this proves: the
 * UI, the backend request/response handling, retrieval, citations, caching,
 * persistence, access control, error handling and real <audio> playback. What it
 * does not prove: Gemini's availability or output quality (needs a real key).
 *
 * Requires: stand-in on 127.0.0.1:5099, backend started with
 *   GEMINI_API_BASE=http://127.0.0.1:5099 GEMINI_API_KEY=standin-test-key GEMINI_TIMEOUT_MS=4000
 * and the state of a previous browser-e2e-local.mjs run.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const FRONTEND = process.env.ELUNE_URL || 'http://127.0.0.1:5173';
const API = process.env.ELUNE_API || 'http://localhost:5050';
const STANDIN = 'http://127.0.0.1:5099';
const S = JSON.parse(readFileSync(join(tmpdir(), 'elune-e2e-state.json'), 'utf8'));
const chromePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => existsSync(p));

const results = [];
const record = (area, name, ok, detail = '') => { results.push({ ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${area}] ${name}${detail ? ' — ' + detail : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (path, { method = 'GET', token, body, raw } = {}) => {
  const res = await fetch(`${API}${path}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (raw) return res;
  return { status: res.status, text: await res.text().then((t) => { try { return JSON.parse(t); } catch { return t; } }) };
};
const standin = async (path, body) => (await fetch(`${STANDIN}${path}`, body ? { method: 'POST', body: JSON.stringify(body) } : {})).json();
const getJson = (port, path) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }); }).on('error', reject);
});

const work = mkdtempSync(join(tmpdir(), 'elune-ai-'));
const port = 9700 + Math.floor(Math.random() * 90);
const chrome = spawn(chromePath, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${join(work, 'p')}`, '--no-first-run', '--disable-gpu', '--autoplay-policy=no-user-gesture-required', '--window-size=1400,1000'], { stdio: 'ignore' });
let ws, msgId = 0;
const pending = new Map();
const send = (method, params = {}) => new Promise((resolve) => { const id = ++msgId; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
const evalExpr = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 200)); return r.result?.result?.value; };
const waitFor = async (expr, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await evalExpr(expr)) return true; } catch {} await sleep(200); } return false; };
const body = () => evalExpr('document.body.innerText');
const go = async (path) => { await send('Page.navigate', { url: `${FRONTEND}${path}` }); await sleep(500); };
const click = (re) => evalExpr(`(() => { const b = Array.from(document.querySelectorAll('button')).find(x => ${re}.test((x.innerText || x.title || '').trim()) && !x.disabled); if (!b) return false; b.click(); return true; })()`);
const clickSel = (sel) => evalExpr(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b) return false; b.click(); return true; })()`);
const typeInto = (sel, v) => evalExpr(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
const audioState = () => evalExpr(`(() => { const a = document.querySelector('audio'); return a ? { t: a.currentTime, d: a.duration, paused: a.paused, src: !!a.currentSrc } : null; })()`);
async function login(email, pw) {
  await go('/login'); await waitFor(`!!document.querySelector('input[type=email]')`);
  await typeInto('input[type=email]', email); await typeInto('input[type=password]', pw);
  await clickSel('button[type=submit]');
  return waitFor(`!!localStorage.getItem('elune_token') && !location.pathname.startsWith('/login')`, 10000);
}
async function ask(q) {
  await clickSel('button[title="Ask about this book"]'); await sleep(300);
  const n = await evalExpr(`document.querySelectorAll('[data-chat-role]').length`);
  await typeInto('input[type=text]', q);
  await evalExpr(`document.querySelector('input[type=text]').closest('form').requestSubmit(), true`);
  await waitFor(`document.querySelectorAll('[data-chat-role]').length >= ${n + 2}`, 15000);
  return evalExpr(`(() => { const all = document.querySelectorAll('[data-chat-role]'); const m = all[all.length - 1]; return { role: m.getAttribute('data-chat-role'), text: m.innerText }; })()`);
}

async function main() {
  let target = null;
  for (let i = 0; i < 40 && !target; i++) { try { target = (await getJson(port, '/json')).find((t) => t.type === 'page'); } catch {} if (!target) await sleep(250); }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  await send('Page.enable'); await send('Runtime.enable');
  await standin('/__mode', { mode: 'ok' });

  const A = S.bookId;
  const tokA = (await api('/api/auth/login', { method: 'POST', body: { email: S.emailA, password: S.pw } })).text.data.token;
  const tokB = (await api('/api/auth/login', { method: 'POST', body: { email: S.emailB, password: S.pw } })).text.data.token;
  const admin = await api('/api/auth/login', { method: 'POST', body: { email: process.env.ELUNE_ADMIN_EMAIL || '', password: process.env.ELUNE_ADMIN_PASSWORD || '' } });

  // ---- Diagnostics (backend only) ----
  if (admin.status === 200) {
    const d = await api('/api/admin/ai/diagnostics?generate=true', { token: admin.text.data.token });
    const raw = JSON.stringify(d.text);
    record('Diagnostics', 'admin diagnostics: key loaded, model available, real request answered, TTS model available', d.status === 200 && d.text.data.ok && d.text.data.checks.length === 4, d.text.data?.checks?.map((c) => `${c.name}:${c.ok}`).join(', '));
    record('Diagnostics', 'diagnostics response never contains the key', !raw.includes('standin-test-key'));
  }
  record('Diagnostics', 'ordinary user cannot run diagnostics (403)', (await api('/api/admin/ai/diagnostics', { token: tokA })).status === 403);

  // ---- Summary in the browser ----
  record('Summary', 'login', await login(S.emailA, S.pw));
  await go(`/read/${A}`); await waitFor(`(() => { const c = document.querySelector('canvas'); return !!c && c.width > 0; })()`, 30000);
  await clickSel('button[title="AI Summary of this book"]');
  await click('/Generate Book Summary|Try again/'); // no saved summary yet, or the last attempt failed
  await waitFor(`/\\[stand-in\\]/.test(document.body.innerText)`, 30000);
  // Regenerate from the UI so a real map-reduce generation runs (a saved summary may already exist).
  const before = await standin('/__stats');
  await clickSel('button[title="Regenerate summary"]');
  for (let i = 0; i < 80 && (await standin('/__stats')).text - before.text < 1; i++) await sleep(250);
  await waitFor(`/\\[stand-in\\]/.test(document.body.innerText) && !/Reading the whole book/.test(document.body.innerText)`, 30000);
  const sum = await body();
  const after = await standin('/__stats');
  // Stored part summaries of unchanged text are reused on regeneration; the combine step always runs again.
  record('Summary', 'regenerated through the pipeline (combine call made; stored parts reused)', /\[stand-in\]/.test(sum) && after.text - before.text >= 1, `${after.text - before.text} provider calls`);
  record('Summary', 'summary is built from the book text (not title/description)', /Chronicle of Port Selene - page \d+/.test(sum));
  record('Summary', 'summary has the six sections (overview, chapters, concepts, details, takeaways, conclusion)',
    ['Book overview', 'Chapter-by-chapter summary', 'Key concepts', 'Important details and examples', 'Key takeaways', 'Conclusion'].every((h) => sum.includes(h)));
  const again = await api(`/api/ai/summarize/book/${A}`, { method: 'POST', token: tokA });
  const s2 = await standin('/__stats');
  record('Summary', 'summary persisted: second request served from the database without a provider call', again.status === 200 && again.text.data.cached === true && s2.text === after.text);
  await send('Page.reload'); await waitFor(`!!document.querySelector('canvas')`, 30000);
  await clickSel('button[title="AI Summary of this book"]');
  // No click: reopening the book shows the saved summary by itself.
  const shownAgain = await waitFor(`/\\[stand-in\\]/.test(document.body.innerText)`, 15000);
  record('Summary', 'after reopening, the saved summary is shown WITHOUT clicking and without a provider call', shownAgain && (await standin('/__stats')).text === after.text);
  record('Summary', 'button says the summary is ready (no duplicate generation)', await evalExpr(`/Summary ready/.test(document.querySelector('[data-summary-generate]')?.innerText || '')`));
  record('Summary', 'other user cannot get the private summary (403)', (await api(`/api/ai/summarize/book/${A}`, { method: 'POST', token: tokB })).status === 403);

  // ---- Background job: survives leaving the page, status from the database ----
  await standin('/__mode', { mode: 'overloaded' });
  await clickSel('[data-summary-regenerate]');
  const running = await waitFor(`/ANALYZING_CONTENT|GENERATING_SUMMARY/.test(document.querySelector('[data-summary-stage]')?.getAttribute('data-summary-stage') || '')`, 25000);
  const stageText = await evalExpr(`(document.querySelector('[data-summary-stage]')?.getAttribute('data-summary-stage') || 'none') + ' | ' + (document.querySelector('[data-summary-progress]')?.innerText || '')`);
  record('Job', 'regeneration shows the real server stage (no percentage)', running && !/\d+\s*%/.test(stageText), stageText);
  await go('/library'); await sleep(1500);
  const jst = await api(`/api/ai/summary/book/${A}`, { token: tokA });
  record("Job", "job keeps running on the server while the reader is closed", jst.status === 200 && !["COMPLETED", "FAILED"].includes(jst.text.data.job.status), jst.text.data?.job?.status);
  await go(`/read/${A}`); await waitFor(`!!document.querySelector('canvas')`, 30000);
  await clickSel('button[title="AI Summary of this book"]');
  record('Job', 'reopening the book picks the running job up again (progress shown)', await waitFor(`!!document.querySelector('[data-summary-stage]')`, 10000));
  const dup = await api(`/api/ai/summarize/book/${A}?refresh=true`, { method: 'POST', token: tokA });
  const jst2 = await api(`/api/ai/summary/book/${A}`, { token: tokA });
  record('Job', 'a second start while it runs joins the same job (no duplicate)', dup.status === 202 && dup.text.data.jobId === jst.text.data.job.id && jst2.text.data.job.id === jst.text.data.job.id, `${dup.status} ${dup.text.data?.jobId} vs ${jst.text.data?.job?.id}`);
  await standin('/__mode', { mode: 'ok' }); // the next retry succeeds
  const finished = await waitFor(`!document.querySelector('[data-summary-stage]') && /\\[stand-in\\]/.test(document.body.innerText)`, 90000);
  const jst3 = await api(`/api/ai/summary/book/${A}`, { token: tokA });
  record('Job', 'the job completes after the provider recovers; the panel shows the result', finished && jst3.text.data.job.status === "COMPLETED" && jst3.text.data.job.summaryId === jst3.text.data.summary.summaryId, jst3.text.data?.job?.status);
  record('Job', 'status endpoint returns no server diagnostics', !JSON.stringify(jst3.text).includes("diagnostics") && !JSON.stringify(jst3.text).includes("stages"));

  // ---- Q&A ----
  const histBefore = (await api(`/api/ai/chat/${A}`, { token: tokA })).text.data.chats.length;
  const a1 = await ask('Who is the lighthouse keeper of Port Selene?');
  record('Q&A', 'answer comes from the book passage and cites its page', a1.role === 'ai' && /Arvid Lund/.test(a1.text) && /Sources: p\. 3/.test(a1.text), JSON.stringify(a1.text).slice(0, 120));
  const a2 = await ask('What is quantum chromodynamics?');
  record('Q&A', 'question the book does not cover -> "could not be found" notice, not an AI answer', a2.role === 'notice' && /could not be found/i.test(a2.text), JSON.stringify(a2.text).slice(0, 120));
  const a3 = await ask('INVENT Who is the lighthouse keeper of Port Selene?');
  record('Q&A', 'invented page citation (p. 999) is removed; only real context pages listed', a3.role === 'ai' && !/999/.test(a3.text) && /Sources: p\. 3$/.test(a3.text.trim()), JSON.stringify(a3.text).slice(0, 140));
  const hist = await api(`/api/ai/chat/${A}`, { token: tokA });
  record('Q&A', 'answered questions saved to history (not-found ones are not)', hist.status === 200 && hist.text.data.chats.length - histBefore === 2, `+${hist.text.data?.chats?.length - histBefore} rows`);
  record('Q&A', 'other user cannot ask about the private book (403)', (await api(`/api/ai/ask/${A}`, { method: 'POST', token: tokB, body: { question: 'Arvid?' } })).status === 403);

  // ---- Generated audio ----
  await clickSel('button[title="AI Summary of this book"]');
  const ttsBefore = (await standin('/__stats')).audio;
  await click('/^Generate audio$/');
  await waitFor(`document.querySelector('[data-audio-state]')?.getAttribute('data-audio-state') === 'ready'`, 30000);
  await sleep(800);
  const st1 = await audioState();
  record('Audio', 'audio FILE generated and loaded into <audio> (duration > 0)', st1?.src && st1.d > 0, JSON.stringify(st1));
  record('Audio', 'status says "Generated audio" (not browser speech)', /Generated audio/.test(await evalExpr(`document.querySelector('[data-audio-status]').innerText`)));
  if (st1?.paused) await click('/^Play$/');
  await sleep(900);
  const st2 = await audioState();
  record('Audio', 'play: currentTime advances', !st2.paused && st2.t > 0.2, `t=${st2.t.toFixed(2)}`);
  await click('/^Pause$/'); await sleep(600);
  const p1 = await audioState(); await sleep(600); const p2 = await audioState();
  record('Audio', 'pause: playback stops', p1.paused && Math.abs(p2.t - p1.t) < 0.01, `t=${p1.t.toFixed(2)}->${p2.t.toFixed(2)}`);
  await click('/^Resume$/'); await sleep(700);
  const r1 = await audioState();
  record('Audio', 'resume: continues from the paused position (time advances past the pause point)', r1.t > p2.t + 0.2, `t=${r1.t.toFixed(2)}`);
  await clickSel('button[title="Stop"]'); await sleep(300);
  const s3 = await audioState();
  record('Audio', 'stop: paused at the beginning', s3.paused && s3.t === 0);
  const ttsAfter = (await standin('/__stats')).audio;
  const gen = await api(`/api/ai/narration/book/${A}`, { method: 'POST', token: tokA });
  record('Audio', 'same summary -> cached audio reused, no new TTS request', gen.status === 200 && gen.text.data.cached === true && (await standin('/__stats')).audio === ttsAfter, `TTS calls ${ttsAfter - ttsBefore}`);
  const file = await api(gen.text.data.audioUrl, { token: tokA, raw: true });
  const bytes = Buffer.from(await file.arrayBuffer());
  record('Audio', 'served file is a real WAV (RIFF/WAVE, 24 kHz mono 16-bit)', file.status === 200 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE' && bytes.readUInt32LE(24) === 24000 && bytes.readUInt16LE(22) === 1, `${bytes.length} bytes`);
  const bAudio = await api(gen.text.data.audioUrl, { token: tokB });
  const bGen = await api(`/api/ai/narration/book/${A}`, { method: 'POST', token: tokB });
  const anon = await api(gen.text.data.audioUrl);
  const forged = await api(`/api/ai/narration/book/${A}/audio?h=${'0'.repeat(32)}`, { token: tokA });
  record('Audio', 'access: other user 403 (file and generation), guest 401, unknown hash 404', bAudio.status === 403 && bGen.status === 403 && anon.status === 401 && forged.status === 404, `${bAudio.status}/${bGen.status}/${anon.status}/${forged.status}`);
  const staticTry = await fetch(`${API}/uploads/narration/${gen.text.data.hash}.wav`);
  record('Audio', 'audio file is not reachable through static /uploads', staticTry.status === 404, `${staticTry.status}`);

  // ---- Error handling (provider failures shown, never fake content) ----
  for (const [mode, code, re] of [
    ['quota', 'AI_QUOTA_EXCEEDED', /quota/i],
    ['rate', 'AI_RATE_LIMITED', /rate limit/i],
    ['invalid-key', 'AI_INVALID_KEY', /Invalid API authentication/i],
    ['slow', 'AI_TIMEOUT', /Processing timeout/i],
    ['overloaded', 'AI_OVERLOADED', /temporarily overloaded \(HTTP 503/i],
    ['internal', 'AI_SERVICE_UNAVAILABLE', /internal error \(HTTP 500\)/i],
  ]) {
    await standin('/__mode', { mode });
    const calls0 = (await standin('/__stats')).errors;
    let r = await api(`/api/ai/summarize/book/${A}?refresh=true`, { method: 'POST', token: tokA });
    // A per-minute rate limit is retried by the server (Google's retry delay), so the job
    // answers 202 while it waits; the error arrives once the retries are used up.
    for (let i = 0; i < 60 && r.status === 202; i++) { await sleep(3000); r = await api(`/api/ai/summarize/book/${A}`, { method: 'POST', token: tokA }); }
    const rejected = (await standin('/__stats')).errors - calls0;
    if (['rate', 'overloaded'].includes(mode)) record('Errors', `${mode}: the server retried before giving up (4 attempts)`, rejected === 4, `${rejected} rejected calls`);
    // 500 on the PDF request may be specific to that big request: 4 PDF attempts, then the stored text (4 attempts).
    if (mode === 'internal') record('Errors', 'internal: 4 PDF attempts, then the text fallback (4 attempts)', rejected === 8, `${rejected} rejected calls`);
    if (mode === 'quota') record('Errors', 'quota: no retry (1 rejected call)', rejected === 1, `${rejected} rejected calls`);
    const js = await api(`/api/ai/summary/book/${A}`, { token: tokA });
    record('Errors', `${mode}: job stored as FAILED with ${code}`, js.text.data?.job?.status === 'FAILED' && js.text.data.job.errorCode === code, `${js.text.data?.job?.status} ${js.text.data?.job?.errorCode}`);
    const raw = JSON.stringify(r.text);
    record('Errors', `${mode}: ${code} with a clear message, no content, no key`, r.text.error === code && re.test(r.text.message) && !r.text.data && !raw.includes('standin-test-key'), `${r.status} ${r.text.error}`);
  }
  await standin('/__mode', { mode: 'quota' });
  await clickSel('button[title="Regenerate summary"]');
  await waitFor(`/Gemini daily quota reached/.test(document.body.innerText)`, 15000);
  const ui = await body();
  record('Errors', 'UI shows the quota error and KEEPS the previous summary', /Gemini daily quota reached/.test(ui) && /\[stand-in\]/.test(ui));
  await standin('/__mode', { mode: 'overloaded' });
  await clickSel('[data-summary-retry]');
  await waitFor(`/Gemini temporarily overloaded/.test(document.body.innerText)`, 90000);
  record('Errors', 'UI shows "Gemini temporarily overloaded" for a 503 (not a generic message)', /Gemini temporarily overloaded/.test(await body()));
  await standin('/__mode', { mode: 'ok' });
  const stillCached = await api(`/api/ai/summarize/book/${A}`, { method: 'POST', token: tokA });
  record('Errors', 'failed regenerations did not overwrite the saved summary', stillCached.status === 200 && stillCached.text.data.cached === true && /\[stand-in\]/.test(stillCached.text.data.quickOverview));

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nAI pipeline check (LOCAL STAND-IN, NOT GEMINI): ${results.length - failed} passed, ${failed} failed, ${results.length} total`);
  return failed;
}
main().then((f) => { try { ws.close(); } catch {} chrome.kill(); setTimeout(() => { rmSync(work, { recursive: true, force: true }); process.exit(f ? 1 : 0); }, 700); })
  .catch((e) => { console.error('ERROR', e.stack || e.message); chrome.kill(); setTimeout(() => process.exit(2), 700); });
