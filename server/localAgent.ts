import crypto from 'node:crypto';
import { db, getSetting, setSetting } from './db.js';

/**
 * Secure local-AI bridge.
 *
 * The deployed server can never reach the administrator's localhost. Instead an
 * agent running on the administrator's machine makes authenticated outbound
 * requests to this server, receives strictly inference/listing jobs, calls the
 * local Ollama endpoint and posts the result back. No filesystem, terminal or
 * arbitrary local URL access is exposed through this channel; the agent script
 * only talks to OLLAMA_URL.
 */
interface PendingJob {
  id: string;
  kind: 'models' | 'chat';
  payload: unknown;
  createdAt: number;
}

interface WaitingJob extends PendingJob {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const pending = new Map<string, PendingJob>();
const waiting = new Map<string, WaitingJob>();
let lastSeenAt = 0;

export const AGENT_TOKEN_KEY = 'local_agent_token_hash';
export const AGENT_SEEN_KEY = 'local_agent_last_seen';

export function hashAgentToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function createAgentToken(): string {
  const token = `nvl_${crypto.randomBytes(32).toString('base64url')}`;
  setSetting(AGENT_TOKEN_KEY, hashAgentToken(token));
  return token;
}

export function revokeAgentToken(): void {
  setSetting(AGENT_TOKEN_KEY, '');
  failAllPending(new Error('Local agent credentials were revoked'));
}

export function agentTokenConfigured(): boolean {
  return Boolean(getSetting(AGENT_TOKEN_KEY, ''));
}

export function verifyAgentToken(token: string): boolean {
  const stored = getSetting(AGENT_TOKEN_KEY, '');
  if (!stored || !token) return false;
  const given = hashAgentToken(token);
  return given.length === stored.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(stored));
}

export function touchAgent(): void {
  lastSeenAt = Date.now();
  try {
    setSetting(AGENT_SEEN_KEY, new Date(lastSeenAt).toISOString());
  } catch {
    /* heartbeat is best-effort */
  }
}

export function agentOnline(): boolean {
  return lastSeenAt > 0 && Date.now() - lastSeenAt < 2500;
}

export function agentStatus(): { configured: boolean; online: boolean; lastSeenAt: string | null; pendingJobs: number } {
  return {
    configured: agentTokenConfigured(),
    online: agentOnline(),
    lastSeenAt: getSetting(AGENT_SEEN_KEY, '') || null,
    pendingJobs: pending.size,
  };
}

export function nextJobForAgent(): PendingJob | null {
  const [job] = [...pending.values()];
  return job ?? null;
}

export function completeJob(id: string, ok: boolean, result: unknown, error?: string): boolean {
  const job = pending.get(id);
  if (!job) return false;
  pending.delete(id);
  const waiter = waiting.get(id);
  if (!waiter) return true;
  waiting.delete(id);
  clearTimeout(waiter.timer);
  if (ok) waiter.resolve(result);
  else waiter.reject(new Error(error || 'Local agent request failed'));
  return true;
}

function failAllPending(err: Error): void {
  pending.clear();
  for (const [id, waiter] of waiting) {
    clearTimeout(waiter.timer);
    waiting.delete(id);
    waiter.reject(err);
  }
}

export function agentRequest<T = unknown>(kind: 'models' | 'chat', payload: unknown, timeoutMs = 60_000): Promise<T> {
  if (!agentTokenConfigured()) {
    return Promise.reject(new Error('Local AI agent is not configured. Generate an agent token in Administration → Local AI Access.'));
  }
  if (!agentOnline()) {
    return Promise.reject(new Error('Local AI agent is offline. Start the NOVA local agent on the administrator computer.'));
  }
  const id = `job_${crypto.randomUUID()}`;
  const job: PendingJob = { id, kind, payload, createdAt: Date.now() };
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      waiting.delete(id);
      reject(new Error('Local AI agent timed out. The administrator computer may be offline or busy.'));
    }, timeoutMs);
    timer.unref?.();
    waiting.set(id, {
      ...job,
      resolve: resolve as (value: unknown) => void,
      reject,
      timer,
    });
    pending.set(id, job);
  });
}

export function consumeAgentJob(id: string): PendingJob | null {
  const job = pending.get(id);
  if (!job) return null;
  // Remove from queue so it is delivered once; completeJob still resolves the waiter.
  pending.delete(id);
  return job;
}

export function requeueJob(job: PendingJob): void {
  if (waiting.has(job.id)) pending.set(job.id, job);
}

export function dbAgentTokenHash(): string {
  return getSetting(AGENT_TOKEN_KEY, '');
}

export { db };
