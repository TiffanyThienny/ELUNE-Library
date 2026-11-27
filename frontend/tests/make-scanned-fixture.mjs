/**
 * Build an image-only ("scanned") PDF fixture: each page is a JPEG rendered by
 * headless Chrome's canvas, so the PDF has NO text layer. Optionally mixes in
 * real text-layer pages to make a "mixed" PDF.
 *
 * Usage: node tests/make-scanned-fixture.mjs <out.pdf> <pages.json>
 *   pages.json: [{ "lines": ["..."] } | { "blank": true } | { "textLayer": ["..."] }, ...]
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const [, , outPath, pagesPath] = process.argv;
const pages = JSON.parse(readFileSync(pagesPath, 'utf8'));
const chromePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => existsSync(p));

const esc = (t) => t.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
function pdfFromObjects(objs) {
  const parts = [Buffer.from('%PDF-1.4\n', 'latin1')];
  let len = parts[0].length;
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(len);
    const chunk = [Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), Buffer.isBuffer(o) ? o : Buffer.from(o, 'latin1'), Buffer.from('\nendobj\n', 'latin1')];
    chunk.forEach((c) => { parts.push(c); len += c.length; });
  });
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach((off) => { xref += `${String(off).padStart(10, '0')} 00000 n \n`; });
  xref += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${len}\n%%EOF\n`;
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}

const getJson = (port, path) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }); }).on('error', reject);
});
const dir = mkdtempSync(join(tmpdir(), 'elune-fixture-'));
const port = 9950 + Math.floor(Math.random() * 40);
const chrome = spawn(chromePath, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, '--no-first-run', '--disable-gpu'], { stdio: 'ignore' });

async function main() {
  let target = null;
  for (let i = 0; i < 40 && !target; i++) { try { target = (await getJson(port, '/json')).find((t) => t.type === 'page'); } catch {} if (!target) await new Promise((r) => setTimeout(r, 250)); }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0; const pend = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  const evalExpr = (expression) => new Promise((res) => { const i = ++id; pend.set(i, (m) => res(m.result?.result?.value)); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression, returnByValue: true } })); });

  const W = 1240, H = 1604;
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', null, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const kids = [];
  for (const pg of pages) {
    const pageObj = objs.length + 1;
    kids.push(`${pageObj} 0 R`);
    if (pg.textLayer) {
      const ops = pg.textLayer.map((l, i) => `BT /F1 14 Tf 60 ${720 - i * 24} Td (${esc(l)}) Tj ET`).join('\n');
      objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${pageObj + 1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
      objs.push(`<< /Length ${Buffer.byteLength(ops, 'latin1')} >>\nstream\n${ops}\nendstream`);
      continue;
    }
    const b64 = await evalExpr(`(() => { const c = document.createElement('canvas'); c.width = ${W}; c.height = ${H}; const x = c.getContext('2d');
      x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.fillStyle = '#111'; x.font = '44px Georgia';
      ${JSON.stringify(pg.blank ? [] : pg.lines)}.forEach((l, i) => x.fillText(l, 90, 180 + i * 80));
      return c.toDataURL('image/jpeg', 0.9).split(',')[1]; })()`);
    const jpg = Buffer.from(b64, 'base64');
    const draw = 'q 612 0 0 792 0 0 cm /Im0 Do Q';
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${pageObj + 1} 0 R /Resources << /XObject << /Im0 ${pageObj + 2} 0 R >> >> >>`);
    objs.push(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
    objs.push(Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`, 'latin1'), jpg, Buffer.from('\nendstream', 'latin1')]));
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages.length} >>`;
  writeFileSync(outPath, pdfFromObjects(objs));
  console.log(`wrote ${outPath} (${pages.length} pages)`);
  ws.close();
}
main().finally(() => { chrome.kill(); setTimeout(() => rmSync(dir, { recursive: true, force: true }), 500); });
