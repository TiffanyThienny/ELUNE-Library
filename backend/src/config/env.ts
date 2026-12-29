import dotenv from 'dotenv';
import path from 'path';

// Load .env
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

// Local-only fallback secret. It is public (it appears in the repository docs),
// so it is accepted ONLY when NODE_ENV is explicitly "development" or "test".
const DEV_ONLY_JWT_SECRET = 'elune_super_secure_jwt_secret_key_2026_sanctuary';

// Secrets that have been published in README / docs and must never be used
// outside local development.
const PUBLICLY_KNOWN_JWT_SECRETS = [
  DEV_ONLY_JWT_SECRET,
  'elune_super_secure_jwt_secret_key_2026',
  'replace_me',
  'changeme',
  'secret'
];

const isLocalEnv = (nodeEnv?: string) => nodeEnv === 'development' || nodeEnv === 'test';

/**
 * Validate security-relevant configuration. Returns a list of problems; an
 * empty list means the configuration is acceptable for the given NODE_ENV.
 * Exported so it can be unit-tested without mutating process.env.
 */
export function validateEnv(env: NodeJS.ProcessEnv): string[] {
  const errors: string[] = [];
  if (isLocalEnv(env.NODE_ENV)) return errors;

  const secret = env.JWT_SECRET;
  if (!secret) {
    errors.push(
      'JWT_SECRET must be set when NODE_ENV is not "development" or "test" (current: ' +
        (env.NODE_ENV || 'unset') +
        ').'
    );
  } else if (PUBLICLY_KNOWN_JWT_SECRETS.includes(secret)) {
    errors.push('JWT_SECRET uses a publicly documented value; generate a new random secret for this environment.');
  } else if (secret.length < 32) {
    errors.push('JWT_SECRET must be at least 32 characters outside development/test.');
  }

  const storageProvider =
    env.STORAGE_PROVIDER || (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY ? 'supabase' : 'local');
  if (storageProvider === 'supabase') {
    if (!env.SUPABASE_URL || !/^https:\/\//i.test(env.SUPABASE_URL.trim())) {
      errors.push('SUPABASE_URL must be a valid https:// URL when STORAGE_PROVIDER=supabase.');
    }
    if (!env.SUPABASE_SERVICE_ROLE_KEY) {
      errors.push('SUPABASE_SERVICE_ROLE_KEY must be set when STORAGE_PROVIDER=supabase.');
    }
  }
  return errors;
}

const envErrors = validateEnv(process.env);
if (envErrors.length > 0) {
  // Fail fast: never start with a forgeable token secret.
  throw new Error(`[ENV] Insecure configuration:\n - ${envErrors.join('\n - ')}`);
}

export const ENV = {
  PORT: process.env.PORT ? parseInt(process.env.PORT, 10) : 5000,
  NODE_ENV: process.env.NODE_ENV || 'development',
  // Prisma reads DATABASE_URL directly from the environment; no credential fallback is kept in source.
  DATABASE_URL: process.env.DATABASE_URL || '',
  JWT_SECRET: process.env.JWT_SECRET || DEV_ONLY_JWT_SECRET,
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || '7d',
  FRONTEND_URL: process.env.FRONTEND_URL || 'https://elune-gis.vercel.app',
  /** Comma-separated list of allowed frontend origins for CORS (defaults to FRONTEND_URL). */
  FRONTEND_URLS: (process.env.FRONTEND_URLS || process.env.FRONTEND_URL || 'https://elune-gis.vercel.app')
    .split(',')
    .map((u) => u.trim().replace(/\/+$/, ''))
    .filter(Boolean),
  /** Supabase Storage (backend-only service role key; never expose to frontend). */
  SUPABASE_URL: (() => {
    const raw = (process.env.SUPABASE_URL || '').trim();
    if (!raw) return '';
    try {
      return new URL(raw).origin;
    } catch {
      return raw.replace(/\/+$/, '');
    }
  })(),
  SUPABASE_SERVICE_ROLE_KEY: (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim(),
  SUPABASE_STORAGE_BUCKET: (process.env.SUPABASE_STORAGE_BUCKET || 'elune-files').trim(),
  STORAGE_PROVIDER: ((process.env.STORAGE_PROVIDER ||
    (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY ? 'supabase' : 'local')) as 'local' | 'supabase'),
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
  GEMINI_MODEL: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
  /**
   * TEST SEAM: alternative Gemini API origin. Honoured only outside production and
   * only for http://localhost / 127.0.0.1 (a local stand-in server used by tests),
   * so a misconfiguration can never send the API key to another host.
   */
  GEMINI_API_BASE: (() => {
    const v = process.env.GEMINI_API_BASE || '';
    const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(v);
    return v && local && process.env.NODE_ENV !== 'production' ? v : 'https://generativelanguage.googleapis.com';
  })(),
  /**
   * What the full-book summary sends to Gemini: 'auto' (default) = the original PDF
   * (one request, up to 50 MB / 1000 pages), falling back to the stored page text
   * (digital text layer or OCR, ~1 request per 60k characters); 'text' or 'pdf' force one input.
   */
  SUMMARY_INPUT: (['auto', 'text', 'pdf'].includes(process.env.SUMMARY_INPUT || '') ? process.env.SUMMARY_INPUT : 'auto') as 'auto' | 'text' | 'pdf',
  /** Per-request timeout for Gemini calls (ms). */
  GEMINI_TIMEOUT_MS: process.env.GEMINI_TIMEOUT_MS ? parseInt(process.env.GEMINI_TIMEOUT_MS, 10) : 60000,
  /** Gemini speech model and prebuilt voice for generated summary narration. */
  GEMINI_TTS_MODEL: process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts',
  GEMINI_TTS_VOICE: process.env.GEMINI_TTS_VOICE || 'Kore',
  /** OCR: 'tesseract' (default when installed) or 'windows' (Windows.Media.Ocr). */
  OCR_ENGINE: process.env.OCR_ENGINE || '',
  TESSERACT_PATH: process.env.TESSERACT_PATH || '',
  /** Linux/macOS OCR page renderer (poppler-utils); found automatically in /usr/bin when unset. */
  PDFTOPPM_PATH: process.env.PDFTOPPM_PATH || '',
  /** Number of reverse-proxy hops in front of the API (1 on Render/Railway/Fly); 0 = none (local). */
  TRUST_PROXY: Math.max(0, parseInt(process.env.TRUST_PROXY || '0', 10) || 0),
  /** Tesseract language models, e.g. "ind+eng" (Indonesian + English). */
  OCR_LANGUAGES: process.env.OCR_LANGUAGES || 'ind+eng',
  OCR_MAX_ATTEMPTS: process.env.OCR_MAX_ATTEMPTS ? parseInt(process.env.OCR_MAX_ATTEMPTS, 10) : 3,
  OCR_BATCH_PAGES: process.env.OCR_BATCH_PAGES ? parseInt(process.env.OCR_BATCH_PAGES, 10) : 10,
  UPLOAD_DIR: process.env.UPLOAD_DIR || path.resolve(__dirname, '../../uploads'),
  MAX_FILE_SIZE_MB: process.env.MAX_FILE_SIZE_MB ? parseInt(process.env.MAX_FILE_SIZE_MB, 10) : 50
};
