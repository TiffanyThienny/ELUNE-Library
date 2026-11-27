import { ENV } from '../config/env';
import { installOutboundHttp } from '../config/http';

// Every Gemini call (SDK, Files API, TTS, diagnostics) goes through the global fetch.
installOutboundHttp();

/**
 * Typed, user-safe classification of Gemini failures. Messages never contain the
 * API key, request bodies or raw provider payloads; only an HTTP status or a
 * coarse category is kept for logs.
 */
export type GeminiErrorCode =
  | 'AI_NOT_CONFIGURED'
  | 'AI_INVALID_KEY'          // 401, or 400 API_KEY_INVALID
  | 'AI_PERMISSION_DENIED'    // 403
  | 'AI_MODEL_UNAVAILABLE'    // 404 on a model call
  | 'AI_QUOTA_EXCEEDED'       // 429, daily quota
  | 'AI_RATE_LIMITED'         // 429, per-minute limit
  | 'AI_OVERLOADED'           // 503 UNAVAILABLE ("model is overloaded / high demand")
  | 'AI_TIMEOUT'              // 504 DEADLINE_EXCEEDED, or our own request timeout
  | 'AI_NETWORK_ERROR'        // provider not reachable
  | 'AI_SERVICE_UNAVAILABLE'  // 500 INTERNAL / other 5xx
  | 'AI_BAD_REQUEST'          // other 400 (request rejected by the provider)
  | 'AI_INVALID_RESPONSE'     // 200, but the answer was not the requested JSON
  | 'AI_PROVIDER_ERROR';

export interface GeminiFailure {
  code: GeminiErrorCode;
  statusCode: number;
  message: string;
  /** Safe for logs: HTTP status / error class only. */
  detail: string;
  /** Server-only diagnostics (never sent to the browser): provider HTTP status, status word, redacted message. */
  httpStatus?: number;
  providerStatus?: string;
  providerMessage?: string;
  /** Transport failure kind (DNS failure, connection reset, response timeout, ...). */
  networkCause?: string;
}

/** Google's status word (UNAVAILABLE, RESOURCE_EXHAUSTED, ...) from an SDK/REST error, if present. */
function providerStatusOf(err: any, raw: string): string | undefined {
  if (typeof err?.providerStatus === 'string') return err.providerStatus;
  return /\b(UNAVAILABLE|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|INTERNAL|INVALID_ARGUMENT|PERMISSION_DENIED|UNAUTHENTICATED|NOT_FOUND|FAILED_PRECONDITION)\b/.exec(raw)?.[1];
}

const isConfiguredKey = (k: string) => Boolean(k && k !== 'YOUR_GEMINI_API_KEY');
export const geminiKeyConfigured = (): boolean => isConfiguredKey(ENV.GEMINI_API_KEY);

/** Remove anything that looks like a Google API key ("AIza..." or the newer "AQ." keys) from a string. */
export const redactKeys = (s: string): string => (s || '').replace(/AIza[0-9A-Za-z_\-]{10,}|AQ\.[0-9A-Za-z_.\-]{20,}/g, '[redacted]');

export function classifyGeminiError(err: any, what = 'request'): GeminiFailure {
  const status: number | undefined = err?.status ?? err?.response?.status;
  const raw = redactKeys(`${err?.message || ''} ${JSON.stringify(err?.errorDetails || '')}`);
  const reason = /API_KEY_INVALID|API key not valid|API key expired/i.test(raw);
  const name = err?.name || '';
  const providerStatus = providerStatusOf(err, raw);
  const detail = status ? `HTTP ${status}${providerStatus ? ` ${providerStatus}` : ''}` : name || 'request failed';
  const diag = {
    httpStatus: status,
    providerStatus,
    providerMessage: redactKeys(String(err?.message || '')).replace(/\s+/g, ' ').slice(0, 400) || undefined,
  };
  const f = (code: GeminiErrorCode, statusCode: number, message: string): GeminiFailure => ({ code, statusCode, message, detail, ...diag });

  if (err instanceof SyntaxError || err?.code === 'AI_INVALID_RESPONSE') {
    return f('AI_INVALID_RESPONSE', 502, `Gemini answered, but the ${what} was not in the expected format. Nothing was saved. Please try again.`);
  }
  if (!status) {
    // Transport failures: the cause code is in err.cause or (after the SDK rewrapped it) in the message.
    const text = `${name} ${err?.message || ''} ${err?.cause?.code || ''} ${err?.cause?.cause?.code || ''}`;
    const net = (code: GeminiErrorCode, statusCode: number, kind: string, message: string) =>
      ({ ...f(code, statusCode, message), detail: `network: ${kind}`, networkCause: kind });
    if (/UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|Headers Timeout|Body Timeout/i.test(text)) {
      return net('AI_TIMEOUT', 504, 'response timeout', `Processing timeout: Gemini accepted the ${what} request but sent no answer before the HTTP client gave up. Nothing was saved. Please try again.`);
    }
    if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(text)) {
      return net('AI_NETWORK_ERROR', 503, 'DNS failure', 'The server could not reach Gemini: the Google API host name could not be resolved (DNS). Check the server\'s internet/DNS connection.');
    }
    if (/ECONNREFUSED/i.test(text)) {
      return net('AI_NETWORK_ERROR', 503, 'connection refused', 'The server could not reach Gemini: the connection was refused (firewall or proxy?).');
    }
    if (/CERT_|UNABLE_TO_(VERIFY|GET)|SELF_SIGNED|DEPTH_ZERO|ERR_TLS|ERR_SSL|certificate/i.test(text)) {
      return net('AI_NETWORK_ERROR', 503, 'TLS/certificate error', 'The server could not reach Gemini: the secure (TLS) connection failed, e.g. a certificate problem or an intercepting proxy.');
    }
    if (/UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|Connect Timeout/i.test(text)) {
      return net('AI_NETWORK_ERROR', 503, 'connection timeout', 'The server could not reach Gemini: connecting to Google timed out. Check the server\'s internet connection.');
    }
    if (/ECONNRESET|UND_ERR_SOCKET|EPIPE|other side closed|socket hang up/i.test(text)) {
      return net('AI_NETWORK_ERROR', 503, 'connection reset', `The connection to Gemini was interrupted during the ${what} (connection reset). Nothing was saved. Please try again.`);
    }
    if (/abort|timeout|timed out/i.test(text)) {
      return f('AI_TIMEOUT', 504, `Processing timeout: Gemini did not answer within the time limit (${what}). Nothing was saved. Please try again.`);
    }
    if (/fetch failed|network/i.test(text)) {
      return net('AI_NETWORK_ERROR', 503, 'unknown network error', 'The server could not reach Gemini (network error, cause not reported). Please try again later.');
    }
  }
  if (reason || status === 401 || (status === 400 && /api key/i.test(raw))) {
    return f('AI_INVALID_KEY', 503, 'Invalid API authentication: the Gemini API key on the server is invalid or expired. Update GEMINI_API_KEY in backend/.env and restart the backend.');
  }
  if (status === 403) {
    return f('AI_PERMISSION_DENIED', 503, 'API permission denied: the Gemini API key is not allowed to use this API or model. Check the key restrictions in Google AI Studio.');
  }
  if (status === 404) {
    // Google names the successor when it retires a model ("... use models/gemini-x-flash ...").
    const successor = /no longer available[^]*?use models\/([\w.-]+)/i.exec(raw)?.[1];
    return f('AI_MODEL_UNAVAILABLE', 503,
      `The configured Gemini model is not available for this key${successor ? ' (Google has retired it for new users)' : ''}. ` +
      `Set GEMINI_MODEL in backend/.env${successor ? ` to "${successor}" (Google's suggested replacement)` : ''} (currently "${ENV.GEMINI_MODEL}") and restart the backend.`);
  }
  if (status === 429) {
    // Google answers 429 RESOURCE_EXHAUSTED for both. Its QuotaFailure details name the
    // limit. A per-day id means the daily quota is used up (Google still sends a RetryInfo
    // delay of many hours, so the delay alone does not mean "per minute"). Otherwise
    // per-minute ids / short delays are rate limits.
    const perDayId = /PerDay/i.test(raw);
    const perMinuteId = /PerMinute/i.test(raw);
    const delayS = Number(/retryDelay"?\s*:\s*"?(\d+(?:\.\d+)?)s/.exec(raw)?.[1] ?? NaN);
    const quotaWording = /exceeded your current quota|billing/i.test(raw);
    const daily = perDayId || (!perMinuteId && (delayS > 120 || (quotaWording && !Number.isFinite(delayS))));
    const resetH = Number.isFinite(delayS) && delayS > 120 ? ` It resets in about ${Math.ceil(delayS / 3600)} h.` : '';
    return daily
      ? f('AI_QUOTA_EXCEEDED', 429, `The Gemini quota for this API key is used up (daily limit).${resetH} Wait for the quota to reset or upgrade the plan, then try again.`)
      : f('AI_RATE_LIMITED', 429, 'Too many AI requests right now (rate limit). Please wait a minute and try again.');
  }
  if (status === 503) {
    return f('AI_OVERLOADED', 503, 'Gemini is temporarily overloaded (HTTP 503, high demand). Nothing was saved. Please try again in a few minutes.');
  }
  if (status === 504) {
    return f('AI_TIMEOUT', 504, `Processing timeout: Gemini did not finish the ${what} in time (HTTP 504). Nothing was saved. Please try again.`);
  }
  if (status && status >= 500) {
    return f('AI_SERVICE_UNAVAILABLE', 502, `Gemini returned an internal error (HTTP ${status}) during the ${what}. Nothing was saved. Please try again later.`);
  }
  if (status === 400) {
    return f('AI_BAD_REQUEST', 502, `Gemini rejected the ${what} request (HTTP 400 ${providerStatus || ''}).`.replace(' )', ')') + ' Please try again.');
  }
  return f('AI_PROVIDER_ERROR', 502, `The AI provider could not produce the ${what} (${detail}). Please try again.`);
}

export type GeminiDiagnostic = Pick<GeminiFailure, 'detail' | 'httpStatus' | 'providerStatus' | 'providerMessage' | 'networkCause'> & { what: string };

/** Error object for controllers (statusCode + code + safe message). `diagnostic` is server-only (job record, logs). */
export function geminiError(err: any, what: string): Error & { statusCode: number; code: string; diagnostic: GeminiDiagnostic } {
  const c = classifyGeminiError(err, what);
  console.warn(`[AI] Gemini ${what} failed: ${c.code} (${c.detail}${c.providerMessage ? `: ${c.providerMessage.slice(0, 200)}` : ''}).`);
  return Object.assign(new Error(c.message), {
    statusCode: c.statusCode,
    code: c.code,
    diagnostic: { detail: c.detail, httpStatus: c.httpStatus, providerStatus: c.providerStatus, providerMessage: c.providerMessage, networkCause: c.networkCause, what },
  });
}

// ---------- backend-only diagnostics ----------

export interface DiagnosticCheck { name: string; ok: boolean; code?: string; detail: string; ms?: number }
export interface GeminiDiagnostics { ok: boolean; model: string; ttsModel: string; checks: DiagnosticCheck[] }

const BASE = `${ENV.GEMINI_API_BASE}/v1beta`;

async function restGet(path: string, key: string): Promise<{ status: number; json: any }> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), Math.min(ENV.GEMINI_TIMEOUT_MS, 20000));
  try {
    // Key goes in a header, never in the URL (URLs end up in logs).
    const res = await fetch(`${BASE}/${path}`, { headers: { 'x-goog-api-key': key }, signal: ctrl.signal });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  } finally {
    clearTimeout(t);
  }
}

/**
 * Checks, in order: key loaded from the backend environment (never echoed),
 * model availability, one tiny real generation, and the speech model.
 * `generate: false` skips the paid generation call.
 */
export async function runGeminiDiagnostics(opts: { generate?: boolean; key?: string } = {}): Promise<GeminiDiagnostics> {
  const key = opts.key ?? ENV.GEMINI_API_KEY;
  const checks: DiagnosticCheck[] = [];
  const done = () => ({ ok: checks.every((c) => c.ok), model: ENV.GEMINI_MODEL, ttsModel: ENV.GEMINI_TTS_MODEL, checks });

  if (!isConfiguredKey(key)) {
    checks.push({ name: 'api key loaded', ok: false, code: 'AI_NOT_CONFIGURED', detail: 'GEMINI_API_KEY is empty or a placeholder in backend/.env.' });
    return done();
  }
  checks.push({ name: 'api key loaded', ok: true, detail: `present (${key.length} characters${/^(AIza|AQ\.)/.test(key) ? ', Google key format' : ', unexpected format'})` });

  const modelCheck = async (name: string, model: string) => {
    const t0 = Date.now();
    try {
      const r = await restGet(`models/${encodeURIComponent(model)}`, key);
      if (r.status === 200) {
        checks.push({ name, ok: true, detail: `${model} available${r.json?.inputTokenLimit ? ` (input limit ${r.json.inputTokenLimit} tokens)` : ''}`, ms: Date.now() - t0 });
        return true;
      }
      const c = classifyGeminiError({ status: r.status, message: r.json?.error?.message, errorDetails: r.json?.error?.details }, 'model lookup');
      checks.push({ name, ok: false, code: c.code, detail: `${c.detail}: ${c.message}`, ms: Date.now() - t0 });
    } catch (err) {
      const c = classifyGeminiError(err, 'model lookup');
      checks.push({ name, ok: false, code: c.code, detail: c.message, ms: Date.now() - t0 });
    }
    return false;
  };

  const modelOk = await modelCheck('text model available', ENV.GEMINI_MODEL);
  if (modelOk && opts.generate !== false) {
    const t0 = Date.now();
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ENV.GEMINI_TIMEOUT_MS);
    try {
      const res = await fetch(`${BASE}/models/${encodeURIComponent(ENV.GEMINI_MODEL)}:generateContent`, {
        method: 'POST',
        headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: 'Reply with exactly the word OK.' }] }], generationConfig: { maxOutputTokens: 20, temperature: 0 } }),
        signal: ctrl.signal,
      });
      const json: any = await res.json().catch(() => ({}));
      const text = json?.candidates?.[0]?.content?.parts?.map((p: any) => p.text || '').join('').trim();
      if (res.status === 200 && text) checks.push({ name: 'real generation request', ok: true, detail: `answered "${text.slice(0, 20)}"`, ms: Date.now() - t0 });
      else {
        const c = classifyGeminiError({ status: res.status === 200 ? 502 : res.status, message: json?.error?.message, errorDetails: json?.error?.details }, 'test generation');
        checks.push({ name: 'real generation request', ok: false, code: res.status === 200 ? 'AI_PROVIDER_ERROR' : c.code, detail: res.status === 200 ? 'empty answer' : `${c.detail}: ${c.message}`, ms: Date.now() - t0 });
      }
    } catch (err) {
      const c = classifyGeminiError(err, 'test generation');
      checks.push({ name: 'real generation request', ok: false, code: c.code, detail: c.message, ms: Date.now() - t0 });
    } finally {
      clearTimeout(t);
    }
  }
  await modelCheck('speech (TTS) model available', ENV.GEMINI_TTS_MODEL);
  return done();
}
