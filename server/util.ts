import type { NextFunction, Request, RequestHandler, Response } from 'express';

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code = 'error') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function fail(status: number, message: string, code = 'error'): never {
  throw new ApiError(status, message, code);
}

export const asyncRoute =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };

export function nowIso(): string {
  return new Date().toISOString();
}

/** Very rough token estimate; good enough for budgeting without a tokenizer dependency. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.6);
}

const buckets = new Map<string, { count: number; resetAt: number }>();

export function rateLimit(key: string, limit: number, windowMs: number): void {
  const now = Date.now();
  const entry = buckets.get(key);
  if (!entry || entry.resetAt < now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    if (buckets.size > 5000) {
      for (const [k, v] of buckets) if (v.resetAt < now) buckets.delete(k);
    }
    return;
  }
  entry.count += 1;
  if (entry.count > limit) {
    throw new ApiError(429, 'Too many requests, please slow down and try again shortly', 'rate_limited');
  }
}

export function clientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) return forwarded.split(',')[0].trim();
  return req.ip || req.socket.remoteAddress || 'unknown';
}

/**
 * Normalizes a project file path and rejects traversal, absolute paths and empty segments.
 * Every write path (AI generation, editor, GitHub import) goes through this.
 */
export function sanitizeRelPath(input: string): string {
  const raw = String(input || '').replace(/\\/g, '/').trim();
  if (!raw) fail(400, 'File path is required', 'invalid_path');
  if (raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) fail(400, `Absolute paths are not allowed: ${raw}`, 'invalid_path');
  const parts = raw.split('/').filter((p) => p.length > 0 && p !== '.');
  if (parts.some((p) => p === '..')) fail(400, `Path traversal is not allowed: ${raw}`, 'invalid_path');
  const clean = parts.join('/');
  if (clean.length > 400) fail(400, 'File path is too long', 'invalid_path');
  return clean;
}

export function isProbablyBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, 4096);
  for (const byte of sample) if (byte === 0) return true;
  return false;
}

export function humanBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
