/**
 * LOCAL GEMINI STAND-IN — FOR TESTS ONLY. NOT GEMINI, NOT AI.
 *
 * Speaks the Gemini REST wire format on http://127.0.0.1:<port> so the backend's
 * real request/response/caching/error code paths and the browser UI can be
 * exercised before a real GEMINI_API_KEY exists. Every text it returns starts
 * with "[stand-in]"; its "speech" is a plain sine tone. Results obtained with it
 * prove the Elunè pipeline, never the quality of Gemini.
 *
 * Start: node tests/gemini-standin.mjs [port=5099] [key=standin-test-key]
 * Backend: GEMINI_API_BASE=http://127.0.0.1:5099 GEMINI_API_KEY=standin-test-key (non-production only)
 * Control: POST /__mode {"mode":"ok"|"quota"|"rate"|"invalid-key"|"slow"|"overloaded"|"internal"|"pdf-ok"}  GET /__stats
 *   overloaded / internal: Google-shaped 503 UNAVAILABLE / 500 INTERNAL on generation requests.
 *   pdf-ok: PDF requests get a cited "[stand-in]" summary spanning the PDF's pages (it does not read the PDF).
 */
import http from 'node:http';

const PORT = Number(process.argv[2] || 5099);
const KEY = process.argv[3] || 'standin-test-key';
let mode = 'ok';
const stats = { text: 0, audio: 0, models: 0, rejectedKey: 0, errors: 0, filesUploaded: 0, filesDeleted: 0, pdfRequests: 0 };
const files = new Map(); // Files API emulation: name -> { bytes }

const sentences = (t) => (t.replace(/\s+/g, ' ').match(/[^.!?]+[.!?]+/g) || [t]).map((s) => s.trim());
const words = (t) => new Set((t.toLowerCase().match(/\p{L}{4,}/gu) || []));

function pcmTone(seconds) {
  const rate = 24000, n = Math.round(rate * seconds), b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), i * 2);
  return b;
}

function textAnswer(prompt) {
  if (prompt.includes('Combine these partial summaries')) {
    const parts = [...prompt.matchAll(/\[(?:Part \d+|Pages \d+-\d+)\] ([^\n]+)/g)].map((m) => m[1].replace('[stand-in] ', ''));
    return JSON.stringify({
      quickOverview: `[stand-in] ${parts.slice(0, 3).join(' ')}`,
      chapters: parts.map((p, i) => ({ title: `[stand-in] Part ${i + 1}`, summary: `[stand-in] ${p}` })),
      importantConcepts: [{ title: '[stand-in]', explanation: parts[0] || '' }],
      importantDetails: [parts[Math.floor(parts.length / 2)]].filter(Boolean).map((p) => `[stand-in] ${p}`),
      keyTakeaways: parts.slice(-1).map((p) => `[stand-in] ${p}`),
      conclusion: `[stand-in] ${parts[parts.length - 1] || ''}`,
    });
  }
  if (prompt.startsWith('Merge these consecutive section summaries')) {
    const parts = [...prompt.matchAll(/\[Pages \d+-\d+\] ([^\n]+)/g)].map((m) => m[1].replace('[stand-in] ', ''));
    return `[stand-in] ${parts.join(' ')}`;
  }
  if (prompt.startsWith('Summarize part')) {
    // Follows the prompt like a model would: restates text of the part and cites its [p. N] markers.
    const body = prompt.split('\n\n').slice(1).join(' ');
    // Like a model covering the whole part: quotes pages from its start, middle and end.
    const marks = [...body.matchAll(/\[p\. (\d+)\] ([^[]+)/g)];
    const pick = marks.length <= 3 ? marks : [marks[0], marks[Math.floor(marks.length / 2)], marks[marks.length - 1]];
    const cited = pick.map((m) => `${(sentences(m[2])[0] || '').replace(/[.!?]+$/, '')} (p. ${m[1]}).`);
    return `[stand-in] ${cited.join(' ')}`;
  }
  if (prompt.includes('Question:')) {
    const q = prompt.split('Question:').pop().trim();
    if (/INVENT/.test(q)) return '[stand-in] Arvid Lund keeps the light (p. 3) and owns a boat (p. 999).';
    const qw = words(q);
    const passages = [...prompt.matchAll(/\[Page (\d+)[^\]]*\] ([^\n]+)/g)].map((m) => ({ page: Number(m[1]), text: m[2] }));
    let best = null, bestScore = 0;
    for (const p of passages) for (const s of sentences(p.text)) {
      const score = [...words(s)].filter((w) => qw.has(w)).length;
      if (score > bestScore) { best = { page: p.page, s }; bestScore = score; }
    }
    return best && bestScore >= 2 ? `[stand-in] ${best.s} (p. ${best.page})` : 'NOT_IN_BOOK';
  }
  if (/Reply with exactly the word OK/.test(prompt)) return 'OK';
  return '[stand-in] ok';
}

const send = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const providerError = (res) => {
  // Same shape as Google's 429 bodies: QuotaFailure names the limit, RetryInfo marks per-minute limits.
  if (mode === 'quota') return send(res, 429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota, please check your plan and billing details.',
    details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }] } }), true;
  if (mode === 'rate') return send(res, 429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Resource has been exhausted (e.g. check quota).',
    details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier' }] }, { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '31s' }] } }), true;
  if (mode === 'invalid-key') return send(res, 400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.', details: [{ reason: 'API_KEY_INVALID' }] } }), true;
  if (mode === 'overloaded') return send(res, 503, { error: { code: 503, status: 'UNAVAILABLE', message: 'The model is overloaded. Please try again later.' } }), true;
  if (mode === 'internal') return send(res, 500, { error: { code: 500, status: 'INTERNAL', message: 'An internal error has occurred. Please retry or report in https://developers.generativeai.google/guide/troubleshooting' } }), true;
  return false;
};

http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', async () => {
    if (req.url === '/__stats') return send(res, 200, { mode, ...stats });
    if (req.url === '/__mode' && req.method === 'POST') { mode = JSON.parse(raw || '{}').mode || 'ok'; return send(res, 200, { mode }); }
    if (req.headers['x-goog-api-key'] !== KEY) { stats.rejectedKey++; return send(res, 400, { error: { code: 400, message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] } }); }
    const generation = /:generateContent/.test(req.url || '');
    if ((generation || !['overloaded', 'internal'].includes(mode)) && providerError(res)) { stats.errors++; return; }
    // Files API (PDF input): upload, get (always ACTIVE), delete.
    const f = /^\/(upload\/)?v1beta\/files(?:\/([^/?]+))?/.exec(req.url || '');
    if (f) {
      if (f[1] && req.method === 'POST') {
        const name = `files/standin${++stats.filesUploaded}`;
        files.set(name, { bytes: raw.length });
        return send(res, 200, { file: { name, uri: `http://127.0.0.1:${PORT}/v1beta/${name}`, mimeType: 'application/pdf', state: 'ACTIVE', sizeBytes: String(raw.length) } });
      }
      const name = `files/${f[2]}`;
      if (!files.has(name)) return send(res, 404, { error: { code: 404, message: 'file not found' } });
      if (req.method === 'DELETE') { files.delete(name); stats.filesDeleted++; return send(res, 200, {}); }
      return send(res, 200, { name, uri: `http://127.0.0.1:${PORT}/v1beta/${name}`, mimeType: 'application/pdf', state: 'ACTIVE' });
    }
    const m = /^\/v1beta\/models\/([^/:?]+)(:generateContent)?/.exec(req.url || '');
    if (!m) return send(res, 404, { error: { code: 404, message: 'not found' } });
    if (!m[2]) { stats.models++; return send(res, 200, { name: `models/${m[1]}`, displayName: `[stand-in] ${m[1]}`, inputTokenLimit: 1048576 }); }
    if (mode === 'slow') await new Promise((r) => setTimeout(r, 8000));
    const body = JSON.parse(raw || '{}');
    const prompt = (body.contents || []).flatMap((c) => c.parts || []).map((p) => p.text || '').join('\n');
    if ((body.generationConfig?.responseModalities || []).includes('AUDIO')) {
      stats.audio++;
      const pcm = pcmTone(Math.min(8, 1 + prompt.length / 100)); // long enough to test pause/resume
      return send(res, 200, { candidates: [{ content: { role: 'model', parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: pcm.toString('base64') } }] }, finishReason: 'STOP' }] });
    }
    if ((body.contents || []).some((c) => (c.parts || []).some((p) => p.fileData))) {
      // The stand-in cannot read PDFs; it says so the way the prompt asks, which tests the unreadable-PDF path.
      stats.pdfRequests++;
      if (mode === 'pdf-ok') {
        const total = Number(/\((\d+) pages\)/.exec(prompt)?.[1] || 10);
        const at = (f) => Math.max(1, Math.min(total, Math.round(total * f)));
        const json = {
          quickOverview: `[stand-in] Ringkasan tiruan dari PDF (p. ${at(0.01)}).`,
          chapters: [0.05, 0.35, 0.65, 0.95].map((f, i) => ({ title: `[stand-in] Bab ${i + 1}`, summary: `[stand-in] Isi tiruan bab ${i + 1} (p. ${at(f)}).` })),
          importantConcepts: [{ title: '[stand-in]', explanation: `[stand-in] Konsep tiruan (p. ${at(0.5)}).` }],
          importantDetails: [`[stand-in] Detail tiruan (p. ${at(0.7)}).`],
          keyTakeaways: [`[stand-in] Pelajaran tiruan (p. ${at(0.9)}).`],
          conclusion: `[stand-in] Kesimpulan tiruan (p. ${at(0.99)}).`,
        };
        return send(res, 200, { candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(json) }] }, finishReason: 'STOP', index: 0 }] });
      }
      return send(res, 200, { candidates: [{ content: { role: 'model', parts: [{ text: '{"readable": false}' }] }, finishReason: 'STOP', index: 0 }] });
    }
    stats.text++;
    return send(res, 200, { candidates: [{ content: { role: 'model', parts: [{ text: textAnswer(prompt) }] }, finishReason: 'STOP', index: 0 }] });
  });
}).listen(PORT, '127.0.0.1', () => console.log(`[stand-in] NOT GEMINI — listening on http://127.0.0.1:${PORT}`));
