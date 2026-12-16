/**
 * Regression tests for the server-side owner bootstrap allow-list.
 *
 * Spawns the real server with OWNER_EMAIL configured and an isolated temporary
 * database, then verifies:
 *  1. an unlisted email registering before the owner gets the regular user role
 *  2. only the allow-listed email becomes the initial owner
 *  3. a regular user cannot escalate themselves to owner
 *  4. the owner role persists across logout/login and across a server restart
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface ApiResult {
  status: number;
  json: any;
  text: string;
  cookie: string | null;
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-owner-'));
const PORT = 30000 + Math.floor(Math.random() * 5000);
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER_EMAIL = 'owner@example.test';

let server: ChildProcess | null = null;
let intruderCookie = '';
let intruderId = '';
let ownerCookie = '';

function serverEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NODE_ENV: 'test',
    DATA_DIR: path.join(tmpRoot, 'data'),
    DB_FILE: path.join(tmpRoot, 'data', 'test.db'),
    CLIENT_DIR: path.join(tmpRoot, 'client-dist'),
    APP_SECRET: 'test-secret-value-0123456789abcdef',
    PORT: String(PORT),
    OWNER_EMAIL,
  };
}

async function api(
  pathname: string,
  options: { method?: string; body?: unknown; cookie?: string } = {},
): Promise<ApiResult> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.cookie) headers.Cookie = options.cookie;
  const response = await fetch(`${BASE}${pathname}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  return { status: response.status, json, text, cookie: setCookies.length > 0 ? setCookies[0].split(';')[0] : null };
}

async function waitForHealth(): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch {
      /* server still starting */
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('server did not become healthy in time');
}

async function startServer(): Promise<void> {
  server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: process.cwd(),
    env: serverEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout?.on('data', () => undefined);
  server.stderr?.on('data', (chunk: Buffer) => {
    const line = chunk.toString();
    if (/Error|error:/.test(line)) process.stderr.write(`[server] ${line}`);
  });
  await waitForHealth();
}

async function stopServer(): Promise<void> {
  if (!server) return;
  const proc = server;
  server = null;
  await new Promise<void>((resolve) => {
    proc.once('exit', () => resolve());
    proc.kill();
    setTimeout(resolve, 2000).unref();
  });
}

before(async () => {
  await startServer();
});

after(async () => {
  await stopServer();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('only the allow-listed OWNER_EMAIL receives the owner role', async () => {
  const first = await api('/api/auth/register', {
    method: 'POST',
    body: { email: 'intruder@example.test', username: 'intruder', password: 'intruderpass123' },
  });
  assert.equal(first.status, 201, first.text);
  assert.equal(first.json.isFirstOwner, false, 'unlisted first registration must not become owner');
  assert.equal(first.json.user.role, 'user');
  intruderCookie = first.cookie ?? '';
  intruderId = first.json.user.id;
  assert.ok(intruderCookie.startsWith('nova_session='));

  const second = await api('/api/auth/register', {
    method: 'POST',
    body: { email: 'member@example.test', username: 'member', password: 'memberpass123' },
  });
  assert.equal(second.status, 201, second.text);
  assert.equal(second.json.user.role, 'user');

  const owner = await api('/api/auth/register', {
    method: 'POST',
    body: { email: OWNER_EMAIL, username: 'owner', password: 'ownerpass123' },
  });
  assert.equal(owner.status, 201, owner.text);
  assert.equal(owner.json.isFirstOwner, true);
  assert.equal(owner.json.user.role, 'owner');
  ownerCookie = owner.cookie ?? '';
  assert.ok(ownerCookie.startsWith('nova_session='));

  const escalate = await api(`/api/admin/users/${intruderId}`, {
    method: 'PATCH',
    cookie: intruderCookie,
    body: { role: 'owner' },
  });
  assert.equal(escalate.status, 403, 'regular users must not promote themselves');

  const late = await api('/api/auth/register', {
    method: 'POST',
    body: { email: 'late@example.test', username: 'late', password: 'latepass123' },
  });
  assert.equal(late.status, 201, late.text);
  assert.equal(late.json.user.role, 'user', 'no second owner may be created');

  const overview = await api('/api/admin/overview', { cookie: ownerCookie });
  assert.equal(overview.status, 200, overview.text);
  assert.equal(overview.json.stats.users >= 4, true);
});

test('owner role persists across logout, login and server restart', async () => {
  const logout = await api('/api/auth/logout', { method: 'POST', cookie: ownerCookie, body: {} });
  assert.equal(logout.status, 200, logout.text);

  const login = await api('/api/auth/login', {
    method: 'POST',
    body: { identifier: OWNER_EMAIL, password: 'ownerpass123' },
  });
  assert.equal(login.status, 200, login.text);
  assert.equal(login.json.user.role, 'owner');

  await stopServer();
  await startServer();

  const relogin = await api('/api/auth/login', {
    method: 'POST',
    body: { identifier: OWNER_EMAIL, password: 'ownerpass123' },
  });
  assert.equal(relogin.status, 200, relogin.text);
  assert.equal(relogin.json.user.role, 'owner', 'owner role must survive server restart');
  assert.ok(relogin.cookie?.startsWith('nova_session='));

  const overview = await api('/api/admin/overview', { cookie: relogin.cookie ?? '' });
  assert.equal(overview.status, 200, overview.text);

  const users = await api('/api/admin/users?limit=50', { cookie: relogin.cookie ?? '' });
  assert.equal(users.status, 200, users.text);
  const ownerRow = users.json.users.find((u: any) => u.email === OWNER_EMAIL);
  assert.equal(ownerRow.role, 'owner');
  const intruderRow = users.json.users.find((u: any) => u.email === 'intruder@example.test');
  assert.equal(intruderRow.role, 'user');
});

test('anonymous /api/bootstrap includes user: null', async () => {
  const boot = await api('/api/bootstrap');
  assert.equal(boot.status, 200, boot.text);
  assert.equal('user' in boot.json, true, 'anonymous bootstrap must include user field');
  assert.equal(boot.json.user, null);
});
