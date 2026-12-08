import { Router } from 'express';
import { z } from 'zod';
import { db, getSetting, publicSettings } from '../db.js';
import {
  authenticate,
  clearSessionCookie,
  countUsers,
  createSession,
  destroySession,
  findUserById,
  findUserByEmail,
  findUserByUsername,
  registerUser,
  requireAuth,
  sessionCookie,
  updatePassword,
  verifyUserPassword,
} from '../auth.js';
import { asyncRoute, clientIp, rateLimit, fail, nowIso } from '../util.js';
import { oauthAvailability } from '../oauth.js';

export const authRouter = Router();

const registerSchema = z.object({
  email: z.string().min(3).max(200),
  username: z.string().min(3).max(32),
  password: z.string().min(8).max(200),
  locale: z.enum(['en', 'ar']).optional(),
});

authRouter.post(
  '/register',
  asyncRoute(async (req, res) => {
    rateLimit(`register:${clientIp(req)}`, 10, 60_000);
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) fail(400, parsed.error.issues[0]?.message ?? 'Invalid registration input', 'invalid_input');
    if (countUsers() > 0 && getSetting('registration_enabled', 'true') !== 'true') {
      fail(403, 'Registration is currently disabled by the administrator', 'registration_disabled');
    }
    const result = registerUser(parsed.data);
    if (!result.ok) fail(400, result.message, result.code);
    const session = createSession(result.user.id, req.headers['user-agent']);
    res.setHeader('Set-Cookie', sessionCookie(session.token, session.expiresAt));
    res.status(201).json({ user: result.user, isFirstOwner: result.isFirstOwner, settings: publicSettings() });
  }),
);

const loginSchema = z.object({ identifier: z.string().min(1).max(200), password: z.string().min(1).max(200) });

authRouter.post(
  '/login',
  asyncRoute(async (req, res) => {
    const ip = clientIp(req);
    rateLimit(`login:${ip}`, 20, 60_000);
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) fail(400, 'Email/username and password are required', 'invalid_input');
    const user = authenticate(parsed.data.identifier, parsed.data.password);
    if (!user) fail(401, 'Incorrect email/username or password', 'invalid_credentials');
    const session = createSession(user.id, req.headers['user-agent']);
    res.setHeader('Set-Cookie', sessionCookie(session.token, session.expiresAt));
    res.json({ user, settings: publicSettings() });
  }),
);

authRouter.post(
  '/logout',
  asyncRoute(async (req, res) => {
    const cookie = req.headers.cookie ?? '';
    const match = /nova_session=([^;]+)/.exec(cookie);
    if (match) destroySession(decodeURIComponent(match[1]));
    res.setHeader('Set-Cookie', clearSessionCookie());
    res.json({ ok: true });
  }),
);

authRouter.get(
  '/me',
  asyncRoute(async (req, res) => {
    if (!req.user) {
      res.json({ user: null, settings: publicSettings(), providers: oauthAvailability(), userCount: countUsers() });
      return;
    }
    const connections = db
      .prepare('SELECT provider, provider_user_id, created_at FROM oauth_accounts WHERE user_id = ?')
      .all(req.user.id) as Array<{ provider: string; provider_user_id: string; created_at: string }>;
    const hasPassword = Boolean(
      (db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id) as { password_hash: string | null }).password_hash,
    );
    res.json({
      user: req.user,
      settings: publicSettings(),
      providers: oauthAvailability(),
      connections,
      hasPassword,
      userCount: countUsers(),
    });
  }),
);

const profileSchema = z.object({
  username: z.string().min(3).max(32).optional(),
  avatarUrl: z.string().max(2000).optional(),
  locale: z.enum(['en', 'ar']).optional(),
  theme: z.enum(['dark', 'light']).optional(),
});

authRouter.patch(
  '/profile',
  requireAuth,
  asyncRoute(async (req, res) => {
    const parsed = profileSchema.safeParse(req.body);
    if (!parsed.success) fail(400, parsed.error.issues[0]?.message ?? 'Invalid profile data', 'invalid_input');
    const user = req.user!;
    const updates: string[] = [];
    const values: unknown[] = [];
    if (parsed.data.username && parsed.data.username !== user.username) {
      if (!/^[a-zA-Z0-9_.-]+$/.test(parsed.data.username)) fail(400, 'Username may only contain letters, numbers, dot, dash and underscore', 'invalid_input');
      const clash = findUserByUsername(parsed.data.username);
      if (clash && clash.id !== user.id) fail(409, 'This username is already taken', 'username_taken');
      updates.push('username = ?');
      values.push(parsed.data.username);
    }
    if (parsed.data.avatarUrl !== undefined) {
      updates.push('avatar_url = ?');
      values.push(parsed.data.avatarUrl.trim().slice(0, 2000) || null);
    }
    if (parsed.data.locale) {
      updates.push('locale = ?');
      values.push(parsed.data.locale);
    }
    if (parsed.data.theme) {
      updates.push('theme = ?');
      values.push(parsed.data.theme);
    }
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      values.push(nowIso());
      db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...values, user.id);
    }
    res.json({ user: findUserById(user.id) });
  }),
);

const passwordSchema = z.object({ currentPassword: z.string().max(200).optional(), newPassword: z.string().min(8).max(200) });

authRouter.post(
  '/password',
  requireAuth,
  asyncRoute(async (req, res) => {
    rateLimit(`password:${req.user!.id}`, 10, 60_000);
    const parsed = passwordSchema.safeParse(req.body);
    if (!parsed.success) fail(400, 'New password must be at least 8 characters', 'invalid_input');
    const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user!.id) as { password_hash: string | null };
    if (row.password_hash) {
      if (!parsed.data.currentPassword || !verifyUserPassword(req.user!.id, parsed.data.currentPassword)) {
        fail(401, 'Current password is incorrect', 'invalid_credentials');
      }
    }
    updatePassword(req.user!.id, parsed.data.newPassword);
    res.json({ ok: true });
  }),
);

authRouter.post(
  '/email',
  requireAuth,
  asyncRoute(async (req, res) => {
    const schema = z.object({ email: z.string().min(3).max(200), password: z.string().min(1).max(200) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) fail(400, 'Email and password are required', 'invalid_input');
    if (!verifyUserPassword(req.user!.id, parsed.data.password)) fail(401, 'Password is incorrect', 'invalid_credentials');
    const email = parsed.data.email.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(400, 'Enter a valid email address', 'invalid_input');
    const clash = findUserByEmail(email);
    if (clash && clash.id !== req.user!.id) fail(409, 'That email is already in use', 'email_taken');
    db.prepare('UPDATE users SET email = ?, updated_at = ? WHERE id = ?').run(email, nowIso(), req.user!.id);
    res.json({ user: findUserById(req.user!.id) });
  }),
);
