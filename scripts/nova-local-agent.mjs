#!/usr/bin/env node
/**
 * NOVA local AI agent.
 *
 * Run on the administrator's computer with:
 *   NOVA_URL=https://your-nova.example NOVA_AGENT_TOKEN=nvl_... node scripts/nova-local-agent.mjs
 *
 * The agent makes outbound HTTPS requests only. It polls NOVA for inference jobs and
 * forwards them to the local Ollama endpoint (OLLAMA_URL, default http://localhost:11434).
 * It never exposes a port to the network and cannot be asked to run shell commands,
 * read files or contact other local services.
 */
import http from 'node:http';
import https from 'node:https';

const NOVA_URL = (process.env.NOVA_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.NOVA_AGENT_TOKEN || '';
const OLLAMA_URL = (process.env.OLLAMA_URL || 'http://localhost:11434').replace(/\/+$/, '');

if (!NOVA_URL || !TOKEN) {
  console.error('NOVA_URL and NOVA_AGENT_TOKEN are required.');
  process.exit(1);
}
if (!/^https?:\/\//.test(NOVA_URL) || !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(OLLAMA_URL)) {
  console.error('NOVA_URL must be http(s), and OLLAMA_URL must point to localhost.');
  process.exit(1);
}

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(120000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
  return json;
}

function isAllowedOllamaPath(path) {
  return path === '/v1/chat/completions' || path === '/v1/models';
}

async function runJob(job) {
  if (!job || !isAllowedOllamaPath(job.payload?.path)) throw new Error('Unsupported local agent job');
  const endpoint = job.payload.path;
  if (job.kind === 'models') {
    const res = await fetch(`${OLLAMA_URL}${endpoint}`, { signal: AbortSignal.timeout(30000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`Ollama returned HTTP ${res.status}`);
    return JSON.parse(text);
  }
  return postJson(`${OLLAMA_URL}${endpoint}`, job.payload.body);
}

async function loop() {
  try {
    const job = await postJson(`${NOVA_URL}/api/local-agent/poll`, {}, { authorization: `Bearer ${TOKEN}` });
    if (job && job.id) {
      try {
        const result = await runJob(job);
        await postJson(`${NOVA_URL}/api/local-agent/result/${encodeURIComponent(job.id)}`, { ok: true, result }, { authorization: `Bearer ${TOKEN}` });
      } catch (err) {
        await postJson(
          `${NOVA_URL}/api/local-agent/result/${encodeURIComponent(job.id)}`,
          { ok: false, error: err instanceof Error ? err.message : 'Local inference failed' },
          { authorization: `Bearer ${TOKEN}` },
        );
      }
    }
  } catch (err) {
    console.error('[nova-agent]', err instanceof Error ? err.message : err);
    await new Promise((r) => setTimeout(r, 5000));
  }
}

console.log(`NOVA local agent polling ${NOVA_URL} -> ${OLLAMA_URL}`);
for (;;) await loop();
