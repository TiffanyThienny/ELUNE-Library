/**
 * Outbound HTTP transport check (no Gemini request, no quota):
 *  - with installOutboundHttp(), a request whose answer takes longer than undici's default
 *    300 s headersTimeout is NOT cut by the transport; only our own AbortController ends it;
 *  - real transport failures keep their cause and are classified separately
 *    (refused, reset, DNS, TLS), never as "quota" or a generic message.
 * Run: npx tsx tests/http-transport-check.ts [--long]   (--long: the 330 s timeout proof)
 */
import http from 'node:http';
import net from 'node:net';
import { installOutboundHttp } from '../src/config/http';
import { classifyGeminiError } from '../src/services/gemini.util';

installOutboundHttp();
let failed = 0;
const record = (name: string, ok: boolean, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
/** What the Gemini SDK does with a fetch failure: keeps only the message. */
const sdkWrap = (e: any) => Object.assign(new Error(`[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/x:generateContent: ${e.message}`), { name: 'GoogleGenerativeAIError' });
const failOf = async (url: string, init: any = {}) => { try { await fetch(url, init); return null; } catch (e) { return e as any; } };

async function main() {
  // Connection refused: a port nobody listens on.
  const probe = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => probe.on('listening', r));
  const freePort = (probe.address() as any).port;
  await new Promise((r) => probe.close(r));
  let e = await failOf(`http://127.0.0.1:${freePort}/`);
  let c = classifyGeminiError(sdkWrap(e), 'summary');
  record('ECONNREFUSED keeps its cause through the SDK wrapper -> "connection refused"', c.code === 'AI_NETWORK_ERROR' && c.networkCause === 'connection refused', `${e?.message} -> ${c.code}/${c.networkCause}`);

  // Connection reset mid-request.
  const resetter = http.createServer((req) => req.socket.destroy()).listen(0, '127.0.0.1');
  await new Promise((r) => resetter.on('listening', r));
  e = await failOf(`http://127.0.0.1:${(resetter.address() as any).port}/`, { method: 'POST', body: '{}' });
  c = classifyGeminiError(sdkWrap(e), 'summary');
  record('reset -> "connection reset"', c.code === 'AI_NETWORK_ERROR' && c.networkCause === 'connection reset', `${e?.message} -> ${c.code}/${c.networkCause}`);
  resetter.close();

  // DNS failure (.invalid never resolves).
  e = await failOf('https://generativelanguage.invalid/v1beta/models');
  c = classifyGeminiError(sdkWrap(e), 'summary');
  record('unresolvable host -> "DNS failure"', c.code === 'AI_NETWORK_ERROR' && c.networkCause === 'DNS failure', `${e?.message} -> ${c.code}/${c.networkCause}`);

  // undici timeouts and TLS errors as the SDK would report them.
  for (const [msg, code, cause] of [
    ['fetch failed (UND_ERR_HEADERS_TIMEOUT: Headers Timeout Error)', 'AI_TIMEOUT', 'response timeout'],
    ['fetch failed (UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error)', 'AI_NETWORK_ERROR', 'connection timeout'],
    ['fetch failed (UNABLE_TO_VERIFY_LEAF_SIGNATURE: unable to verify the first certificate)', 'AI_NETWORK_ERROR', 'TLS/certificate error'],
  ] as const) {
    c = classifyGeminiError(sdkWrap({ message: msg }), 'summary');
    record(`${msg.slice(14, 40)} -> ${code}/${cause}`, c.code === code && (c as any).networkCause === cause, `${c.code}/${c.networkCause}`);
  }
  // A quota error is never a network error and vice versa.
  c = classifyGeminiError({ status: 429, message: 'You exceeded your current quota' }, 'summary');
  record('429 quota stays AI_QUOTA_EXCEEDED', c.code === 'AI_QUOTA_EXCEEDED');

  if (process.argv.includes('--long')) {
    // A server that answers after 310 s (longer than undici's default 300 s headersTimeout).
    const slow = http.createServer((_req, res) => { setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); }, 310000); }).listen(0, '127.0.0.1');
    await new Promise((r) => slow.on('listening', r));
    const t0 = Date.now();
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 600000);
    try {
      const res = await fetch(`http://127.0.0.1:${(slow.address() as any).port}/`, { method: 'POST', body: '{}', signal: ctrl.signal });
      const s = Math.round((Date.now() - t0) / 1000);
      record('an answer after 310 s arrives (not cut at 300 s)', res.ok && s >= 305, `${res.status} after ${s} s`);
    } catch (err: any) {
      record('an answer after 310 s arrives (not cut at 300 s)', false, `${err.message} after ${Math.round((Date.now() - t0) / 1000)} s`);
    } finally { clearTimeout(t); slow.close(); }
  }
  console.log(`\nHTTP transport check: ${failed ? `${failed} failed` : 'all passed'}`);
  process.exit(failed ? 1 : 0);
}
main();
