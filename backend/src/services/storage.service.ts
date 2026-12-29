import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { Readable } from 'stream';
import type { Request, Response } from 'express';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { ENV } from '../config/env';

export interface StorageResult {
  fileUrl: string;
  storageKey: string;
}

export interface StreamOptions {
  contentType?: string;
  cacheControl?: string;
}

export interface IStorageService {
  readonly isCloud: boolean;
  uploadFile(file: Express.Multer.File, storageKey?: string): Promise<StorageResult>;
  uploadBuffer(storageKey: string, buffer: Buffer, contentType: string): Promise<void>;
  deleteFile(storageKey: string): Promise<void>;
  getFileUrl(storageKey: string): string;
  ensureLocalFile(storageKey: string, localPath: string): Promise<string | null>;
  streamToResponse(storageKey: string, req: Request, res: Response, options?: StreamOptions): Promise<boolean>;
}

const MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
};

function inferContentType(storageKey: string, fallback?: string): string {
  if (fallback && fallback !== 'application/octet-stream') return fallback;
  const ext = path.extname(storageKey).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function safeLocalPath(storageKey: string): string | null {
  const normalized = storageKey.replace(/^\/+/, '');
  if (!normalized || normalized.includes('..')) return null;
  const resolved = path.resolve(ENV.UPLOAD_DIR, normalized);
  const root = path.resolve(ENV.UPLOAD_DIR);
  if (!resolved.startsWith(root + path.sep) && resolved !== root) return null;
  return resolved;
}

export class LocalStorageService implements IStorageService {
  readonly isCloud = false;

  async uploadFile(file: Express.Multer.File, customKey?: string): Promise<StorageResult> {
    const filename = customKey || path.basename(file.path);
    const fileUrl = `/uploads/${filename}`;
    return {
      fileUrl,
      storageKey: filename,
    };
  }

  async uploadBuffer(storageKey: string, buffer: Buffer): Promise<void> {
    const target = safeLocalPath(storageKey);
    if (!target) throw new Error(`Invalid storage key: ${storageKey}`);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, buffer);
    await fs.promises.rename(tmp, target);
  }

  async deleteFile(storageKey: string): Promise<void> {
    const name = path.basename(storageKey);
    if (!name || name !== storageKey) return;
    const filePath = path.join(ENV.UPLOAD_DIR, name);
    try {
      await fs.promises.unlink(filePath);
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }

  getFileUrl(storageKey: string): string {
    return `/uploads/${storageKey}`;
  }

  async ensureLocalFile(_storageKey: string, localPath: string): Promise<string | null> {
    return fs.existsSync(localPath) ? localPath : null;
  }

  async streamToResponse(
    storageKey: string,
    _req: Request,
    res: Response,
    options?: StreamOptions
  ): Promise<boolean> {
    const filePath = safeLocalPath(storageKey);
    if (!filePath || !fs.existsSync(filePath)) return false;

    if (options?.cacheControl) {
      res.setHeader('Cache-Control', options.cacheControl);
    }
    const ct = options?.contentType || inferContentType(storageKey);
    await new Promise<void>((resolve, reject) => {
      res.sendFile(filePath, { headers: { 'Content-Type': ct } }, (err) => {
        if (err && !res.headersSent) reject(err);
        else resolve();
      });
    });
    return true;
  }
}

export class SupabaseStorageService implements IStorageService {
  readonly isCloud = true;
  private client: SupabaseClient;
  private bucket: string;
  private bucketReady: Promise<void> | null = null;

  constructor() {
    if (!ENV.SUPABASE_URL || !ENV.SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required when STORAGE_PROVIDER=supabase.');
    }
    this.bucket = ENV.SUPABASE_STORAGE_BUCKET;
    this.client = createClient(ENV.SUPABASE_URL, ENV.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }

  /** Ensure the private bucket exists (idempotent, runs once per process). */
  private async ensureBucket(): Promise<void> {
    if (!this.bucketReady) {
      this.bucketReady = (async () => {
        const { data, error } = await this.client.storage.getBucket(this.bucket);
        if (data && !error) return;
        const { error: createErr } = await this.client.storage.createBucket(this.bucket, {
          public: false,
        });
        // Ignore "already exists" race conditions
        if (createErr && !/already exists/i.test(createErr.message)) {
          console.warn(`[Storage] Could not auto-create bucket "${this.bucket}": ${createErr.message}`);
        }
      })().catch((err) => {
        this.bucketReady = null;
        throw err;
      });
    }
    return this.bucketReady;
  }

  private encodeKey(storageKey: string): string {
    return storageKey
      .replace(/^\/+/, '')
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
  }

  async uploadFile(file: Express.Multer.File, customKey?: string): Promise<StorageResult> {
    await this.ensureBucket();
    const filename = customKey || path.basename(file.path);
    const contentType = inferContentType(filename, file.mimetype);
    const buffer = await fs.promises.readFile(file.path);

    const { error } = await this.client.storage
      .from(this.bucket)
      .upload(filename, buffer, { contentType, upsert: true });

    if (error) {
      throw new Error(`Supabase Storage upload failed for "${filename}": ${error.message}`);
    }

    return {
      fileUrl: `/uploads/${filename}`,
      storageKey: filename,
    };
  }

  async uploadBuffer(storageKey: string, buffer: Buffer, contentType: string): Promise<void> {
    await this.ensureBucket();
    const key = storageKey.replace(/^\/+/, '');
    const { error } = await this.client.storage
      .from(this.bucket)
      .upload(key, buffer, { contentType, upsert: true });

    if (error) {
      throw new Error(`Supabase Storage buffer upload failed for "${key}": ${error.message}`);
    }
  }

  async deleteFile(storageKey: string): Promise<void> {
    const key = storageKey.replace(/^\/+/, '');
    if (!key) return;
    const { error } = await this.client.storage.from(this.bucket).remove([key]);
    if (error && !/not found/i.test(error.message)) {
      throw new Error(`Supabase Storage delete failed for "${key}": ${error.message}`);
    }
    // Also clean up any local temp/cache copy if present
    const localPath = safeLocalPath(key);
    if (localPath) {
      await fs.promises.unlink(localPath).catch(() => undefined);
    }
  }

  getFileUrl(storageKey: string): string {
    return `/uploads/${storageKey}`;
  }

  async ensureLocalFile(storageKey: string, localPath: string): Promise<string | null> {
    if (fs.existsSync(localPath)) return localPath;
    const key = storageKey.replace(/^\/+/, '');
    const { data, error } = await this.client.storage.from(this.bucket).download(key);
    if (error || !data) return null;

    const buffer = Buffer.from(await data.arrayBuffer());
    await fs.promises.mkdir(path.dirname(localPath), { recursive: true });
    const tmp = `${localPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.promises.writeFile(tmp, buffer);
    await fs.promises.rename(tmp, localPath);
    return localPath;
  }

  async streamToResponse(
    storageKey: string,
    req: Request,
    res: Response,
    options?: StreamOptions
  ): Promise<boolean> {
    const key = storageKey.replace(/^\/+/, '');
    const url = `${ENV.SUPABASE_URL}/storage/v1/object/${encodeURIComponent(this.bucket)}/${this.encodeKey(key)}`;

    const upstreamHeaders: Record<string, string> = {
      Authorization: `Bearer ${ENV.SUPABASE_SERVICE_ROLE_KEY}`,
      apikey: ENV.SUPABASE_SERVICE_ROLE_KEY,
    };
    if (req.headers.range) {
      upstreamHeaders['Range'] = String(req.headers.range);
    }

    const upstream = await fetch(url, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: upstreamHeaders,
    });

    if (upstream.status === 404 || upstream.status === 400) {
      return false;
    }
    if (upstream.status === 416) {
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);
      res.status(416).end();
      return true;
    }
    if (!upstream.ok && upstream.status !== 206) {
      throw new Error(`Supabase Storage stream failed (${upstream.status}) for "${key}"`);
    }

    const contentType = options?.contentType || inferContentType(key, upstream.headers.get('content-type') || undefined);
    res.status(upstream.status);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
    if (options?.cacheControl) {
      res.setHeader('Cache-Control', options.cacheControl);
    }
    const contentLength = upstream.headers.get('content-length');
    if (contentLength) res.setHeader('Content-Length', contentLength);
    const contentRange = upstream.headers.get('content-range');
    if (contentRange) res.setHeader('Content-Range', contentRange);

    if (!upstream.body || req.method === 'HEAD') {
      res.end();
      return true;
    }

    const nodeStream = Readable.fromWeb(upstream.body as any);
    await new Promise<void>((resolve, reject) => {
      nodeStream.on('error', (err) => {
        if (!res.headersSent) reject(err);
        else {
          res.destroy(err);
          resolve();
        }
      });
      res.on('close', resolve);
      res.on('finish', resolve);
      nodeStream.pipe(res);
    });
    return true;
  }
}

export const storageService: IStorageService =
  ENV.STORAGE_PROVIDER === 'supabase' ? new SupabaseStorageService() : new LocalStorageService();
