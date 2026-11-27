import rateLimit from 'express-rate-limit';

// General API rate limiter: 300 requests per 15 minutes
/**
 * Status polls of long background jobs (OCR of a 600-page book runs ~30 min and
 * the reader asks every few seconds). They are cheap, read-only GETs, so they do
 * not use up the general budget; they have their own, per-minute limit instead.
 */
export const isStatusPoll = (method: string, path: string): boolean =>
  method === 'GET' &&
  (/^\/(api\/)?books\/[^/]+\/(ocr|processing-status)\/?$/.test(path) ||
    /^\/(api\/)?(ai\/)?summary\/book\/[^/]+\/?$/.test(path) ||
    /^\/(api\/)?(ai\/)?narration\/book\/[^/]+\/status\/?$/.test(path));

export const statusPollLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => !isStatusPoll(req.method, req.path),
  message: { success: false, message: 'Too many status requests. Please wait a moment.', error: 'RATE_LIMIT_EXCEEDED' }
});

export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  skip: (req) => isStatusPoll(req.method, req.path),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many requests from this IP, please try again after 15 minutes',
    error: 'RATE_LIMIT_EXCEEDED'
  }
});

// Strict rate limiter for AI endpoints: 30 requests per minute
export const aiRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  // Reading the saved summary / job status makes no AI request (polled while a job runs).
  skip: (req) => isStatusPoll(req.method, req.path),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'AI request limit reached. Please wait a minute before making more AI requests.',
    error: 'AI_RATE_LIMIT_EXCEEDED'
  }
});

// Brute-force protection for login/register: 20 attempts per 15 minutes per IP
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many authentication attempts. Please try again in 15 minutes.',
    error: 'AUTH_RATE_LIMIT_EXCEEDED'
  }
});
