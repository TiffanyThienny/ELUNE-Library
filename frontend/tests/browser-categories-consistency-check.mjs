/**
 * Browser checks for category administration and cross-page consistency of notes
 * and bookmarks, against the REAL local stack. Reuses the accounts/books of the
 * last browser-e2e-local.mjs run ($TMP/elune-e2e-state.json). Only creates its own
 * test categories / notes / bookmarks; existing records are not deleted.
 *
 * Usage (from frontend/): ELUNE_ADMIN_EMAIL=... ELUNE_ADMIN_PASSWORD=... node tests/browser-categories-consistency-check.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const FRONTEND = process.env.ELUNE_URL || 'http://127.0.0.1:5173';
const API = process.env.ELUNE_API || 'http://localhost:5050';
const S = JSON.parse(readFileSync(join(tmpdir(), 'elune-e2e-state.json'), 'utf8'));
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

const work = mkdtempSync(join(tmpdir(), 'elune-cat-'));
const port = 9600 + Math.floor(Math.random() * 90);
const chrome = spawn(chromePath, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${join(work, 'p')}`, '--no-first-run', '--disable-gpu', '--window-size=1400,1000'], { stdio: 'ignore' });
let ws, msgId = 0;
const pending = new Map();
const send = (method, params = {}) => new Promise((resolve) => { const id = ++msgId; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
const evalExpr = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 200)); return r.result?.result?.value; };
const waitFor = async (expr, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await evalExpr(expr)) return true; } catch {} await sleep(200); } return false; };
const body = () => evalExpr('document.body.innerText');
const go = async (path) => { await send('Page.navigate', { url: `${FRONTEND}${path}` }); await sleep(600); };
const clickSel = (sel) => evalExpr(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b || b.disabled) return false; b.click(); return true; })()`);
const clickText = (re) => evalExpr(`(() => { const b = Array.from(document.querySelectorAll('button')).find(x => ${re}.test((x.innerText || '').trim()) && !x.disabled); if (!b) return false; b.click(); return true; })()`);
const setValue = (sel, v) => evalExpr(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false;
  const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); return true; })()`);
async function login(email, pw) {
  await go('/login'); await waitFor(`!!document.querySelector('input[type=email]')`);
  await setValue('input[type=email]', email); await setValue('input[type=password]', pw);
  await clickSel('button[type=submit]');
  return waitFor(`!!localStorage.getItem('elune_token') && !location.pathname.startsWith('/login')`, 10000);
}
const canvasReady = `(() => { const c = document.querySelector('canvas'); return !!c && c.width > 0; })()`;
const readerPage = () => evalExpr(`(() => { const i = document.querySelector('input[type=number]'); return i ? Number(i.value) : null; })()`);

async function main() {
  let target = null;
  for (let i = 0; i < 40 && !target; i++) { try { target = (await getJson(port, '/json')).find((t) => t.type === 'page'); } catch {} if (!target) await sleep(250); }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  await send('Page.enable'); await send('Runtime.enable');

  const tokA = (await api('/api/auth/login', { method: 'POST', body: { email: S.emailA, password: S.pw } })).json.data.token;
  const adm = await api('/api/auth/login', { method: 'POST', body: { email: process.env.ELUNE_ADMIN_EMAIL, password: process.env.ELUNE_ADMIN_PASSWORD } });
  const tokAdm = adm.json.data?.token;
  const catName = `QA Kategori ${RUN}`;
  const keepName = `QA Tujuan ${RUN}`;
  const cats = async () => (await api('/api/categories')).json.data.categories;

  // ---------- Category administration (UI) ----------
  record('Categories', 'admin login through UI', await login(process.env.ELUNE_ADMIN_EMAIL, process.env.ELUNE_ADMIN_PASSWORD));
  await go('/admin/categories'); await waitFor(`!!document.querySelector('input[placeholder^="e.g. Epistemology"]')`);
  for (const n of [catName, keepName]) {
    await setValue('input[placeholder^="e.g. Epistemology"]', n);
    await setValue('input[placeholder^="Optional scope"]', `Created by QA run ${RUN}`);
    await clickText('/^Add Category$/');
    await waitFor(`document.body.innerText.includes(${JSON.stringify(n)})`, 8000);
  }
  let list = await cats();
  const cat = list.find((c) => c.name === catName), keep = list.find((c) => c.name === keepName);
  record('Categories', 'admin creates categories in the UI; persisted (API lists them)', !!cat && !!keep && cat.slug === `qa-kategori-${RUN}`, cat ? cat.slug : 'missing');
  const dup = await api('/api/categories', { method: 'POST', token: tokAdm, body: { name: catName.toUpperCase() } });
  record('Categories', 'duplicate name -> 409 CATEGORY_EXISTS (no internal error text)', dup.status === 409 && dup.json.error === 'CATEGORY_EXISTS' && !/prisma|constraint/i.test(JSON.stringify(dup.json)), `${dup.status} ${dup.json.error}`);
  const empty = await api('/api/categories', { method: 'POST', token: tokAdm, body: { name: '   ' } });
  record('Categories', 'empty name -> 400', empty.status === 400);
  const userTry = await Promise.all([
    api('/api/categories', { method: 'POST', token: tokA, body: { name: `Hack ${RUN}` } }),
    api(`/api/categories/${cat.id}`, { method: 'PUT', token: tokA, body: { name: 'Hacked' } }),
    api(`/api/categories/${cat.id}`, { method: 'DELETE', token: tokA }),
  ]);
  record('Categories', 'ordinary user cannot create, edit or delete (403)', userTry.every((r) => r.status === 403), userTry.map((r) => r.status).join('/'));

  // A book in the category (upload page offers it; invalid category rejected)
  await login(S.emailA, S.pw);
  await go('/upload'); await waitFor(`document.querySelectorAll('select option').length > 1`);
  record('Categories', 'upload page offers the new category', !!(await evalExpr(`Array.from(document.querySelectorAll('select option')).some(o => o.textContent === ${JSON.stringify(catName)} && o.value === ${JSON.stringify(cat.id)})`)));
  const pdf = readFileSync(join(tmpdir(), 'ocr-fixture', 'mixed-id-en.pdf'));
  const up = async (categoryId) => { const fd = new FormData(); fd.append('title', `Cat book ${RUN}`); fd.append('author', 'QA'); fd.append('visibility', 'PRIVATE'); fd.append('categoryId', categoryId); fd.append('file', new Blob([pdf], { type: 'application/pdf' }), 'c.pdf'); return api('/api/books/upload', { method: 'POST', token: tokA, form: fd }); };
  const bad = await up('does-not-exist');
  record('Categories', 'upload with a non-existent category -> 400 INVALID_CATEGORY', bad.status === 400 && bad.json.error === 'INVALID_CATEGORY', `${bad.status} ${bad.json.error}`);
  const ok = await up(cat.id);
  const bookId = ok.json.data?.book?.id;
  record('Categories', 'upload with the selected category keeps the relationship', ok.status === 201 && ok.json.data.book.categoryId === cat.id);

  // Edit in the UI: relationship preserved, slug follows the name
  await login(process.env.ELUNE_ADMIN_EMAIL, process.env.ELUNE_ADMIN_PASSWORD);
  await go('/admin/categories'); await waitFor(`document.body.innerText.includes(${JSON.stringify(catName)})`);
  const renamed = `${catName} Baru`;
  await clickSel(`button[title="Edit ${catName}"]`); await sleep(300);
  await setValue('input[aria-label="Category name"]', renamed);
  await clickText('/^Save changes$/'); await waitFor(`document.body.innerText.includes(${JSON.stringify(renamed)})`, 8000);
  await send('Page.reload'); await waitFor(`document.body.innerText.includes(${JSON.stringify(renamed)})`, 8000);
  list = await cats();
  const after = list.find((c) => c.id === cat.id);
  const bookNow = (await api(`/api/books/${bookId}`, { token: tokA })).json.data;
  record('Categories', 'rename in the UI persists after refresh; slug updated; the book still belongs to it', after?.name === renamed && after.slug === `qa-kategori-${RUN}-baru` && bookNow.categoryId === cat.id && bookNow.category.name === renamed, `${after?.slug} / book ${bookNow?.category?.name}`);

  // Delete in the UI: in use -> must choose a target; books move, nothing breaks
  const blocked = await api(`/api/categories/${cat.id}`, { method: 'DELETE', token: tokAdm });
  record('Categories', 'deleting a category in use without a target -> 409 CATEGORY_IN_USE', blocked.status === 409 && blocked.json.error === 'CATEGORY_IN_USE', `${blocked.status}`);
  await clickSel(`button[title="Delete ${renamed}"]`); await sleep(300);
  const delDisabled = await evalExpr(`(() => { const b = Array.from(document.querySelectorAll('button')).find(x => x.innerText.trim() === 'Delete category'); return b ? b.disabled : null; })()`);
  record('Categories', 'UI: "Delete category" disabled until a target category is chosen', delDisabled === true);
  await setValue('select[aria-label="Move books to"]', keep.id); await sleep(200);
  await clickText('/^Delete category$/');
  await waitFor(`!document.body.innerText.includes(${JSON.stringify(renamed)})`, 8000);
  list = await cats();
  const moved = (await api(`/api/books/${bookId}`, { token: tokA })).json.data;
  record('Categories', 'UI delete with reassignment: category gone, its book moved to the chosen category', !list.some((c) => c.id === cat.id) && moved.categoryId === keep.id && list.find((c) => c.id === keep.id)._count.books === 1, `book category ${moved.category?.name}`);
  await clickSel(`button[title="Delete ${keepName}"]`); await sleep(200);
  const keepBlocked = await evalExpr(`(() => { const b = Array.from(document.querySelectorAll('button')).find(x => x.innerText.trim() === 'Delete category'); return b ? b.disabled : null; })()`);
  record('Categories', 'the target category now has a book, so it cannot be deleted without a new target', keepBlocked === true);

  // ---------- Cross-page consistency: reader <-> Notes page <-> Bookmarks page ----------
  const A = S.bookId;
  await login(S.emailA, S.pw);
  await go(`/read/${A}?page=12`); await waitFor(canvasReady, 30000); await sleep(1200);
  record('Consistency', 'reader opened at page 12', (await readerPage()) === 12, `page ${await readerPage()}`);
  await clickSel('button[title="Bookmark this page"]'); await sleep(1200);
  await clickSel('button[title="Notes for this book"]'); await sleep(300);
  const noteText = `Cross-page note ${RUN}`;
  await setValue('#new-note', noteText); await clickText('/^Save note$/'); await sleep(1200);
  await go('/notes'); await waitFor(`document.body.innerText.includes(${JSON.stringify(noteText)})`, 8000);
  record('Consistency', 'note added in the reader appears on the Notes page (with its book and page)', /Page 12/.test(await body()) && (await body()).includes(noteText));
  await go('/bookmarks'); await waitFor(`document.body.innerText.includes('Page 12')`, 8000);
  record('Consistency', 'bookmark added in the reader appears on the Bookmarks page', /Page 12/.test(await body()));

  // Delete from the list pages -> reader reflects it
  await go('/notes'); await waitFor(`document.body.innerText.includes(${JSON.stringify(noteText)})`);
  await evalExpr(`(() => { const card = Array.from(document.querySelectorAll('div')).filter(d => d.innerText && d.innerText.includes(${JSON.stringify(noteText)}) && d.querySelector('button')).pop(); const del = card && Array.from(card.querySelectorAll('button')).find(b => b.querySelector('svg.lucide-trash2, svg.lucide-trash-2')); if (del) del.click(); return !!del; })()`);
  // Deleting needs a confirmation: the first click only asks.
  await sleep(800);
  const askedFirst = (await body()).includes(noteText) && !!(await evalExpr(`!!document.querySelector('[role=alertdialog][aria-label="Confirm note deletion"]')`));
  record('Consistency', 'Notes page: delete asks for confirmation first (note still there)', askedFirst);
  await evalExpr(`(() => { const b = Array.from(document.querySelectorAll('[role=alertdialog] button')).find(x => x.innerText.trim() === 'Delete'); if (b) b.click(); return !!b; })()`);
  await waitFor(`!document.body.innerText.includes(${JSON.stringify(noteText)})`, 8000);
  const bms = (await api(`/api/books/${A}/bookmarks`, { token: tokA })).json.data.bookmarks;
  const bm12 = bms.find((b) => b.pageNumber === 12);
  await go('/bookmarks'); await waitFor(`document.body.innerText.includes('Page 12')`);
  await evalExpr(`(() => { const card = Array.from(document.querySelectorAll('div')).filter(d => d.innerText && d.innerText.includes('Page 12') && d.querySelector('button')).pop(); const del = card && Array.from(card.querySelectorAll('button')).find(b => b.querySelector('svg.lucide-trash2, svg.lucide-trash-2')); if (del) del.click(); return !!del; })()`);
  await sleep(1200);
  await go(`/read/${A}?page=12`); await waitFor(canvasReady, 30000); await sleep(1200);
  await clickSel('button[title="Notes for this book"]'); await sleep(400);
  const readerText = await body();
  const stillMarked = await evalExpr(`!!document.querySelector('button[title="Remove bookmark on this page"]')`);
  record('Consistency', 'deleted on the Notes / Bookmarks pages -> gone in the reader too', !readerText.includes(noteText) && !stillMarked && !!bm12);
  const dbNotes = (await api(`/api/books/${A}/notes`, { token: tokA })).json.data.notes;
  const dbBms = (await api(`/api/books/${A}/bookmarks`, { token: tokA })).json.data.bookmarks;
  record('Consistency', 'deletions persisted in the database', !dbNotes.some((n) => n.content === noteText) && !dbBms.some((b) => b.id === bm12?.id));
  const other = (await api('/api/auth/login', { method: 'POST', body: { email: S.emailB, password: S.pw } })).json.data.token;
  const aNote = dbNotes[0];
  const aBm = dbBms[0];
  const delN = aNote ? await api(`/api/notes/${aNote.id}`, { method: 'DELETE', token: other }) : { status: 'none' };
  const delB = aBm ? await api(`/api/bookmarks/${aBm.id}`, { method: 'DELETE', token: other }) : { status: 'none' };
  const still = (await api(`/api/books/${A}/notes`, { token: tokA })).json.data.notes.length === dbNotes.length && (await api(`/api/books/${A}/bookmarks`, { token: tokA })).json.data.bookmarks.length === dbBms.length;
  record('Consistency', "other user cannot delete A's note/bookmark; nothing removed", [403, 404].includes(delN.status) && [403, 404].includes(delB.status) && still, `${delN.status}/${delB.status}`);

  // Persistence across logout/login
  await evalExpr(`localStorage.clear(), true`);
  await login(S.emailA, S.pw);
  await go('/notes'); await sleep(1500);
  const notesAfterLogin = await body();
  record('Consistency', "after logout + login the Notes page shows A's remaining notes", dbNotes.every((n) => notesAfterLogin.includes(n.content)), `${dbNotes.length} notes`);

  // Cleanup: the test categories must not stay in the real dropdown.
  const delBook = await api(`/api/books/${bookId}`, { method: 'DELETE', token: tokA });
  const delKeep = await api(`/api/categories/${keep.id}`, { method: 'DELETE', token: tokAdm });
  const leftover = (await cats()).filter((c) => c.name.includes(String(RUN)));
  record('Cleanup', 'test book and test categories removed again', delBook.status === 200 && delKeep.status === 200 && leftover.length === 0, `${delBook.status}/${delKeep.status}, ${leftover.length} left`);

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nCategories/consistency check: ${results.length - failed} passed, ${failed} failed, ${results.length} total`);
  return failed;
}
main().then((f) => { try { ws.close(); } catch {} chrome.kill(); setTimeout(() => { rmSync(work, { recursive: true, force: true }); process.exit(f ? 1 : 0); }, 700); })
  .catch((e) => { console.error('ERROR', e.stack || e.message); chrome.kill(); setTimeout(() => process.exit(2), 700); });
