/**
 * Regression tests for the AI provider/model activation rules (Phase 0).
 *
 * These run against a real server process on a random port with an isolated
 * temporary database and a local mock OpenAI-compatible provider, so the admin
 * queries, GET /api/models and the chat send path are all exercised together.
 *
 * Covered scenarios:
 *  1. disabled provider + enabled model -> hidden + refused
 *  2. enabled provider + disabled model -> hidden + refused
 *  3. enabled provider + enabled model -> listed + chat works
 *  4. successful Run Test while provider disabled -> stays disabled, still hidden
 *  5. successful Run Test while enabled -> never enables a disabled model
 *  6. activation state consistent across admin overview, /api/models and a reload
 *  7. provider OFF then ON persists and immediately affects availability
 *  8. multiple providers are independent (disabling one keeps the other usable)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface ApiResult {
  status: number;
  json: any;
  text: string;
  cookie: string | null;
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-activation-'));
const PORT = 20000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;

let server: ChildProcess | null = null;
let mockServer: http.Server | null = null;
let mockUrl = '';
let cookie = '';

let providerA = '';
let providerB = '';
let modelA = '';
let modelB = '';

async function api(pathname: string, options: { method?: string; body?: unknown } = {}): Promise<ApiResult> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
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

function startMockProvider(): Promise<string> {
  return new Promise((resolve, reject) => {
    const mock = http.createServer((req, res) => {
      const url = req.url ?? '';
      if (req.method === 'GET' && url.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] }));
        return;
      }
      if (req.method === 'POST' && url.endsWith('/chat/completions')) {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello from the mock provider.' } }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    mockServer = mock;
    mock.on('error', reject);
    mock.listen(0, '127.0.0.1', () => {
      const address = mock.address();
      if (!address || typeof address === 'string') return reject(new Error('mock provider failed to bind'));
      resolve(`http://127.0.0.1:${address.port}/v1`);
    });
  });
}

async function waitForHealth() {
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

async function setProvider(id: string, enabled: boolean) {
  const res = await api(`/api/admin/providers/${id}`, { method: 'PATCH', body: { enabled } });
  assert.equal(res.status, 200, res.text);
  return res.json;
}

async function setModel(id: string, enabled: boolean) {
  const res = await api(`/api/admin/models/${id}`, { method: 'PATCH', body: { enabled } });
  assert.equal(res.status, 200, res.text);
  return res.json;
}

async function listModels() {
  const res = await api('/api/models');
  assert.equal(res.status, 200, res.text);
  return res.json as { models: Array<{ ref: string; modelId: string }>; state: { reason: string } };
}

async function sendChat(modelRef: string) {
  return api('/api/chat/send', {
    method: 'POST',
    body: {
      conversationId: null,
      modelRef,
      content: 'Say hello',
      clientRequestId: `req-${Math.random().toString(36).slice(2, 12)}`,
    },
  });
}

before(async () => {
  mockUrl = await startMockProvider();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'test',
    DATA_DIR: path.join(tmpRoot, 'data'),
    DB_FILE: path.join(tmpRoot, 'data', 'test.db'),
    CLIENT_DIR: path.join(tmpRoot, 'client-dist'),
    APP_SECRET: 'test-secret-value-0123456789abcdef',
    PORT: String(PORT),
    MAX_UPLOAD_BYTES: String(1024 * 1024),
  };
  server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout?.on('data', () => undefined);
  server.stderr?.on('data', (chunk: Buffer) => {
    const line = chunk.toString();
    if (/Error|error:/.test(line)) process.stderr.write(`[server] ${line}`);
  });
  await waitForHealth();

  const owner = await api('/api/auth/register', {
    method: 'POST',
    body: { email: 'owner@example.com', username: 'owner', password: 'ownerpass123' },
  });
  assert.equal(owner.status, 201, owner.text);
  cookie = owner.cookie ?? '';
  assert.ok(cookie.startsWith('nova_session='));

  const mkProvider = async (name: string) => {
    const res = await api('/api/admin/providers', {
      method: 'POST',
      body: { kind: 'openai_compatible', name, baseUrl: mockUrl, apiKey: `key-${name}` },
    });
    assert.equal(res.status, 201, res.text);
    return res.json.provider.id as string;
  };
  const mkModel = async (pid: string, modelId: string, displayName: string) => {
    const res = await api(`/api/admin/providers/${pid}/models`, {
      method: 'POST',
      body: { modelId, displayName, contextWindow: 32000, maxOutput: 2048 },
    });
    assert.equal(res.status, 201, res.text);
    return res.json.model.id as string;
  };

  providerA = await mkProvider('Provider A');
  providerB = await mkProvider('Provider B');
  modelA = await mkModel(providerA, 'mock-chat-a', 'Mock Model A');
  modelB = await mkModel(providerB, 'mock-chat-b', 'Mock Model B');
});

after(async () => {
  server?.kill();
  mockServer?.close();
  await new Promise((resolve) => setTimeout(resolve, 100));
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('1. disabled provider + enabled model is hidden and refused by chat', async () => {
  await setProvider(providerA, false);
  await setProvider(providerB, false);
  await setModel(modelA, true);
  await setModel(modelB, false);

  const list = await listModels();
  assert.equal(list.models.length, 0, 'model under a disabled provider must not be listed');
  assert.equal(list.state.reason, 'no_enabled_providers');

  const chat = await sendChat(modelA);
  assert.equal(chat.status, 409, chat.text);
  assert.equal(chat.json.code, 'provider_disabled');
});

test('2. enabled provider + disabled model is hidden and refused by chat', async () => {
  await setProvider(providerA, true);
  await setModel(modelA, false);

  const list = await listModels();
  assert.equal(list.models.length, 0, 'disabled model must not be listed');
  assert.equal(list.state.reason, 'no_enabled_models');

  const chat = await sendChat(modelA);
  assert.equal(chat.status, 409, chat.text);
  assert.equal(chat.json.code, 'model_disabled');
});

test('3. enabled provider + enabled model is listed and chat succeeds', async () => {
  await setProvider(providerA, true);
  await setModel(modelA, true);

  const list = await listModels();
  assert.equal(list.state.reason, 'ok');
  assert.ok(list.models.some((m) => m.ref === modelA), 'enabled model must be listed');

  const chat = await sendChat(modelA);
  assert.equal(chat.status, 200, chat.text);
  assert.match(chat.text, /Hello from the mock provider/);
});

test('4. a successful Run Test never re-enables a disabled provider', async () => {
  await setProvider(providerA, false);

  const tested = await api(`/api/admin/providers/${providerA}/test`, { method: 'POST' });
  assert.equal(tested.status, 200, tested.text);
  assert.equal(tested.json.ok, true);
  assert.equal(tested.json.connection.reachable, true);
  assert.equal(tested.json.activation.providerEnabled, false, 'test must not change activation');
  assert.equal(tested.json.activation.availableForChat, false);

  const list = await listModels();
  assert.equal(list.models.length, 0);
  assert.equal(list.state.reason, 'no_enabled_providers');

  const chat = await sendChat(modelA);
  assert.equal(chat.status, 409);
  assert.equal(chat.json.code, 'provider_disabled');
});

test('5. Run Test leaves model activation untouched', async () => {
  await setProvider(providerA, true);
  await setModel(modelA, false);

  const tested = await api(`/api/admin/providers/${providerA}/test`, { method: 'POST' });
  assert.equal(tested.status, 200, tested.text);
  assert.equal(tested.json.ok, true);
  assert.equal(tested.json.activation.providerEnabled, true);
  assert.equal(tested.json.activation.enabledModels, 0, 'disabled model must stay disabled');
  assert.equal(tested.json.activation.availableForChat, false);

  const list = await listModels();
  assert.equal(list.models.length, 0);
  assert.equal(list.state.reason, 'no_enabled_models');
});

test('6. admin overview, /api/models and the database agree after reload', async () => {
  await setProvider(providerA, true);
  await setModel(modelA, true);

  const first = await api('/api/admin/overview');
  assert.equal(first.status, 200, first.text);
  const row = first.json.models.find((m: any) => m.id === modelA);
  assert.equal(row.available, true);
  assert.equal(row.provider_enabled, true);
  assert.equal(first.json.availability.counts.availableModels >= 1, true);

  // Simulate a page reload: two independent requests must return the same state.
  const again = await api('/api/admin/overview');
  const list = await listModels();
  assert.equal(again.json.availability.counts.availableModels, first.json.availability.counts.availableModels);
  assert.ok(list.models.some((m) => m.ref === modelA));

  await setProvider(providerA, false);
  const afterOff = await api('/api/admin/overview');
  const offRow = afterOff.json.models.find((m: any) => m.id === modelA);
  assert.equal(offRow.available, false);
  assert.equal(offRow.blocked_by, 'provider_disabled');
  assert.equal(offRow.provider_enabled, false);
});

test('7. toggling a provider OFF and ON persists and affects availability immediately', async () => {
  await setProvider(providerA, false);
  assert.equal((await listModels()).models.length, 0);

  const on = await setProvider(providerA, true);
  assert.equal(on.provider.enabled, true);
  const list = await listModels();
  assert.ok(list.models.some((m) => m.ref === modelA));
});

test('8. disabling one provider does not affect another provider', async () => {
  await setProvider(providerA, true);
  await setModel(modelA, true);
  await setProvider(providerB, true);
  await setModel(modelB, true);

  const both = await listModels();
  assert.ok(both.models.some((m) => m.ref === modelA));
  assert.ok(both.models.some((m) => m.ref === modelB));

  await setProvider(providerA, false);
  const onlyB = await listModels();
  assert.ok(!onlyB.models.some((m) => m.ref === modelA), 'disabled provider model hidden');
  assert.ok(onlyB.models.some((m) => m.ref === modelB), 'other provider model stays available');
  assert.equal(onlyB.state.reason, 'ok');

  const chatB = await sendChat(modelB);
  assert.equal(chatB.status, 200, chatB.text);
});
