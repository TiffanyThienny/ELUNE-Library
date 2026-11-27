// Real TTS for the saved summary of a book (as its owner, same code as POST /api/ai/narration),
// then plays the produced WAV in headless Chrome. Stops at the first error (no extra requests).
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { prisma } from '../src/config/prisma';
import { narrationService, chunkForSpeech, speechTextOf } from '../src/services/narration.service';
import { ENV } from '../src/config/env';

const id = process.argv[2] || 'cmwwuqp8d0001aw8o0ht0xcrv';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const book: any = await prisma.book.findUnique({ where: { id }, select: { uploadedBy: true } });
  const latest = await narrationService.latestAiSummaryText(id);
  const chunks = latest ? chunkForSpeech(speechTextOf(latest)) : [];
  const chunkDir = path.join(ENV.UPLOAD_DIR, 'narration', 'chunks');
  const before = fs.existsSync(chunkDir) ? fs.readdirSync(chunkDir).length : 0;
  console.log(`speech text ${latest ? speechTextOf(latest).length : 0} chars -> ${chunks.length} chunk(s); cached chunk files before: ${before}`);
  const t0 = Date.now();
  let r: any;
  try {
    for (;;) {
      r = await narrationService.narrateBookSummary(id, book.uploadedBy, 60000);
      if (!('state' in r)) break;
      console.log(`  ${Math.round((Date.now() - t0) / 1000)} s: ${r.chunksDone}/${r.chunksTotal} chunks`);
    }
  } catch (e: any) {
    const after = fs.readdirSync(chunkDir).length;
    console.log(`TTS STOPPED: ${e.code}: ${e.message} | cached chunk files now ${after} (+${after - before})`);
    await prisma.$disconnect(); process.exit(0);
  }
  console.log(`TTS DONE in ${Math.round((Date.now() - t0) / 1000)} s: ${r.durationSeconds} s audio, cached=${r.cached}, summary ${r.summaryId}, model ${r.model}/${r.voice}`);
  const file = await narrationService.narrationFile(id, r.hash);
  const wav = fs.readFileSync(file!);
  let s2 = 0, quiet = 0; const n = (wav.length - 44) / 2;
  for (let i = 44; i < wav.length; i += 2) { const v = wav.readInt16LE(i); s2 += v * v; if (Math.abs(v) < 100) quiet++; }
  console.log(`WAV ${wav.toString('ascii', 0, 4)}/${wav.toString('ascii', 8, 12)} ${wav.readUInt32LE(24)} Hz, ${(n / 24000).toFixed(0)} s, rms ${Math.sqrt(s2 / n).toFixed(0)}, quiet ${(100 * quiet / n).toFixed(0)}% (speech has pauses; a test tone has none)`);

  // Browser playback from an HTTP URL.
  const srv = http.createServer((req, res) => {
    if (req.url === '/a.wav') { res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wav.length }); res.end(wav); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<audio id="a" src="/a.wav" preload="auto"></audio>');
  }).listen(0, '127.0.0.1');
  await new Promise((ok) => srv.on('listening', ok));
  const port = (srv.address() as any).port, dbg = 9800 + Math.floor(Math.random() * 90);
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'elune-play-'));
  const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', ['--headless=new', `--remote-debugging-port=${dbg}`, `--user-data-dir=${prof}`, '--autoplay-policy=no-user-gesture-required', '--no-first-run', `http://127.0.0.1:${port}/`], { stdio: 'ignore' });
  const getJson = (p: string) => new Promise<any>((ok, ko) => http.get({ host: '127.0.0.1', port: dbg, path: p }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { try { ok(JSON.parse(d)); } catch (e) { ko(e); } }); }).on('error', ko));
  let target: any = null;
  for (let i = 0; i < 40 && !target; i++) { try { target = (await getJson('/json')).find((t: any) => t.type === 'page'); } catch {} await sleep(250); }
  const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((ok) => (ws.onopen = ok));
  let mid = 0; const pend = new Map<number, (v: any) => void>();
  ws.onmessage = (e: any) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)!(m); pend.delete(m.id); } };
  const ev = (expr: string) => new Promise<any>((ok) => { const i = ++mid; pend.set(i, (m) => ok(m.result?.result?.value)); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } })); });
  await sleep(1500);
  const meta = await ev(`new Promise(r => { const a = document.getElementById('a'); const go = () => a.play().then(() => r({ ok: true, d: a.duration })).catch(e => r({ ok: false, e: String(e) })); a.readyState >= 1 ? go() : a.addEventListener('loadedmetadata', go); })`);
  await sleep(3000);
  const t1 = await ev(`(() => { const a = document.getElementById('a'); return { t: a.currentTime, paused: a.paused }; })()`);
  await ev(`document.getElementById('a').pause(), true`); await sleep(800);
  const t2 = await ev(`document.getElementById('a').currentTime`); await sleep(800);
  const t3 = await ev(`document.getElementById('a').currentTime`);
  console.log(`BROWSER play: ${JSON.stringify(meta)}; after 3 s t=${t1.t.toFixed(2)} paused=${t1.paused}; pause holds ${t2.toFixed(2)} -> ${t3.toFixed(2)}`);
  console.log(meta.ok && meta.d > 60 && t1.t > 2 && !t1.paused && Math.abs(t3 - t2) < 0.01 ? 'PLAYBACK PASS' : 'PLAYBACK FAIL');
  ws.close(); chrome.kill(); srv.close();
  await prisma.$disconnect();
  setTimeout(() => process.exit(0), 800);
})();
