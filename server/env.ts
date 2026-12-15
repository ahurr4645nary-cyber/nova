import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.resolve(process.cwd(), 'data');
export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
export const DB_FILE = process.env.DB_FILE ? path.resolve(process.env.DB_FILE) : path.join(DATA_DIR, 'nova.db');
export const CLIENT_DIR = process.env.CLIENT_DIR
  ? path.resolve(process.env.CLIENT_DIR)
  : path.resolve(process.cwd(), 'client/dist');
export const PORT = Number(process.env.PORT || 8787);
export const NODE_ENV = process.env.NODE_ENV || 'development';
export const IS_PROD = NODE_ENV === 'production';

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

/**
 * Application secret used to sign session cookies and encrypt provider API keys /
 * GitHub tokens at rest. When APP_SECRET is not provided the server generates one
 * and persists it inside DATA_DIR so encrypted values survive a restart.
 */
function loadAppSecret(): string {
  if (process.env.APP_SECRET && process.env.APP_SECRET.length >= 16) return process.env.APP_SECRET;
  const secretFile = path.join(DATA_DIR, 'app-secret.key');
  try {
    if (fs.existsSync(secretFile)) {
      const existing = fs.readFileSync(secretFile, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
  } catch {
    /* fall through and regenerate */
  }
  const generated = crypto.randomBytes(48).toString('base64url');
  fs.writeFileSync(secretFile, generated, { mode: 0o600 });
  return generated;
}

export const APP_SECRET = loadAppSecret();
export const SECRET_KEY = crypto.scryptSync(APP_SECRET, 'nova-ai-studio-secret-v1', 32);
export const SESSION_COOKIE = 'nova_session';
export const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30;

/**
 * Optional first-owner allow-list. When set, only this email address can receive
 * the initial owner role; every other registrant stays a regular user. When unset,
 * the original first-registration bootstrap remains in effect.
 */
export const OWNER_EMAIL = (process.env.OWNER_EMAIL || '').trim().toLowerCase();

/** Optional OAuth credentials. When absent the UI reports the provider as not configured. */
export const OAUTH_ENV = {
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  },
  github: {
    clientId: process.env.GITHUB_CLIENT_ID || '',
    clientSecret: process.env.GITHUB_CLIENT_SECRET || '',
  },
  microsoft: {
    clientId: process.env.MICROSOFT_CLIENT_ID || '',
    clientSecret: process.env.MICROSOFT_CLIENT_SECRET || '',
  },
  apple: {
    clientId: process.env.APPLE_CLIENT_ID || '',
    clientSecret: process.env.APPLE_CLIENT_SECRET || '',
  },
};

export const LIMITS = {
  maxUploadBytes: Number(process.env.MAX_UPLOAD_BYTES || 25 * 1024 * 1024),
  maxProjectFileBytes: 1024 * 1024,
  maxGithubFiles: 2000,
  maxGithubFileBytes: 512 * 1024,
  maxGithubRepoBytes: 40 * 1024 * 1024,
};
