import crypto from 'node:crypto';
import type { Request, Response, Router } from 'express';
import { Router as createRouter } from 'express';
import { OAUTH_ENV, SESSION_TTL_MS } from './env.js';
import { db } from './db.js';
import { createSession, findUserByEmail, registerUser, sessionCookie, sessionUser, SESSION_COOKIE_NAME } from './auth.js';
import { newId, randomToken } from './crypto.js';
import { clientIp, fail, nowIso, rateLimit } from './util.js';
import { getSetting } from './db.js';

export type OAuthProviderId = 'google' | 'github' | 'microsoft' | 'apple';

interface OAuthProfile {
  providerUserId: string;
  email: string;
  name?: string;
  avatar?: string;
}

interface OAuthProviderDef {
  id: OAuthProviderId;
  label: string;
  scopes: string;
  configured: () => boolean;
  authorizeUrl: (state: string, redirectUri: string) => string;
  exchange: (code: string, redirectUri: string) => Promise<{ accessToken: string; scope?: string }>;
  profile: (accessToken: string) => Promise<OAuthProfile>;
}

function baseUrl(req: Request): string {
  const proto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() || req.protocol || 'http';
  const host = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() || req.get('host');
  return `${proto}://${host}`;
}

async function readJson<T>(response: Response | globalThis.Response): Promise<T> {
  const text = await response.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Unexpected OAuth response: ${text.slice(0, 200)}`);
  }
}

/** Apple requires a client secret JWT signed with the developer's ES256 private key. */
function appleClientSecret(): string | null {
  const teamId = process.env.APPLE_TEAM_ID;
  const keyId = process.env.APPLE_KEY_ID;
  const privateKey = process.env.APPLE_PRIVATE_KEY?.replace(/\\n/g, '\n');
  if (!teamId || !keyId || !privateKey || !OAUTH_ENV.apple.clientId) return null;
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: keyId })).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({ iss: teamId, iat: now, exp: now + 3600, aud: 'https://appleid.apple.com', sub: OAUTH_ENV.apple.clientId }),
  ).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${signingInput}.${signature}`;
}

const PROVIDERS: Record<OAuthProviderId, OAuthProviderDef> = {
  google: {
    id: 'google',
    label: 'Google',
    scopes: 'openid email profile',
    configured: () => Boolean(OAUTH_ENV.google.clientId && OAUTH_ENV.google.clientSecret),
    authorizeUrl: (state, redirectUri) =>
      `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
        client_id: OAUTH_ENV.google.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid email profile',
        state,
        access_type: 'offline',
        prompt: 'select_account',
      })}`,
    exchange: async (code, redirectUri) => {
      const response = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: OAUTH_ENV.google.clientId,
          client_secret: OAUTH_ENV.google.clientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }),
      });
      if (!response.ok) throw new Error(`Google token exchange failed (${response.status})`);
      const data = await readJson<{ access_token?: string; scope?: string }>(response);
      if (!data.access_token) throw new Error('Google did not return an access token');
      return { accessToken: data.access_token, scope: data.scope };
    },
    profile: async (accessToken) => {
      const response = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!response.ok) throw new Error(`Google profile request failed (${response.status})`);
      const data = await readJson<{ sub: string; email?: string; name?: string; picture?: string }>(response);
      if (!data.email) throw new Error('Google account did not expose an email address');
      return { providerUserId: data.sub, email: data.email, name: data.name, avatar: data.picture };
    },
  },
  github: {
    id: 'github',
    label: 'GitHub',
    scopes: 'read:user user:email',
    configured: () => Boolean(OAUTH_ENV.github.clientId && OAUTH_ENV.github.clientSecret),
    authorizeUrl: (state, redirectUri) =>
      `https://github.com/login/oauth/authorize?${new URLSearchParams({
        client_id: OAUTH_ENV.github.clientId,
        redirect_uri: redirectUri,
        scope: 'read:user user:email',
        state,
      })}`,
    exchange: async (code, redirectUri) => {
      const response = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          code,
          client_id: OAUTH_ENV.github.clientId,
          client_secret: OAUTH_ENV.github.clientSecret,
          redirect_uri: redirectUri,
        }),
      });
      if (!response.ok) throw new Error(`GitHub token exchange failed (${response.status})`);
      const data = await readJson<{ access_token?: string; scope?: string; error_description?: string }>(response);
      if (!data.access_token) throw new Error(data.error_description || 'GitHub did not return an access token');
      return { accessToken: data.access_token, scope: data.scope };
    },
    profile: async (accessToken) => {
      const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json', 'User-Agent': 'nova-ai-studio' };
      const response = await fetch('https://api.github.com/user', { headers });
      if (!response.ok) throw new Error(`GitHub profile request failed (${response.status})`);
      const data = await readJson<{ id: number; login: string; email?: string | null; name?: string | null; avatar_url?: string }>(response);
      let email = data.email ?? null;
      if (!email) {
        const emailsResponse = await fetch('https://api.github.com/user/emails', { headers });
        if (emailsResponse.ok) {
          const emails = await readJson<Array<{ email: string; primary: boolean; verified: boolean }>>(emailsResponse);
          email = emails.find((entry) => entry.primary && entry.verified)?.email ?? emails[0]?.email ?? null;
        }
      }
      if (!email) throw new Error('GitHub account has no accessible email address');
      return { providerUserId: String(data.id), email, name: data.name ?? data.login, avatar: data.avatar_url };
    },
  },
  microsoft: {
    id: 'microsoft',
    label: 'Microsoft',
    scopes: 'openid profile email User.Read',
    configured: () => Boolean(OAUTH_ENV.microsoft.clientId && OAUTH_ENV.microsoft.clientSecret),
    authorizeUrl: (state, redirectUri) =>
      `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?${new URLSearchParams({
        client_id: OAUTH_ENV.microsoft.clientId,
        response_type: 'code',
        redirect_uri: redirectUri,
        response_mode: 'query',
        scope: 'openid profile email User.Read',
        state,
      })}`,
    exchange: async (code, redirectUri) => {
      const response = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: OAUTH_ENV.microsoft.clientId,
          client_secret: OAUTH_ENV.microsoft.clientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }),
      });
      if (!response.ok) throw new Error(`Microsoft token exchange failed (${response.status})`);
      const data = await readJson<{ access_token?: string; scope?: string }>(response);
      if (!data.access_token) throw new Error('Microsoft did not return an access token');
      return { accessToken: data.access_token, scope: data.scope };
    },
    profile: async (accessToken) => {
      const response = await fetch('https://graph.microsoft.com/oidc/userinfo', { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!response.ok) throw new Error(`Microsoft profile request failed (${response.status})`);
      const data = await readJson<{ sub: string; email?: string; preferred_username?: string; name?: string; picture?: string }>(response);
      const email = data.email ?? data.preferred_username;
      if (!email) throw new Error('Microsoft account did not expose an email address');
      return { providerUserId: data.sub, email, name: data.name, avatar: data.picture };
    },
  },
  apple: {
    id: 'apple',
    label: 'Apple',
    scopes: 'name email',
    configured: () => Boolean(OAUTH_ENV.apple.clientId && appleClientSecret()),
    authorizeUrl: (state, redirectUri) =>
      `https://appleid.apple.com/auth/authorize?${new URLSearchParams({
        client_id: OAUTH_ENV.apple.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        response_mode: 'form_post',
        scope: 'name email',
        state,
      })}`,
    exchange: async (code, redirectUri) => {
      const clientSecret = appleClientSecret();
      if (!clientSecret) throw new Error('Apple sign-in is not configured');
      const response = await fetch('https://appleid.apple.com/auth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: OAUTH_ENV.apple.clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }),
      });
      if (!response.ok) throw new Error(`Apple token exchange failed (${response.status})`);
      const data = await readJson<{ access_token?: string; id_token?: string }>(response);
      if (!data.id_token) throw new Error('Apple did not return an identity token');
      return { accessToken: data.id_token };
    },
    profile: async (idToken) => {
      const [, payload] = idToken.split('.');
      if (!payload) throw new Error('Invalid Apple identity token');
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub: string; email?: string };
      if (!claims.email) throw new Error('Apple account did not expose an email address');
      return { providerUserId: claims.sub, email: claims.email };
    },
  },
};

export function oauthAvailability(): Record<OAuthProviderId, { configured: boolean; label: string }> {
  const result = {} as Record<OAuthProviderId, { configured: boolean; label: string }>;
  for (const provider of Object.values(PROVIDERS)) {
    result[provider.id] = { configured: provider.configured(), label: provider.label };
  }
  return result;
}

const STATE_COOKIE = 'nova_oauth_state';

function sanitizeUsername(value: string): string {
  const base = value
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '')
    .slice(0, 24);
  return base.length >= 3 ? base : `user${Math.floor(Math.random() * 900000 + 100000)}`;
}

function uniqueUsername(candidate: string): string {
  let username = sanitizeUsername(candidate);
  let attempt = 1;
  while (db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(username)) {
    attempt += 1;
    username = `${sanitizeUsername(candidate).slice(0, 20)}${attempt}`;
  }
  return username;
}

/**
 * Resolves an OAuth identity to a local account: existing link, then matching email,
 * then a new account. The very first account on a fresh platform still becomes owner
 * through the same atomic registration path used by email sign-up.
 */
function upsertOAuthUser(provider: OAuthProviderId, profile: OAuthProfile) {
  const link = db
    .prepare('SELECT user_id FROM oauth_accounts WHERE provider = ? AND provider_user_id = ?')
    .get(provider, profile.providerUserId) as { user_id: string } | undefined;
  if (link) {
    const user = db.prepare('SELECT id, email, username, avatar_url, role, locale, theme, created_at FROM users WHERE id = ?').get(link.user_id);
    if (user) return user as { id: string };
  }
  const existing = findUserByEmail(profile.email);
  if (existing) {
    db.prepare('INSERT INTO oauth_accounts (id, user_id, provider, provider_user_id, created_at) VALUES (?, ?, ?, ?, ?)').run(
      newId('oau'),
      existing.id,
      provider,
      profile.providerUserId,
      nowIso(),
    );
    return existing;
  }
  const registration = registerUser({
    email: profile.email,
    username: uniqueUsername(profile.name ?? profile.email.split('@')[0]),
    password: randomToken(24),
  });
  if (!registration.ok) throw new Error(registration.message);
  db.prepare('INSERT INTO oauth_accounts (id, user_id, provider, provider_user_id, created_at) VALUES (?, ?, ?, ?, ?)').run(
    newId('oau'),
    registration.user.id,
    provider,
    profile.providerUserId,
    nowIso(),
  );
  if (profile.avatar) {
    db.prepare('UPDATE users SET avatar_url = ? WHERE id = ?').run(profile.avatar, registration.user.id);
  }
  return registration.user;
}

export const oauthRouter = createRouter();

oauthRouter.get('/:provider/start', (req, res) => {
  const provider = PROVIDERS[req.params.provider as OAuthProviderId];
  if (!provider) fail(404, 'Unknown sign-in provider', 'unknown_provider');
  if (!provider.configured()) {
    fail(
      503,
      `${provider.label} sign-in is not configured. An administrator must add ${provider.label} OAuth credentials.`,
      'provider_not_configured',
    );
  }
  rateLimit(`oauth:${clientIp(req)}`, 30, 60_000);
  const nonce = randomToken(16);
  const state = `${provider.id}.${nonce}`;
  const redirectUri = `${baseUrl(req)}/api/auth/oauth/${provider.id}/callback`;
  res.setHeader(
    'Set-Cookie',
    `${STATE_COOKIE}=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`,
  );
  res.redirect(provider.authorizeUrl(state, redirectUri));
});

oauthRouter.get('/:provider/callback', async (req, res) => {
  const provider = PROVIDERS[req.params.provider as OAuthProviderId];
  if (!provider) {
    res.redirect('/?oauth=unknown_provider');
    return;
  }
  const cookieHeader = req.headers.cookie ?? '';
  const stateCookie = new RegExp(`${STATE_COOKIE}=([^;]+)`).exec(cookieHeader)?.[1];
  const state = String(req.query.state ?? '');
  if (!stateCookie || stateCookie !== state || !state.startsWith(`${provider.id}.`)) {
    res.redirect('/?oauth=invalid_state');
    return;
  }
  const code = String(req.query.code ?? '');
  if (!code) {
    res.redirect('/?oauth=denied');
    return;
  }
  try {
    const redirectUri = `${baseUrl(req)}/api/auth/oauth/${provider.id}/callback`;
    const tokens = await provider.exchange(code, redirectUri);
    const profile = await provider.profile(tokens.accessToken);
    const user = upsertOAuthUser(provider.id, profile);
    const session = createSession(user.id, req.headers['user-agent']);
    res.setHeader('Set-Cookie', [sessionCookie(session.token, session.expiresAt), `${STATE_COOKIE}=; Path=/; Max-Age=0`]);
    res.redirect('/?oauth=success');
  } catch (err) {
    console.error('[nova] oauth callback failed', err);
    res.redirect(`/?oauth=error&message=${encodeURIComponent(err instanceof Error ? err.message : 'unknown error')}`);
  }
});

export function currentUserFromCookie(req: Request) {
  const cookieHeader = req.headers.cookie ?? '';
  const token = new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`).exec(cookieHeader)?.[1];
  return sessionUser(token ? decodeURIComponent(token) : undefined);
}

export const oauthSessionTtl = SESSION_TTL_MS;
export const registrationEnabled = () => getSetting('registration_enabled', 'true') === 'true';
