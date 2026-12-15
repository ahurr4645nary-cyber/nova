import type { NextFunction, Request, Response } from 'express';
import { db, logError } from './db.js';
import { hashPassword, newId, randomToken, sha256, verifyPassword } from './crypto.js';
import { OWNER_EMAIL, SESSION_COOKIE, SESSION_TTL_MS } from './env.js';

export type Role = 'owner' | 'admin' | 'user';

export interface AuthUser {
  id: string;
  email: string;
  username: string;
  avatar_url: string | null;
  role: Role;
  locale: 'en' | 'ar';
  theme: 'dark' | 'light';
  created_at: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
      sessionId?: string;
    }
  }
}

const USER_COLUMNS = 'id, email, username, avatar_url, role, locale, theme, created_at';

export function findUserById(id: string): AuthUser | undefined {
  return db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).get(id) as AuthUser | undefined;
}

export function findUserByEmail(email: string): (AuthUser & { password_hash: string | null }) | undefined {
  return db.prepare(`SELECT ${USER_COLUMNS}, password_hash FROM users WHERE email = ? COLLATE NOCASE`).get(email) as
    | (AuthUser & { password_hash: string | null })
    | undefined;
}

export function findUserByUsername(username: string): (AuthUser & { password_hash: string | null }) | undefined {
  return db.prepare(`SELECT ${USER_COLUMNS}, password_hash FROM users WHERE username = ? COLLATE NOCASE`).get(username) as
    | (AuthUser & { password_hash: string | null })
    | undefined;
}

export function countUsers(): number {
  return (db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c;
}

export interface RegisterInput {
  email: string;
  username: string;
  password: string;
  locale?: 'en' | 'ar';
}

export type RegisterResult =
  | { ok: true; user: AuthUser; isFirstOwner: boolean }
  | { ok: false; code: 'email_taken' | 'username_taken' | 'weak_password' | 'invalid_input'; message: string };

/**
 * Registration is the only place owner privileges are granted. The whole check-and-insert
 * runs inside a single IMMEDIATE transaction so concurrent registrations cannot both become
 * the initial owner, and a partial unique index on role='owner' backs it up at the DB level.
 */
export function registerUser(input: RegisterInput): RegisterResult {
  const email = input.email.trim().toLowerCase();
  const username = input.username.trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { ok: false, code: 'invalid_input', message: 'Enter a valid email address' };
  if (username.length < 3 || username.length > 32) return { ok: false, code: 'invalid_input', message: 'Username must be 3-32 characters' };
  if (!/^[a-zA-Z0-9_.-]+$/.test(username)) return { ok: false, code: 'invalid_input', message: 'Username may only contain letters, numbers, dot, dash and underscore' };
  if (input.password.length < 8) return { ok: false, code: 'weak_password', message: 'Password must be at least 8 characters' };

  const passwordHash = hashPassword(input.password);
  const now = new Date().toISOString();

  try {
    const tx = db.transaction((): RegisterResult => {
      const existingEmail = db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE').get(email);
      if (existingEmail) return { ok: false, code: 'email_taken', message: 'An account with this email already exists' };
      const existingUsername = db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(username);
      if (existingUsername) return { ok: false, code: 'username_taken', message: 'This username is already taken' };

      const ownerExists = db.prepare("SELECT 1 AS x FROM users WHERE role = 'owner' LIMIT 1").get();
      const allowedOwnerEmail = !OWNER_EMAIL || email === OWNER_EMAIL;
      const role: Role = !ownerExists && allowedOwnerEmail ? 'owner' : 'user';
      const id = newId('usr');
      db.prepare(
        'INSERT INTO users (id, email, username, password_hash, role, locale, theme, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(id, email, username, passwordHash, role, input.locale ?? 'en', 'dark', now, now);
      const user = findUserById(id);
      if (!user) throw new Error('user creation failed');
      return { ok: true, user, isFirstOwner: role === 'owner' };
    });
    return tx.immediate();
  } catch (err) {
    logError('auth.register', err instanceof Error ? err.message : String(err));
    if (err instanceof Error && /UNIQUE constraint failed: users.role|users_single_owner/.test(err.message)) {
      return { ok: false, code: 'email_taken', message: 'Registration conflict, please retry' };
    }
    throw err;
  }
}

export function authenticate(emailOrUsername: string, password: string): AuthUser | null {
  const identifier = emailOrUsername.trim();
  const record = identifier.includes('@') ? findUserByEmail(identifier) : findUserByUsername(identifier);
  if (!record) return null;
  if (!verifyPassword(password, record.password_hash)) return null;
  const { password_hash: _ignored, ...user } = record;
  void _ignored;
  return user as AuthUser;
}

export function createSession(userId: string, userAgent?: string): { token: string; expiresAt: string } {
  const token = randomToken(32);
  const id = newId('ses');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  db.prepare('INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    userId,
    sha256(token),
    now.toISOString(),
    expiresAt,
    userAgent?.slice(0, 300) ?? null,
  );
  return { token, expiresAt };
}

export function destroySession(token: string): void {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

export function sessionUser(token: string | undefined): { user: AuthUser; sessionId: string } | null {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT s.id AS session_id, s.expires_at, ${USER_COLUMNS.split(', ')
        .map((c) => `u.${c.trim()}`)
        .join(', ')} FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
    )
    .get(sha256(token)) as (AuthUser & { session_id: string; expires_at: string }) | undefined;
  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(row.session_id);
    return null;
  }
  const { session_id, expires_at: _expires, ...user } = row;
  void _expires;
  return { user: user as AuthUser, sessionId: session_id };
}

function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return undefined;
}

export function sessionCookie(token: string, expiresAt: string): string {
  const attrs = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Expires=${new Date(expiresAt).toUTCString()}`,
  ];
  if (process.env.NODE_ENV === 'production') attrs.push('Secure');
  return attrs.join('; ');
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

/** Attaches req.user when a valid session cookie is present. Never rejects. */
export function attachUser(req: Request, _res: Response, next: NextFunction): void {
  const token = readCookie(req, SESSION_COOKIE);
  const found = sessionUser(token);
  if (found) {
    req.user = found.user;
    req.sessionId = found.sessionId;
  }
  next();
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required', code: 'unauthenticated' });
    return;
  }
  next();
}

export function isAdmin(user: AuthUser | undefined): boolean {
  return user?.role === 'owner' || user?.role === 'admin';
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required', code: 'unauthenticated' });
    return;
  }
  if (!isAdmin(req.user)) {
    res.status(403).json({ error: 'Administrator access required', code: 'forbidden' });
    return;
  }
  next();
}

export function updatePassword(userId: string, newPassword: string): void {
  db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(hashPassword(newPassword), new Date().toISOString(), userId);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != COALESCE(?, id)').run(userId, null);
}

export function verifyUserPassword(userId: string, password: string): boolean {
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId) as { password_hash: string | null } | undefined;
  return verifyPassword(password, row?.password_hash);
}
