/**
 * End-to-end API tests for NOVA AI STUDIO 2.0.
 *
 * These run against a real server process (spawned on a random port with an isolated
 * temporary database) and a local mock OpenAI-compatible provider, so the chat
 * pipeline, SSE contract, conversation persistence, ownership checks and the
 * owner/admin bootstrap are all exercised as they run in production.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface SseEvent {
  event: string;
  data: any;
}

interface ApiResult {
  status: number;
  json: any;
  text: string;
  cookie: string | null;
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-test-'));
const PORT = 18000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;

let server: ChildProcess | null = null;
let mockProvider: http.Server | null = null;
let mockProviderUrl = '';

let ownerCookie = '';
let otherCookie = '';
let providerId = '';
let mockModelRef = '';
let brokenModelRef = '';

function parseSse(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of text.split('\n\n')) {
    const lines = block.split('\n').filter((line) => line.trim().length > 0);
    if (lines.length === 0) continue;
    let event = 'message';
    let raw = '';
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) raw += line.slice(5).trim();
    }
    if (!raw) continue;
    try {
      events.push({ event, data: JSON.parse(raw) });
    } catch {
      events.push({ event, data: raw });
    }
  }
  return events;
}

async function api(pathname: string, options: { method?: string; body?: unknown; cookie?: string } = {}): Promise<ApiResult> {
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
  const cookie = setCookies.length > 0 ? setCookies[0].split(';')[0] : null;
  return { status: response.status, json, text, cookie };
}

async function waitForHealth(timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/api/health`);
      if (response.ok) return;
    } catch {
      /* not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('Server did not become ready in time');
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
        let raw = '';
        req.on('data', (chunk) => {
          raw += chunk;
        });
        req.on('end', () => {
          let model = '';
          try {
            model = String((JSON.parse(raw) as { model?: string }).model ?? '');
          } catch {
            model = '';
          }
          if (model.startsWith('broken')) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Mock provider is down' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
          const chunks = ['Hello', ' from', ' the', ' mock provider.'];
          for (const chunk of chunks) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`);
          }
          res.write('data: [DONE]\n\n');
          res.end();
        });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    mock.on('error', reject);
    mock.listen(0, '0.0.0.0', () => {
      const address = mock.address();
      if (!address || typeof address === 'string') {
        reject(new Error('mock provider failed to bind'));
        return;
      }
      mockProvider = mock;
      resolve(`http://127.0.0.1:${address.port}/v1`);
    });
  });
}

async function sendMessage(
  cookie: string,
  body: Record<string, unknown>,
): Promise<{ status: number; events: SseEvent[]; json: any; text: string }> {
  const response = await fetch(`${BASE}/api/chat/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, events: json ? [] : parseSse(text), json, text };
}

let requestCounter = 0;
function requestId(prefix = 'req'): string {
  requestCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${requestCounter}-${Math.random().toString(36).slice(2, 8)}`;
}

before(async () => {
  mockProviderUrl = await startMockProvider();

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

  // --- owner bootstrap (first account) --------------------------------------
  const owner = await api('/api/auth/register', {
    method: 'POST',
    body: { email: 'owner@example.com', username: 'owner', password: 'ownerpass123' },
  });
  assert.equal(owner.status, 201, owner.text);
  assert.equal(owner.json.isFirstOwner, true);
  assert.equal(owner.json.user.role, 'owner');
  ownerCookie = owner.cookie ?? '';
  assert.ok(ownerCookie.startsWith('nova_session='), 'expected a session cookie');

  const second = await api('/api/auth/register', {
    method: 'POST',
    body: { email: 'member@example.com', username: 'member', password: 'memberpass123' },
  });
  assert.equal(second.status, 201, second.text);
  assert.equal(second.json.isFirstOwner, false);
  assert.equal(second.json.user.role, 'user');
  otherCookie = second.cookie ?? '';

  // --- provider + models ----------------------------------------------------
  const provider = await api('/api/admin/providers', {
    method: 'POST',
    cookie: ownerCookie,
    body: { kind: 'openai_compatible', name: 'Mock Provider', baseUrl: mockProviderUrl, apiKey: 'test-key' },
  });
  assert.equal(provider.status, 201, provider.text);
  assert.equal(provider.json.provider.hasKey, true);
  assert.ok(!provider.text.includes('test-key'), 'API key must never be returned to the client');
  providerId = provider.json.provider.id;

  const mockModel = await api(`/api/admin/providers/${providerId}/models`, {
    method: 'POST',
    cookie: ownerCookie,
    body: { modelId: 'mock-chat', displayName: 'Mock Chat', contextWindow: 32000, maxOutput: 2048 },
  });
  assert.equal(mockModel.status, 201, mockModel.text);
  mockModelRef = mockModel.json.model.id;

  const brokenModel = await api(`/api/admin/providers/${providerId}/models`, {
    method: 'POST',
    cookie: ownerCookie,
    body: { modelId: 'broken-chat', displayName: 'Broken Chat', contextWindow: 32000, maxOutput: 2048 },
  });
  assert.equal(brokenModel.status, 201, brokenModel.text);
  brokenModelRef = brokenModel.json.model.id;
});

after(async () => {
  if (server && !server.killed) server.kill('SIGKILL');
  if (mockProvider) await new Promise<void>((resolve) => mockProvider?.close(() => resolve()));
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('first message creates the conversation and persists the streamed reply', async () => {
  const clientRequestId = requestId('first');
  const result = await sendMessage(ownerCookie, { content: 'Build me a landing page', clientRequestId });
  assert.equal(result.status, 200, result.text);

  const start = result.events.find((event) => event.event === 'start');
  assert.ok(start, 'expected a start event');
  assert.ok(start!.data.conversationId, 'start event must carry the conversation id');
  assert.ok(result.events.some((event) => event.event === 'delta'), 'expected delta events');
  const done = result.events.find((event) => event.event === 'done');
  assert.ok(done, 'expected a done event');
  assert.ok(done!.data.messageId, 'assistant message must be persisted');

  const conversationId = start!.data.conversationId as string;
  const reload = await api(`/api/conversations/${conversationId}`, { cookie: ownerCookie });
  assert.equal(reload.status, 200, reload.text);
  assert.equal(reload.json.conversation.id, conversationId);
  assert.match(reload.json.conversation.title, /Build me a landing page/);
  assert.equal(reload.json.messages.length, 2);
  assert.equal(reload.json.messages[0].role, 'user');
  assert.equal(reload.json.messages[1].role, 'assistant');
  assert.match(reload.json.messages[1].content, /Hello from the mock provider/);
});

test('reloading a conversation restores messages in order', async () => {
  const conversation = await api('/api/conversations', {
    method: 'POST',
    cookie: ownerCookie,
    body: { title: 'Ordering check' },
  });
  assert.equal(conversation.status, 201, conversation.text);
  const id = conversation.json.conversation.id as string;

  for (const text of ['First question', 'Second question']) {
    const sent = await sendMessage(ownerCookie, { conversationId: id, content: text, clientRequestId: requestId('order') });
    assert.equal(sent.status, 200, sent.text);
    assert.ok(!sent.events.some((event) => event.event === 'error'), sent.text);
  }

  const reload = await api(`/api/conversations/${id}`, { cookie: ownerCookie });
  assert.equal(reload.status, 200, reload.text);
  const roles = reload.json.messages.map((message: any) => message.role);
  assert.deepEqual(roles, ['user', 'assistant', 'user', 'assistant']);
  assert.match(reload.json.messages[0].content, /First question/);
  assert.match(reload.json.messages[2].content, /Second question/);
});

test('a repeated clientRequestId never stores the user message twice', async () => {
  const conversation = await api('/api/conversations', { method: 'POST', cookie: ownerCookie, body: {} });
  const id = conversation.json.conversation.id as string;
  const clientRequestId = requestId('idem');

  const first = await sendMessage(ownerCookie, { conversationId: id, content: 'Idempotent hello', clientRequestId });
  assert.equal(first.status, 200, first.text);

  const duplicate = await sendMessage(ownerCookie, { conversationId: id, content: 'Idempotent hello', clientRequestId });
  assert.equal(duplicate.status, 200, duplicate.text);
  assert.equal(duplicate.json?.duplicate, true);

  const reload = await api(`/api/conversations/${id}`, { cookie: ownerCookie });
  const userMessages = reload.json.messages.filter((message: any) => message.role === 'user');
  assert.equal(userMessages.length, 1);
});

test('continuing an existing conversation does not create another conversation', async () => {
  const before = await api('/api/conversations?limit=100', { cookie: ownerCookie });
  const countBefore = before.json.total as number;

  const conversation = await api('/api/conversations', { method: 'POST', cookie: ownerCookie, body: {} });
  const id = conversation.json.conversation.id as string;
  await sendMessage(ownerCookie, { conversationId: id, content: 'One', clientRequestId: requestId('cont') });
  await sendMessage(ownerCookie, { conversationId: id, content: 'Two', clientRequestId: requestId('cont') });

  const after = await api('/api/conversations?limit=100', { cookie: ownerCookie });
  assert.equal(after.json.total, countBefore + 1);
});

test('switching conversations keeps message history isolated', async () => {
  const a = await api('/api/conversations', { method: 'POST', cookie: ownerCookie, body: {} });
  const b = await api('/api/conversations', { method: 'POST', cookie: ownerCookie, body: {} });
  const idA = a.json.conversation.id as string;
  const idB = b.json.conversation.id as string;

  await sendMessage(ownerCookie, { conversationId: idA, content: 'Alpha conversation', clientRequestId: requestId('sw') });
  await sendMessage(ownerCookie, { conversationId: idB, content: 'Beta conversation', clientRequestId: requestId('sw') });

  const reloadA = await api(`/api/conversations/${idA}`, { cookie: ownerCookie });
  const reloadB = await api(`/api/conversations/${idB}`, { cookie: ownerCookie });

  assert.equal(reloadA.json.messages.length, 2);
  assert.equal(reloadB.json.messages.length, 2);
  assert.ok(reloadA.json.messages.every((message: any) => !message.content.includes('Beta')));
  assert.ok(reloadB.json.messages.every((message: any) => !message.content.includes('Alpha')));
});

test('simultaneous submissions in one conversation all persist', async () => {
  const conversation = await api('/api/conversations', { method: 'POST', cookie: ownerCookie, body: {} });
  const id = conversation.json.conversation.id as string;

  const results = await Promise.all(
    Array.from({ length: 3 }, (_, index) =>
      sendMessage(ownerCookie, { conversationId: id, content: `Parallel ${index}`, clientRequestId: requestId('par') }),
    ),
  );
  for (const result of results) {
    assert.equal(result.status, 200, result.text);
    assert.ok(result.events.some((event) => event.event === 'done'), result.text);
  }

  const reload = await api(`/api/conversations/${id}`, { cookie: ownerCookie });
  const userMessages = reload.json.messages.filter((message: any) => message.role === 'user');
  assert.equal(userMessages.length, 3);
});

test('an invalid conversation id is rejected instead of silently creating one', async () => {
  const result = await sendMessage(ownerCookie, {
    conversationId: 'cnv_does_not_exist',
    content: 'Hello?',
    clientRequestId: requestId('bad'),
  });
  assert.equal(result.status, 404);
  assert.equal(result.json?.code, 'conversation_not_found');
});

test('conversations are private to their owner', async () => {
  const conversation = await api('/api/conversations', { method: 'POST', cookie: ownerCookie, body: {} });
  const id = conversation.json.conversation.id as string;
  await sendMessage(ownerCookie, { conversationId: id, content: 'Private note', clientRequestId: requestId('priv') });

  const read = await api(`/api/conversations/${id}`, { cookie: otherCookie });
  assert.equal(read.status, 404);

  const write = await sendMessage(otherCookie, { conversationId: id, content: 'Intruder', clientRequestId: requestId('priv') });
  assert.equal(write.status, 404);

  const list = await api('/api/conversations?limit=100', { cookie: otherCookie });
  assert.ok(
    list.json.conversations.every((item: any) => item.id !== id),
    'other users must not see foreign conversations',
  );
});

test('a failed provider request keeps the user message and reports a retryable error', async () => {
  const conversation = await api('/api/conversations', { method: 'POST', cookie: ownerCookie, body: {} });
  const id = conversation.json.conversation.id as string;

  const result = await sendMessage(ownerCookie, {
    conversationId: id,
    modelRef: brokenModelRef,
    content: 'This will fail',
    clientRequestId: requestId('fail'),
  });
  assert.equal(result.status, 200, result.text);
  const errorEvent = result.events.find((event) => event.event === 'error');
  assert.ok(errorEvent, 'expected an error event');
  assert.equal(errorEvent!.data.code, 'provider_error');
  assert.equal(errorEvent!.data.retryable, true);

  const reload = await api(`/api/conversations/${id}`, { cookie: ownerCookie });
  const userMessages = reload.json.messages.filter((message: any) => message.role === 'user');
  assert.equal(userMessages.length, 1, 'the user message must survive a provider failure');
  assert.match(userMessages[0].content, /This will fail/);
});

test('provider credentials are verified through the unified provider layer', async () => {
  const result = await api(`/api/admin/providers/${providerId}/test`, { method: 'POST', cookie: ownerCookie });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.modelCount, 1);
  assert.deepEqual(result.json.models, ['mock-chat']);
});

test('only administrators reach admin endpoints and only enabled models are listed', async () => {
  const forbidden = await api('/api/admin/overview', { cookie: otherCookie });
  assert.equal(forbidden.status, 403);

  const anonymous = await api('/api/admin/overview');
  assert.equal(anonymous.status, 401);

  const overview = await api('/api/admin/overview', { cookie: ownerCookie });
  assert.equal(overview.status, 200, overview.text);
  assert.ok(overview.json.stats.users >= 2);
  assert.ok(!overview.text.includes('test-key'), 'admin responses must never expose API keys');

  const models = await api('/api/models', { cookie: ownerCookie });
  assert.equal(models.status, 200);
  assert.equal(models.json.models.length, 2);
  assert.ok(
    models.json.models.some((model: any) => model.ref === mockModelRef),
    'the first created model must be offered to users',
  );

  const disabled = await api(`/api/admin/models/${brokenModelRef}`, {
    method: 'PATCH',
    cookie: ownerCookie,
    body: { enabled: false },
  });
  assert.equal(disabled.status, 200, disabled.text);

  const afterDisable = await api('/api/models', { cookie: ownerCookie });
  assert.equal(afterDisable.json.models.length, 1);
  assert.ok(
    afterDisable.json.models.every((model: any) => model.ref !== brokenModelRef),
    'disabled models must not be offered to users',
  );
});

test('a project preview is served through a signed token scoped to its owner', async () => {
  const created = await api('/api/projects', {
    method: 'POST',
    cookie: ownerCookie,
    body: { name: 'preview-check', template: 'landing' },
  });
  assert.equal(created.status, 201, created.text);
  const projectId = created.json.project.id;

  const tokenResponse = await api(`/api/projects/${projectId}/preview-token`, { cookie: ownerCookie });
  assert.equal(tokenResponse.status, 200, tokenResponse.text);
  const token = tokenResponse.json.token as string;
  assert.ok(token && token.includes('.'), 'expected a signed preview token');

  const preview = await fetch(`${BASE}/api/preview/${encodeURIComponent(token)}/${projectId}/index.html`);
  assert.equal(preview.status, 200, await preview.clone().text());
  assert.match(preview.headers.get('content-type') ?? '', /text\/html/);
  assert.match(await preview.text(), /<html/i, 'the preview must serve the project entry file');

  const tampered = await fetch(`${BASE}/api/preview/${encodeURIComponent(`${token}x`)}/${projectId}/index.html`);
  assert.equal(tampered.status, 403, 'a tampered token must be rejected');

  const anonymous = await fetch(`${BASE}/api/preview/${projectId}/index.html`);
  assert.ok(
    anonymous.status === 401 || anonymous.status === 403,
    `the preview must not be served without a valid token (got ${anonymous.status})`,
  );
  assert.ok(!(await anonymous.text()).includes('<html'), 'no preview markup may leak without a token');

  const foreign = await api(`/api/projects/${projectId}/preview-token`, { cookie: otherCookie });
  assert.equal(foreign.status, 404, 'another account must not obtain a preview token');
});

test('the second account cannot escalate itself to owner or admin', async () => {  const me = await api('/api/auth/me', { cookie: otherCookie });
  assert.equal(me.status, 200);
  assert.equal(me.json.user.role, 'user');

  const members = await api('/api/admin/users', { cookie: ownerCookie });
  const member = members.json.users.find((user: any) => user.email === 'member@example.com');
  assert.ok(member, 'expected the second account in the user list');

  const escalate = await api(`/api/admin/users/${member.id}`, {
    method: 'PATCH',
    cookie: otherCookie,
    body: { role: 'admin' },
  });
  assert.equal(escalate.status, 403);

  const selfPromote = await api(`/api/admin/users/${member.id}`, {
    method: 'PATCH',
    cookie: ownerCookie,
    body: { role: 'owner' },
  });
  assert.equal(selfPromote.status, 400);
  assert.equal(selfPromote.json.code, 'protected_owner');
});

test('new administrative endpoints enforce admin authorization and report usage', async () => {
  const paths = [
    '/api/admin/groups',
    '/api/admin/access/users',
    '/api/admin/local-ai/access',
    '/api/admin/routing',
    '/api/admin/eval',
    '/api/admin/usage',
    '/api/admin/infrastructure',
    '/api/admin/backups',
  ];
  for (const pathname of paths) {
    const anonymous = await api(pathname);
    assert.equal(anonymous.status, 401, `${pathname} must require authentication`);
    const member = await api(pathname, { cookie: otherCookie });
    assert.equal(member.status, 403, `${pathname} must reject ordinary users`);
    const owner = await api(pathname, { cookie: ownerCookie });
    assert.equal(owner.status, 200, `${pathname} failed for the owner: ${owner.text}`);
  }

  const usage = await api('/api/admin/usage', { cookie: ownerCookie });
  assert.ok(usage.json.summary.requests >= 1, 'completed chat requests must be recorded in usage');
  assert.ok(!usage.text.includes('test-key'), 'usage responses must never expose provider keys');

  const platform = await api('/api/local-ai/me', { cookie: otherCookie });
  assert.equal(platform.status, 200, platform.text);
});

test('per-user model permissions gate listing and direct chat execution', async () => {
  const users = await api('/api/admin/users?q=member@example.com', { cookie: ownerCookie });
  const member = users.json.users.find((user: any) => user.email === 'member@example.com');
  assert.ok(member, 'expected the second account');
  const modelId = encodeURIComponent(mockModelRef);

  const individual = await api(`/api/admin/access/users/${member.id}`, {
    method: 'PUT',
    cookie: ownerCookie,
    body: { mode: 'individual', enabled: true },
  });
  assert.equal(individual.status, 200, individual.text);

  const hidden = await api('/api/models', { cookie: otherCookie });
  assert.equal(hidden.status, 200, hidden.text);
  assert.ok(!hidden.json.models.some((model: any) => model.ref === mockModelRef), 'individual mode with no grants must hide the model');

  const refused = await sendMessage(otherCookie, { content: 'Should be denied', modelRef: mockModelRef, clientRequestId: requestId('denied') });
  assert.equal(refused.status, 403, `direct chat against a hidden model must be refused: ${refused.text}`);
  assert.ok(!refused.text.includes('Hello from the mock provider'), 'a denied user must not receive a model response');

  const allow = await api(`/api/admin/access/users/${member.id}/models/${modelId}`, {
    method: 'PUT',
    cookie: ownerCookie,
    body: { effect: 'allow' },
  });
  assert.equal(allow.status, 200, allow.text);
  const visible = await api('/api/models', { cookie: otherCookie });
  assert.ok(visible.json.models.some((model: any) => model.ref === mockModelRef), 'an explicit allow must make the model visible');

  const denied = await api(`/api/admin/access/users/${member.id}/models/${modelId}`, {
    method: 'PUT',
    cookie: ownerCookie,
    body: { effect: 'deny' },
  });
  assert.equal(denied.status, 200, denied.text);
  const blocked = await api('/api/models', { cookie: otherCookie });
  assert.ok(!blocked.json.models.some((model: any) => model.ref === mockModelRef), 'an explicit deny must override other grants');

  await api(`/api/admin/access/users/${member.id}/models/${modelId}`, { method: 'DELETE', cookie: ownerCookie });
  const restored = await api(`/api/admin/access/users/${member.id}`, {
    method: 'PUT',
    cookie: ownerCookie,
    body: { mode: 'inherit', enabled: true },
  });
  assert.equal(restored.status, 200, restored.text);
  const afterRestore = await api('/api/models', { cookie: otherCookie });
  assert.ok(afterRestore.json.models.some((model: any) => model.ref === mockModelRef), 'inherited access must be restored');
});

test('local AI providers stay private until the administrator grants access', async () => {
  const provider = await api('/api/admin/providers', {
    method: 'POST',
    cookie: ownerCookie,
    body: {
      kind: 'openai_compatible',
      name: 'Admin Local Private',
      baseUrl: 'http://localhost:11434/v1',
      apiKey: 'local-secret',
      scope: 'local',
      audience: 'invited',
    },
  });
  assert.equal(provider.status, 201, provider.text);
  const localProviderId = provider.json.provider.id;

  const model = await api(`/api/admin/providers/${localProviderId}/models`, {
    method: 'POST',
    cookie: ownerCookie,
    body: { modelId: 'local-chat', displayName: 'Private Local Chat' },
  });
  assert.equal(model.status, 201, model.text);
  const localModelRef = model.json.model.id;

  const before = await api('/api/models', { cookie: otherCookie });
  assert.ok(!before.json.models.some((modelItem: any) => modelItem.ref === localModelRef || modelItem.name === 'Private Local Chat'), 'private local models must not be offered before authorization');

  const users = await api('/api/admin/users?q=member@example.com', { cookie: ownerCookie });
  const member = users.json.users.find((user: any) => user.email === 'member@example.com');
  assert.ok(member, 'expected the second account');

  const membersBefore = await api('/api/local-ai/me', { cookie: otherCookie });
  assert.ok(!membersBefore.text.includes('"granted"'), 'a new user must not be automatically granted local AI access');

  const grant = await api(`/api/admin/local-ai/access/${member.id}`, {
    method: 'PUT',
    cookie: ownerCookie,
    body: { status: 'granted', note: 'test grant' },
  });
  assert.equal(grant.status, 200, grant.text);

  const accessList = await api('/api/admin/local-ai/access', { cookie: ownerCookie });
  assert.equal(accessList.status, 200, accessList.text);
  assert.match(accessList.text, /member@example\.com/);
  assert.match(accessList.text, /granted/);

  const membersAfter = await api('/api/local-ai/me', { cookie: otherCookie });
  assert.match(membersAfter.text, /granted/, 'the granted account must see its local AI authorization status');

  const revoke = await api(`/api/admin/local-ai/access/${member.id}`, {
    method: 'PUT',
    cookie: ownerCookie,
    body: { status: 'revoked' },
  });
  assert.equal(revoke.status, 200, revoke.text);
  const membersRevoked = await api('/api/local-ai/me', { cookie: otherCookie });
  assert.ok(!membersRevoked.text.includes('"granted"'), 'revoked local AI access must disappear immediately');
  assert.ok(!accessList.text.includes('local-secret'), 'local provider secrets must never be exposed');
});
