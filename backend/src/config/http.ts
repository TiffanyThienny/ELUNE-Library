import { Agent, setGlobalDispatcher } from 'undici';

/**
 * Outbound HTTP for Gemini (the SDK and our own calls use the global fetch).
 *
 * 1. Timeouts. Node's fetch (undici) aborts a request when the response headers have
 *    not arrived after 300 s (headersTimeout) or the body stalls for 300 s (bodyTimeout).
 *    Gemini answers a 633-page PDF request only after 2.5-6 minutes, so such requests
 *    were cut at ~300 s and surfaced as "fetch failed" (seen 2026-11-26 on book "fs").
 *    The real limits are the per-request AbortControllers (e.g. 10 min for a PDF request);
 *    the transport limits are set above them. Connecting still has to happen within 30 s.
 *
 * 2. Error cause. undici puts the reason (DNS, refused, reset, timeout, TLS) in
 *    error.cause, and the Gemini SDK keeps only error.message ("fetch failed"). The
 *    reason is appended to the message so it survives the SDK and can be classified.
 *    URLs and headers are never added (the API key travels in a header).
 */
export const TRANSPORT_TIMEOUT_MS = 15 * 60 * 1000;
export const CONNECT_TIMEOUT_MS = 30 * 1000;

let installed = false;

/** Code + short message of the innermost cause of a fetch failure, e.g. "UND_ERR_HEADERS_TIMEOUT: Headers Timeout Error". */
export function fetchFailureCause(err: any): string | null {
  let c = err?.cause;
  for (let i = 0; c?.cause && i < 3; i++) c = c.cause; // AggregateError / nested causes
  if (!c) return null;
  const code = c.code || c.errno || c.name || 'Error';
  const msg = String(c.message || '').replace(/\s+/g, ' ').slice(0, 120);
  return `${code}${msg && msg !== code ? `: ${msg}` : ''}`;
}

export function installOutboundHttp(): void {
  if (installed) return;
  installed = true;
  setGlobalDispatcher(new Agent({
    headersTimeout: TRANSPORT_TIMEOUT_MS,
    bodyTimeout: TRANSPORT_TIMEOUT_MS,
    connect: { timeout: CONNECT_TIMEOUT_MS },
  }));
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    try {
      return await original(input, init);
    } catch (err: any) {
      if (err?.name === 'AbortError') throw err; // our own timeout: classified as such
      const cause = fetchFailureCause(err);
      if (err instanceof TypeError && cause && !String(err.message).includes(cause)) {
        throw Object.assign(new TypeError(`${err.message} (${cause})`), { cause: err.cause });
      }
      throw err;
    }
  }) as typeof fetch;
}
