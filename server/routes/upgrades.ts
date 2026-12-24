import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { db, getSetting, logError, setSetting } from '../db.js';
import { requireAdmin, requireAuth } from '../auth.js';
import { asyncRoute, fail, nowIso, clamp, estimateTokens } from '../util.js';
import { decryptSecret, newId } from '../crypto.js';
import { DATA_DIR, UPLOAD_DIR, DB_FILE, PORT, NODE_ENV } from '../env.js';
import { catalogFor } from '../aiState.js';
import { loadAccessContext, localGrantStatus } from '../access.js';
import { listProviderModels, streamCompletion, type ProviderConfig, type ProviderKind } from '../ai.js';
import {
  agentStatus,
  createAgentToken,
  revokeAgentToken,
  verifyAgentToken,
  nextJobForAgent,
  consumeAgentJob,
  completeJob,
  touchAgent,
} from '../localAgent.js';

export const adminUpgradeRouter = Router();
export const platformUpgradeRouter = Router();
export const agentRouter = Router();

/** Admin guard applied at mount time. */
adminUpgradeRouter.use(requireAdmin);

function modelRow(ref: string) {
  return db.prepare('SELECT * FROM ai_models WHERE id = ? OR model_id = ? LIMIT 1').get(ref, ref) as
    | { id: string; provider_id: string; model_id: string; display_name: string; enabled: number }
    | undefined;
}

function requireModel(ref: string | null | undefined, field: string): string | null {
  if (!ref) return null;
  const row = modelRow(ref);
  if (!row) fail(400, `Unknown model for ${field}`, 'invalid_model');
  return row.id;
}

function providerModelConfig(row: {
  provider_kind: ProviderKind;
  base_url: string | null;
  api_key_enc: string | null;
  provider_name: string;
  provider_scope?: string;
}): ProviderConfig {
  const apiKey = decryptSecret(row.api_key_enc);
  if (!apiKey && row.provider_kind !== 'openai_compatible') {
    fail(400, 'This provider has no usable API key', 'missing_key');
  }
  return {
    kind: row.provider_kind,
    baseUrl: row.base_url,
    apiKey: apiKey || 'local',
    name: row.provider_name,
    viaAgent: row.provider_scope === 'local',
  };
}

/* ------------------------------------------------------------------ */
/* Groups & model permissions                                          */
/* ------------------------------------------------------------------ */

adminUpgradeRouter.get(
  '/groups',
  asyncRoute(async (_req, res) => {
    const groups = db.prepare('SELECT * FROM model_groups ORDER BY name COLLATE NOCASE').all() as Array<Record<string, unknown>>;
    const members = db
      .prepare(
        `SELECT gm.group_id, gm.expires_at, u.id, u.email, u.username, u.role
         FROM model_group_members gm JOIN users u ON u.id = gm.user_id`,
      )
      .all() as Array<Record<string, unknown>>;
    const models = db
      .prepare(
        `SELECT gm.group_id, gm.model_id, gm.effect, gm.expires_at, m.model_id AS model_code, m.display_name
         FROM model_group_models gm JOIN ai_models m ON m.id = gm.model_id`,
      )
      .all() as Array<Record<string, unknown>>;
    res.json({
      groups: groups.map((g) => ({
        id: g.id,
        name: g.name,
        description: g.description,
        enabled: g.enabled === 1,
        fixedModelId: g.fixed_model_id,
        createdAt: g.created_at,
        updatedAt: g.updated_at,
        members: members
          .filter((m) => m.group_id === g.id)
          .map((m) => ({ userId: m.id, email: m.email, username: m.username, role: m.role, expiresAt: m.expires_at })),
        models: models
          .filter((m) => m.group_id === g.id)
          .map((m) => ({ modelId: m.model_id, modelCode: m.model_code, displayName: m.display_name, effect: m.effect, expiresAt: m.expires_at })),
      })),
      precedence: ['individual deny', 'individual allow', 'account fixed/individual/approved mode', 'group denies', 'group allows', 'inherit unrestricted when no group'],
      modes: ['inherit', 'fixed', 'approved', 'individual'],
    });
  }),
);

const groupSchema = z.object({
  name: z.string().min(1).max(80),
  description: z.string().max(500).optional(),
  enabled: z.boolean().optional(),
  fixedModelId: z.string().nullable().optional(),
});

adminUpgradeRouter.post(
  '/groups',
  asyncRoute(async (req, res) => {
    const parsed = groupSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'Group name is required', 'invalid_input');
    const dup = db.prepare('SELECT id FROM model_groups WHERE name = ? COLLATE NOCASE').get(parsed.data.name.trim());
    if (dup) fail(409, 'A group with this name already exists', 'group_exists');
    const id = newId('grp');
    const now = nowIso();
    db.prepare(
      'INSERT INTO model_groups (id, name, description, enabled, fixed_model_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, parsed.data.name.trim(), parsed.data.description ?? '', parsed.data.enabled === false ? 0 : 1, requireModel(parsed.data.fixedModelId, 'fixedModelId'), now, now);
    res.status(201).json({ group: db.prepare('SELECT * FROM model_groups WHERE id = ?').get(id) });
  }),
);

adminUpgradeRouter.patch(
  '/groups/:id',
  asyncRoute(async (req, res) => {
    const existing = db.prepare('SELECT * FROM model_groups WHERE id = ?').get(String(req.params.id)) as Record<string, unknown> | undefined;
    if (!existing) fail(404, 'Group not found', 'group_not_found');
    const parsed = groupSchema.partial().safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'Invalid group update', 'invalid_input');
    const fixed = parsed.data.fixedModelId === undefined ? existing.fixed_model_id : requireModel(parsed.data.fixedModelId, 'fixedModelId');
    db.prepare('UPDATE model_groups SET name = ?, description = ?, enabled = ?, fixed_model_id = ?, updated_at = ? WHERE id = ?').run(
      parsed.data.name?.trim() || existing.name,
      parsed.data.description ?? existing.description,
      parsed.data.enabled === undefined ? existing.enabled : parsed.data.enabled ? 1 : 0,
      fixed,
      nowIso(),
      existing.id,
    );
    res.json({ group: db.prepare('SELECT * FROM model_groups WHERE id = ?').get(existing.id) });
  }),
);

adminUpgradeRouter.delete(
  '/groups/:id',
  asyncRoute(async (req, res) => {
    const result = db.prepare('DELETE FROM model_groups WHERE id = ?').run(String(req.params.id));
    if (result.changes === 0) fail(404, 'Group not found', 'group_not_found');
    res.json({ ok: true });
  }),
);

adminUpgradeRouter.post(
  '/groups/:id/members',
  asyncRoute(async (req, res) => {
    const parsed = z.object({ userId: z.string().min(1), expiresAt: z.string().datetime().nullable().optional() }).safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'userId is required', 'invalid_input');
    const group = db.prepare('SELECT id FROM model_groups WHERE id = ?').get(String(req.params.id));
    if (!group) fail(404, 'Group not found', 'group_not_found');
    const user = db.prepare('SELECT id FROM users WHERE id = ?').get(parsed.data.userId);
    if (!user) fail(404, 'User not found', 'user_not_found');
    db.prepare('INSERT OR REPLACE INTO model_group_members (group_id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)').run(
      String(req.params.id),
      parsed.data.userId,
      parsed.data.expiresAt ?? null,
      nowIso(),
    );
    res.status(201).json({ ok: true });
  }),
);

adminUpgradeRouter.delete(
  '/groups/:id/members/:userId',
  asyncRoute(async (req, res) => {
    db.prepare('DELETE FROM model_group_members WHERE group_id = ? AND user_id = ?').run(String(req.params.id), String(req.params.userId));
    res.json({ ok: true });
  }),
);

adminUpgradeRouter.post(
  '/groups/:id/models',
  asyncRoute(async (req, res) => {
    const parsed = z
      .object({ modelId: z.string().min(1), effect: z.enum(['allow', 'deny']).optional(), expiresAt: z.string().datetime().nullable().optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'modelId is required', 'invalid_input');
    const group = db.prepare('SELECT id FROM model_groups WHERE id = ?').get(String(req.params.id));
    if (!group) fail(404, 'Group not found', 'group_not_found');
    const modelId = requireModel(parsed.data.modelId, 'modelId')!;
    db.prepare('INSERT OR REPLACE INTO model_group_models (group_id, model_id, effect, expires_at) VALUES (?, ?, ?, ?)').run(
      String(req.params.id),
      modelId,
      parsed.data.effect ?? 'allow',
      parsed.data.expiresAt ?? null,
    );
    res.status(201).json({ ok: true });
  }),
);

adminUpgradeRouter.delete(
  '/groups/:id/models/:modelId',
  asyncRoute(async (req, res) => {
    const modelId = requireModel(String(req.params.modelId), 'modelId') ?? String(req.params.modelId);
    db.prepare('DELETE FROM model_group_models WHERE group_id = ? AND model_id = ?').run(String(req.params.id), modelId);
    res.json({ ok: true });
  }),
);

/** Directory of users with their account access rule + effective visible models. */
adminUpgradeRouter.get(
  '/access/users',
  asyncRoute(async (req, res) => {
    const q = String(req.query.q ?? '').trim().toLowerCase();
    const rows = db
      .prepare('SELECT id, email, username, role, created_at FROM users ORDER BY created_at DESC LIMIT 200')
      .all() as Array<{ id: string; email: string; username: string; role: string; created_at: string }>;
    const filtered = q ? rows.filter((u) => u.email.toLowerCase().includes(q) || u.username.toLowerCase().includes(q)) : rows;
    const groups = db
      .prepare('SELECT gm.user_id, gm.group_id, g.name FROM model_group_members gm JOIN model_groups g ON g.id = gm.group_id')
      .all() as Array<{ user_id: string; group_id: string; name: string }>;
    const users = filtered.map((u) => {
      const account = db.prepare('SELECT * FROM user_model_access WHERE user_id = ?').get(u.id) as Record<string, unknown> | undefined;
      const perms = db
        .prepare(
          `SELECT p.model_id, p.effect, p.expires_at, p.note, m.model_id AS model_code, m.display_name
           FROM user_model_permissions p JOIN ai_models m ON m.id = p.model_id WHERE p.user_id = ?`,
        )
        .all(u.id) as Array<Record<string, unknown>>;
      const catalog = catalogFor({ id: u.id, role: u.role });
      return {
        id: u.id,
        email: u.email,
        username: u.username,
        role: u.role,
        account: {
          mode: (account?.mode as string) ?? 'inherit',
          fixedModelId: account?.fixed_model_id ?? null,
          defaultModelId: account?.default_model_id ?? null,
          enabled: account ? account.enabled === 1 : true,
          expiresAt: account?.expires_at ?? null,
        },
        groups: groups.filter((g) => g.user_id === u.id).map((g) => ({ id: g.group_id, name: g.name })),
        permissions: perms.map((p) => ({
          modelId: p.model_id,
          modelCode: p.model_code,
          displayName: p.display_name,
          effect: p.effect,
          expiresAt: p.expires_at,
          note: p.note,
        })),
        visibleModels: catalog.filter((m) => m.available).map((m) => ({ id: m.id, modelId: m.modelId, displayName: m.displayName })),
        localAi: localGrantStatus({ id: u.id, role: u.role }) === 'granted',
      };
    });
    const models = db.prepare('SELECT id, model_id, display_name, enabled FROM ai_models ORDER BY display_name').all();
    res.json({ users, models, accessContext: loadAccessContext(null) && undefined });
  }),
);

const accountAccessSchema = z.object({
  mode: z.enum(['inherit', 'fixed', 'approved', 'individual']).optional(),
  fixedModelId: z.string().nullable().optional(),
  defaultModelId: z.string().nullable().optional(),
  enabled: z.boolean().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
});

adminUpgradeRouter.put(
  '/access/users/:userId',
  asyncRoute(async (req, res) => {
    const user = db.prepare('SELECT id, role FROM users WHERE id = ?').get(String(req.params.userId)) as { id: string; role: string } | undefined;
    if (!user) fail(404, 'User not found', 'user_not_found');
    const parsed = accountAccessSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'Invalid access configuration', 'invalid_input');
    const existing = db.prepare('SELECT * FROM user_model_access WHERE user_id = ?').get(user.id) as Record<string, unknown> | undefined;
    const mode = parsed.data.mode ?? (existing?.mode as string) ?? 'inherit';
    const fixed = parsed.data.fixedModelId === undefined ? existing?.fixed_model_id ?? null : requireModel(parsed.data.fixedModelId, 'fixedModelId');
    const def = parsed.data.defaultModelId === undefined ? existing?.default_model_id ?? null : requireModel(parsed.data.defaultModelId, 'defaultModelId');
    if (mode === 'fixed' && !fixed) fail(400, 'Fixed-model mode requires a fixed model', 'fixed_model_required');
    db.prepare(
      `INSERT INTO user_model_access (user_id, mode, fixed_model_id, default_model_id, enabled, expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET mode = excluded.mode, fixed_model_id = excluded.fixed_model_id,
         default_model_id = excluded.default_model_id, enabled = excluded.enabled, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
    ).run(
      user.id,
      mode,
      fixed,
      def,
      parsed.data.enabled === undefined ? (existing ? (existing.enabled === 1 ? 1 : 0) : 1) : parsed.data.enabled ? 1 : 0,
      parsed.data.expiresAt === undefined ? (existing?.expires_at ?? null) : parsed.data.expiresAt,
      nowIso(),
    );
    res.json({ ok: true, account: db.prepare('SELECT * FROM user_model_access WHERE user_id = ?').get(user.id) });
  }),
);

adminUpgradeRouter.put(
  '/access/users/:userId/models/:modelId',
  asyncRoute(async (req, res) => {
    const user = db.prepare('SELECT id FROM users WHERE id = ?').get(String(req.params.userId));
    if (!user) fail(404, 'User not found', 'user_not_found');
    const modelId = requireModel(String(req.params.modelId), 'modelId')!;
    const parsed = z
      .object({ effect: z.enum(['allow', 'deny']), expiresAt: z.string().datetime().nullable().optional(), note: z.string().max(300).optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'effect must be allow or deny', 'invalid_input');
    db.prepare(
      `INSERT INTO user_model_permissions (user_id, model_id, effect, expires_at, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, model_id) DO UPDATE SET effect = excluded.effect, expires_at = excluded.expires_at, note = excluded.note`,
    ).run(String(req.params.userId), modelId, parsed.data.effect, parsed.data.expiresAt ?? null, parsed.data.note ?? null, nowIso());
    res.json({ ok: true });
  }),
);

adminUpgradeRouter.delete(
  '/access/users/:userId/models/:modelId',
  asyncRoute(async (req, res) => {
    const modelId = requireModel(String(req.params.modelId), 'modelId') ?? String(req.params.modelId);
    db.prepare('DELETE FROM user_model_permissions WHERE user_id = ? AND model_id = ?').run(String(req.params.userId), modelId);
    res.json({ ok: true });
  }),
);

/* ------------------------------------------------------------------ */
/* Local AI access & agent bridge                                      */
/* ------------------------------------------------------------------ */

adminUpgradeRouter.get(
  '/local-ai/access',
  asyncRoute(async (req, res) => {
    const q = String(req.query.q ?? '').trim().toLowerCase();
    const users = db.prepare('SELECT id, email, username, role FROM users ORDER BY created_at DESC LIMIT 500').all() as Array<{
      id: string;
      email: string;
      username: string;
      role: string;
    }>;
    const access = db
      .prepare('SELECT * FROM local_ai_access ORDER BY updated_at DESC')
      .all() as Array<Record<string, unknown>>;
    const byUser = new Map(access.map((a) => [a.user_id as string, a]));
    const items = users
      .filter((u) => !q || u.email.toLowerCase().includes(q) || u.username.toLowerCase().includes(q))
      .map((u) => {
        const a = byUser.get(u.id);
        return {
          userId: u.id,
          email: u.email,
          username: u.username,
          role: u.role,
          status: a ? (a.expires_at && String(a.expires_at) <= nowIso() ? 'expired' : a.status) : 'none',
          note: a?.note ?? null,
          expiresAt: a?.expires_at ?? null,
          updatedAt: a?.updated_at ?? null,
        };
      });
    const localProviders = db
      .prepare("SELECT id, name, base_url, enabled, audience, last_test_ok, last_test_at, last_test_error FROM ai_providers WHERE scope = 'local'")
      .all();
    res.json({ users: items, authorized: items.filter((i) => i.status === 'granted'), invitations: items.filter((i) => i.status === 'invited'), localProviders, agent: agentStatus() });
  }),
);

adminUpgradeRouter.put(
  '/local-ai/access/:userId',
  asyncRoute(async (req, res) => {
    const user = db.prepare('SELECT id FROM users WHERE id = ?').get(String(req.params.userId));
    if (!user) fail(404, 'User not found', 'user_not_found');
    const parsed = z
      .object({ status: z.enum(['granted', 'invited', 'revoked', 'none']), note: z.string().max(300).optional(), expiresAt: z.string().datetime().nullable().optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'Invalid local AI access update', 'invalid_input');
    if (parsed.data.status === 'none' || parsed.data.status === 'revoked') {
      db.prepare('DELETE FROM local_ai_access WHERE user_id = ?').run(String(req.params.userId));
      res.json({ ok: true, status: 'none' });
      return;
    }
    const now = nowIso();
    db.prepare(
      `INSERT INTO local_ai_access (user_id, status, granted_by, note, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET status = excluded.status, granted_by = excluded.granted_by, note = excluded.note,
         updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
    ).run(String(req.params.userId), parsed.data.status, req.user!.id, parsed.data.note ?? null, now, now, parsed.data.expiresAt ?? null);
    res.json({ ok: true, status: parsed.data.status });
  }),
);

adminUpgradeRouter.get(
  '/local-ai/agent/status',
  asyncRoute(async (_req, res) => {
    res.json({ agent: agentStatus() });
  }),
);

adminUpgradeRouter.post(
  '/local-ai/agent/token',
  asyncRoute(async (_req, res) => {
    const token = createAgentToken();
    // Returned once to the administrator. Only a SHA-256 hash is stored server-side.
    res.status(201).json({ token, agent: agentStatus() });
  }),
);

adminUpgradeRouter.delete(
  '/local-ai/agent/token',
  asyncRoute(async (_req, res) => {
    revokeAgentToken();
    res.json({ ok: true, agent: agentStatus() });
  }),
);

platformUpgradeRouter.get(
  '/local-ai/me',
  requireAuth,
  asyncRoute(async (req, res) => {
    const caller = req.user!;
    const status = localGrantStatus(caller);
    const providers = db
      .prepare("SELECT id, name, enabled, last_test_ok FROM ai_providers WHERE scope = 'local' AND enabled = 1")
      .all();
    res.json({
      status,
      providersConfigured: providers.length > 0,
      agentOnline: agentStatus().online,
      availability: status === 'granted' ? (agentStatus().online ? 'available' : 'agent_offline') : status,
    });
  }),
);

platformUpgradeRouter.post(
  '/local-ai/me/accept',
  requireAuth,
  asyncRoute(async (req, res) => {
    const row = db
      .prepare("SELECT status, expires_at FROM local_ai_access WHERE user_id = ? AND status = 'invited'")
      .get(req.user!.id) as { status: string; expires_at: string | null } | undefined;
    if (!row) fail(404, 'No Local AI invitation found', 'invitation_not_found');
    if (row.expires_at && row.expires_at <= nowIso()) fail(410, 'This invitation has expired', 'invitation_expired');
    db.prepare("UPDATE local_ai_access SET status = 'granted', updated_at = ? WHERE user_id = ?").run(nowIso(), req.user!.id);
    res.json({ ok: true, status: 'granted' });
  }),
);

/** Agent protocol: bearer token, inference-only job queue. */
agentRouter.use((req: Request, res: Response, next: NextFunction) => {
  const header = String(req.headers.authorization || '');
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token || !verifyAgentToken(token)) {
    res.status(401).json({ error: 'Invalid agent token', code: 'agent_unauthorized' });
    return;
  }
  next();
});

agentRouter.post(
  '/poll',
  asyncRoute(async (_req, res) => {
    touchAgent();
    const job = nextJobForAgent();
    if (!job) {
      res.json({});
      return;
    }
    consumeAgentJob(job.id);
    res.json(job);
  }),
);

agentRouter.post(
  '/result/:id',
  asyncRoute(async (req, res) => {
    touchAgent();
    const parsed = z.object({ ok: z.boolean(), result: z.unknown().optional(), error: z.string().max(1000).optional() }).safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'Invalid agent result', 'invalid_input');
    const handled = completeJob(String(req.params.id), parsed.data.ok, parsed.data.result, parsed.data.error);
    if (!handled) {
      res.status(404).json({ error: 'Job not found or expired', code: 'job_not_found' });
      return;
    }
    res.json({ ok: true });
  }),
);

/* ------------------------------------------------------------------ */
/* Protocol detection & model availability tests                       */
/* ------------------------------------------------------------------ */

const PROTOCOL_CANDIDATES: ProviderKind[] = ['openai_compatible', 'openai', 'anthropic', 'gemini'];

adminUpgradeRouter.post(
  '/providers/:id/detect-protocol',
  asyncRoute(async (req, res) => {
    const existing = db.prepare('SELECT * FROM ai_providers WHERE id = ?').get(String(req.params.id)) as Record<string, any> | undefined;
    if (!existing) fail(404, 'Provider not found', 'provider_not_found');
    const apiKey = decryptSecret(existing.api_key_enc);
    if (!apiKey) fail(400, 'Add an API key before detecting the protocol', 'missing_key');
    const base = { baseUrl: existing.base_url, apiKey, name: existing.name, viaAgent: existing.scope === 'local' } as ProviderConfig;
    const attempts: Array<{ kind: ProviderKind; ok: boolean; error?: string }> = [];
    let detected: ProviderKind | null = null;
    for (const kind of PROTOCOL_CANDIDATES) {
      try {
        await listProviderModels({ ...base, kind });
        detected = kind;
        attempts.push({ kind, ok: true });
        break;
      } catch (err) {
        attempts.push({ kind, ok: false, error: (err instanceof Error ? err.message : 'failed').slice(0, 200) });
      }
    }
    const at = nowIso();
    if (detected) {
      db.prepare(
        'UPDATE ai_providers SET detected_kind = ?, detected_at = ?, last_test_at = ?, last_test_ok = 1, last_test_error = NULL, kind = CASE WHEN protocol_auto = 1 THEN ? ELSE kind END WHERE id = ?',
      ).run(detected, at, at, detected, existing.id);
    } else {
      db.prepare('UPDATE ai_providers SET detected_at = ?, last_test_at = ?, last_test_ok = 0, last_test_error = ? WHERE id = ?').run(
        at,
        at,
        'Could not detect a compatible protocol. Check the Base URL and API key, or select the protocol manually.',
        existing.id,
      );
    }
    const saved = db.prepare('SELECT * FROM ai_providers WHERE id = ?').get(existing.id) as Record<string, any>;
    res.json({
      detected,
      applied: Boolean(detected && existing.protocol_auto === 1),
      protocolAuto: saved.protocol_auto === 1,
      kind: saved.kind,
      enabled: saved.enabled === 1,
      attempts,
      error: detected ? null : 'No supported protocol responded at this endpoint',
    });
  }),
);

adminUpgradeRouter.post(
  '/providers/:id/test-model',
  asyncRoute(async (req, res) => {
    const parsed = z.object({ modelId: z.string().min(1) }).safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'modelId is required', 'invalid_input');
    const row = db
      .prepare(
        `SELECT m.*, p.kind AS provider_kind, p.base_url, p.api_key_enc, p.name AS provider_name, p.scope AS provider_scope,
                p.enabled AS provider_enabled
         FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id WHERE m.provider_id = ? AND (m.id = ? OR m.model_id = ?) LIMIT 1`,
      )
      .get(String(req.params.id), parsed.data.modelId, parsed.data.modelId) as Record<string, any> | undefined;
    if (!row) fail(404, 'Model not found on this provider', 'model_not_found');
    const started = Date.now();
    let text = '';
    try {
      const provider = providerModelConfig(row as any);
      for await (const chunk of streamCompletion(provider, {
        model: row.model_id,
        messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
        maxOutput: 16,
        temperature: 0,
      })) {
        text += chunk;
        if (text.length > 200) break;
      }
      res.json({
        connectivity: { ok: true, latencyMs: Date.now() - started, sample: text.slice(0, 120) },
        activation: { providerEnabled: row.provider_enabled === 1, modelEnabled: row.enabled === 1, availableForChat: row.provider_enabled === 1 && row.enabled === 1 },
        note: 'Testing never changes provider or model activation.',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Model request failed';
      res.status(502).json({
        connectivity: { ok: false, latencyMs: Date.now() - started, error: message.slice(0, 400) },
        activation: { providerEnabled: row.provider_enabled === 1, modelEnabled: row.enabled === 1, availableForChat: row.provider_enabled === 1 && row.enabled === 1 },
        note: 'Testing never changes provider or model activation.',
      });
    }
  }),
);

/* ------------------------------------------------------------------ */
/* Infrastructure, health, backup & recovery                           */
/* ------------------------------------------------------------------ */

const BACKUP_DIR = path.join(DATA_DIR, 'backups');
fs.mkdirSync(BACKUP_DIR, { recursive: true });

const ENV_KEYS = [
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GITHUB_CLIENT_ID',
  'GITHUB_CLIENT_SECRET',
  'MICROSOFT_CLIENT_ID',
  'MICROSOFT_CLIENT_SECRET',
  'APPLE_CLIENT_ID',
  'APPLE_CLIENT_SECRET',
  'OWNER_EMAIL',
  'APP_SECRET',
  'DATA_DIR',
  'DB_FILE',
  'PORT',
  'NODE_ENV',
  'MAX_UPLOAD_BYTES',
];

function listBackups() {
  return fs
    .readdirSync(BACKUP_DIR)
    .filter((f) => f.endsWith('.db'))
    .map((name) => {
      const stat = fs.statSync(path.join(BACKUP_DIR, name));
      return { name, sizeBytes: stat.size, createdAt: stat.mtime.toISOString() };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function validateBackupFile(file: string): { ok: boolean; integrity: string; tables: number; error?: string } {
  let handle: Database.Database | null = null;
  try {
    handle = new Database(file, { readonly: true, fileMustExist: true });
    const integrityRows = handle.pragma('integrity_check') as Array<{ integrity_check: string }>;
    const integrity = String(integrityRows[0]?.integrity_check ?? 'unknown');
    const tables = (handle.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").get() as { n: number }).n;
    return { ok: integrity === 'ok' && tables > 0, integrity, tables };
  } catch (err) {
    return { ok: false, integrity: 'error', tables: 0, error: err instanceof Error ? err.message : 'Invalid backup' };
  } finally {
    handle?.close();
  }
}

function safeBackupName(name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.db$/.test(name) || name.includes('..')) fail(400, 'Invalid backup name', 'invalid_backup_name');
  return path.join(BACKUP_DIR, name);
}

adminUpgradeRouter.get(
  '/infrastructure',
  asyncRoute(async (_req, res) => {
    const started = process.uptime();
    let dbStatus: Record<string, unknown> = { ok: false };
    try {
      const pageCount = (db.pragma('page_count', { simple: true }) as number) ?? 0;
      const pageSize = (db.pragma('page_size', { simple: true }) as number) ?? 0;
      const journalMode = db.pragma('journal_mode', { simple: true });
      const freePages = (db.pragma('freelist_count', { simple: true }) as number) ?? 0;
      const dbStat = fs.existsSync(DB_FILE) ? fs.statSync(DB_FILE) : null;
      const walStat = fs.existsSync(`${DB_FILE}-wal`) ? fs.statSync(`${DB_FILE}-wal`) : null;
      const tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ name: string }>;
      const tables = tableRows.map((t) => {
        const count = (db.prepare(`SELECT COUNT(*) AS n FROM "${t.name.replace(/"/g, '""')}"`).get() as { n: number }).n;
        return { name: t.name, rows: count };
      });
      dbStatus = {
        ok: (db.prepare('SELECT 1 AS ok').get() as { ok: number }).ok === 1,
        engine: 'SQLite (better-sqlite3)',
        file: DB_FILE,
        sizeBytes: dbStat?.size ?? 0,
        walSizeBytes: walStat?.size ?? 0,
        pageCount,
        pageSize,
        computedBytes: pageCount * pageSize,
        freePages,
        journalMode,
        schemaVersion: db.pragma('user_version', { simple: true }),
        integrity: String((db.pragma('quick_check') as Array<{ quick_check: string }>)[0]?.quick_check ?? 'unknown'),
        tables,
      };
    } catch (err) {
      dbStatus = { ok: false, engine: 'SQLite', error: err instanceof Error ? err.message : 'Database check failed' };
    }

    let uploadBytes = 0;
    let uploadFiles = 0;
    try {
      for (const dir of [UPLOAD_DIR]) {
        if (!fs.existsSync(dir)) continue;
        for (const entry of fs.readdirSync(dir)) {
          const p = path.join(dir, entry);
          const st = fs.statSync(p);
          if (st.isFile()) {
            uploadFiles += 1;
            uploadBytes += st.size;
          }
        }
      }
    } catch {
      /* stats unavailable */
    }
    const uploadDbBytes = (db.prepare('SELECT COALESCE(SUM(size), 0) AS s, COUNT(*) AS n FROM uploads').get() as { s: number; n: number });
    const projectFiles = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM project_files').get() as { n: number; bytes: number };
    const errorCount24h = (
      db.prepare('SELECT COUNT(*) AS n FROM error_logs WHERE created_at >= ?').get(new Date(Date.now() - 24 * 3600_000).toISOString()) as { n: number }
    ).n;
    const providers = db
      .prepare('SELECT id, name, kind, scope, enabled, audience, last_test_at, last_test_ok, last_test_error, protocol_auto, detected_kind FROM ai_providers')
      .all() as Array<Record<string, any>>;
    const backupData = listBackups();
    const lastBackup = backupData[0]?.createdAt ?? null;
    const backupStale = !lastBackup || Date.now() - Date.parse(lastBackup) > 7 * 24 * 3600_000;
    const unhealthyProviders = providers.filter((p) => p.last_test_ok === 0);

    const alerts: Array<{ severity: 'warning' | 'critical' | 'info'; message: string; action: string }> = [];
    if (!dbStatus.ok) alerts.push({ severity: 'critical', message: 'Database check failed', action: 'Inspect database logs and disk space' });
    if (backupStale) alerts.push({ severity: backupData.length ? 'warning' : 'info', message: backupData.length ? 'No backup in the last 7 days' : 'No backups yet', action: 'Create a database backup in Database & Backups' });
    if (!agentStatus().online && providers.some((p) => p.scope === 'local')) alerts.push({ severity: 'warning', message: 'Local AI agent is offline', action: 'Start the local agent on the administrator computer' });
    if (unhealthyProviders.length) alerts.push({ severity: 'warning', message: `${unhealthyProviders.length} provider(s) last connection test failed`, action: 'Review provider settings and connectivity' });
    if (errorCount24h > 0) alerts.push({ severity: 'info', message: `${errorCount24h} error log entry(ies) in the last 24 hours`, action: 'Review logs' });

    res.json({
      generatedAt: nowIso(),
      health: {
        status: !dbStatus.ok ? 'critical' : alerts.some((a) => a.severity === 'warning') ? 'degraded' : 'healthy',
        database: dbStatus.ok,
        providerConfigured: providers.filter((p) => p.enabled === 1).length,
        providerEnabled: providers.filter((p) => p.enabled === 1).length,
        providerTestsFailing: unhealthyProviders.length,
        localAgent: agentStatus(),
        backups: { count: backupData.length, lastBackupAt: lastBackup, stale: backupStale },
        recentErrors24h: errorCount24h,
      },
      alerts,
      app: {
        version: process.env.npm_package_version || '2.0.0',
        node: process.version,
        platform: process.platform,
        environment: NODE_ENV,
        uptimeSeconds: Math.floor(started),
        pid: process.pid,
        memory: {
          rssBytes: process.memoryUsage().rss,
          heapUsedBytes: process.memoryUsage().heapUsed,
          heapTotalBytes: process.memoryUsage().heapTotal,
        },
        cpuCount: 1,
        buildTime: process.env.BUILD_TIME || null,
        commit: process.env.GIT_COMMIT || null,
      },
      environment: {
        variables: ENV_KEYS.map((name) => ({
          name,
          configured: Boolean(process.env[name]),
          secret: /SECRET|TOKEN|KEY|PASSWORD|EMAIL/i.test(name),
          value: null,
        })),
        note: 'Only configuration status is exposed. Secret values are never returned.',
      },
      database: dbStatus,
      storage: {
        sqlite: dbStatus,
        dataDir: DATA_DIR,
        uploads: { directory: UPLOAD_DIR, filesOnDisk: uploadFiles, bytesOnDisk: uploadBytes, records: uploadDbBytes.n, recordedBytes: uploadDbBytes.s },
        projectFiles,
        backups: { directory: BACKUP_DIR, count: backupData.length, latest: backupData[0] ?? null },
        persistenceWarning: 'NOVA stores data in its SQLite file and DATA_DIR. If that directory is not persistent, data is lost when the container is recreated. Create regular backups.',
      },
      network: {
        port: PORT,
        bindHost: '0.0.0.0',
        protocol: 'HTTP + Server-Sent Events for chat streaming',
        websocket: { supported: false, note: 'NOVA does not currently use WebSocket endpoints.' },
        note: 'Shows the NOVA application network configuration only; AppJet private platform infrastructure is not exposed.',
      },
      logs: {
        recentErrors: (db.prepare('SELECT id, level, scope, message, meta, user_id, created_at FROM error_logs ORDER BY created_at DESC LIMIT 20').all()),
      },
      providers: providers.map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.kind,
        scope: p.scope,
        enabled: p.enabled === 1,
        audience: p.audience,
        protocolAuto: p.protocol_auto === 1,
        detectedKind: p.detected_kind,
        lastTestAt: p.last_test_at,
        lastTestOk: p.last_test_ok === null ? null : p.last_test_ok === 1,
        lastTestError: p.last_test_error,
      })),
    });
  }),
);

adminUpgradeRouter.get(
  '/infrastructure/logs',
  asyncRoute(async (req, res) => {
    const q = String(req.query.q ?? '').trim();
    const scope = String(req.query.scope ?? '').trim();
    const limit = clamp(Number(req.query.limit ?? 100) || 100, 1, 500);
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (q) {
      clauses.push('(message LIKE ? OR scope LIKE ? OR COALESCE(meta, \'\') LIKE ?)');
      args.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    if (scope) {
      clauses.push('scope = ?');
      args.push(scope);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const logs = db.prepare(`SELECT id, level, scope, message, meta, user_id, created_at FROM error_logs ${where} ORDER BY created_at DESC LIMIT ?`).all(...args, limit);
    const scopes = db.prepare('SELECT DISTINCT scope FROM error_logs ORDER BY scope').all();
    res.json({ logs, scopes });
  }),
);

adminUpgradeRouter.get(
  '/backups',
  asyncRoute(async (_req, res) => {
    const backups = listBackups();
    res.json({
      backups,
      directory: BACKUP_DIR,
      persistent: false,
      warning: 'Backups are stored inside DATA_DIR. Download or copy them elsewhere if the container storage is temporary.',
    });
  }),
);

adminUpgradeRouter.post(
  '/backups',
  asyncRoute(async (req, res) => {
    const label = typeof req.body?.label === 'string' ? req.body.label.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 30) : '';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const name = `nova-${stamp}${label ? `-${label}` : ''}-${crypto.randomBytes(3).toString('hex')}.db`;
    const dest = path.join(BACKUP_DIR, name);
    await db.backup(dest);
    const validation = validateBackupFile(dest);
    if (!validation.ok) fail(500, 'Backup verification failed', 'backup_invalid');
    const stat = fs.statSync(dest);
    res.status(201).json({ backup: { name, sizeBytes: stat.size, createdAt: stat.mtime.toISOString() }, validation });
  }),
);

adminUpgradeRouter.post(
  '/backups/:name/validate',
  asyncRoute(async (req, res) => {
    const file = safeBackupName(String(req.params.name));
    if (!fs.existsSync(file)) fail(404, 'Backup not found', 'backup_not_found');
    res.json({ backup: req.params.name, validation: validateBackupFile(file) });
  }),
);

adminUpgradeRouter.post(
  '/backups/:name/restore',
  asyncRoute(async (req, res) => {
    const name = String(req.params.name);
    const file = safeBackupName(name);
    if (!fs.existsSync(file)) fail(404, 'Backup not found', 'backup_not_found');
    if (req.body?.confirm !== name) fail(400, 'Restore confirmation must exactly match the backup filename', 'confirmation_required');
    const validation = validateBackupFile(file);
    if (!validation.ok) fail(400, `Backup failed validation: ${validation.error || validation.integrity}`, 'backup_invalid');
    // Preserve the current state first so a restore can itself be rolled back.
    const preRestoreName = `pre-restore-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(2).toString('hex')}.db`;
    await db.backup(path.join(BACKUP_DIR, preRestoreName));
    let backupHandle: Database.Database | null = null;
    try {
      backupHandle = new Database(file, { readonly: true, fileMustExist: true });
      const backupTables = backupHandle
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>;
      const currentTables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((t) => t.name),
      );
      db.pragma('foreign_keys = OFF');
      db.prepare('ATTACH DATABASE ? AS bak').run(file);
      try {
        const restoreTx = db.transaction(() => {
          for (const { name: table } of backupTables) {
            const safe = table.replace(/"/g, '""');
            if (!currentTables.has(table)) {
              const createSql = (
                backupHandle!.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql?: string } | undefined
              )?.sql;
              if (createSql) db.exec(createSql);
            }
            const targetCols = (db.prepare(`PRAGMA table_info("${safe}")`).all() as Array<{ name: string }>).map((c) => c.name);
            const sourceCols = new Set(
              (backupHandle!.prepare(`PRAGMA table_info("${safe}")`).all() as Array<{ name: string }>).map((c) => c.name),
            );
            const cols = targetCols.filter((c) => sourceCols.has(c));
            if (!cols.length) continue;
            const colList = cols.map((c) => `"${c.replace(/"/g, '""')}"`).join(', ');
            db.prepare(`DELETE FROM "${safe}"`).run();
            db.prepare(`INSERT INTO "${safe}" (${colList}) SELECT ${colList} FROM bak."${safe}"`).run();
          }
        });
        restoreTx();
      } finally {
        db.exec('DETACH DATABASE bak');
      }
      db.pragma('foreign_keys = ON');
      db.pragma('journal_mode = WAL');
      db.pragma('busy_timeout = 5000');
      const fkViolations = db.pragma('foreign_key_check') as Array<{ table: string }>;
      if (fkViolations.length > 0) throw new Error(`Restored data failed foreign-key check (${fkViolations[0]?.table ?? 'unknown table'})`);
      const ok = (db.prepare('SELECT 1 AS ok').get() as { ok: number }).ok === 1;
      if (!ok) throw new Error('Restored database did not respond');
      backupHandle?.close();
      backupHandle = null;
      logError('admin.backup_restore', `Restored database from backup ${name}`, { backup: name, preRestore: preRestoreName }, req.user!.id);
      res.json({ ok: true, restored: name, safetyBackup: preRestoreName, validation });
    } catch (err) {
      backupHandle?.close();
      fail(500, `Restore failed: ${err instanceof Error ? err.message : 'unknown error'}`, 'restore_failed');
    }
  }),
);

/* ------------------------------------------------------------------ */
/* Fallback routing                                                    */
/* ------------------------------------------------------------------ */

interface RoutingConfig {
  enabled: boolean;
  primaryModelId: string | null;
  fallbacks: Array<{ modelRowId: string; priority: number }>;
  triggers: { providerFailure: boolean; modelUnavailable: boolean; timeout: boolean; rateLimited: boolean };
}

function readRouting(): RoutingConfig {
  const raw = getSetting('fallback_config', '');
  if (!raw) {
    return {
      enabled: false,
      primaryModelId: null,
      fallbacks: [],
      triggers: { providerFailure: true, modelUnavailable: true, timeout: true, rateLimited: true },
    };
  }
  try {
    const p = JSON.parse(raw);
    return {
      enabled: Boolean(p.enabled),
      primaryModelId: p.primaryModelId ?? null,
      fallbacks: Array.isArray(p.fallbacks) ? p.fallbacks.map((f: any, i: number) => ({ modelRowId: String(f.modelRowId), priority: Number(f.priority ?? i) })) : [],
      triggers: {
        providerFailure: p.triggers?.providerFailure !== false,
        modelUnavailable: p.triggers?.modelUnavailable !== false,
        timeout: p.triggers?.timeout !== false,
        rateLimited: p.triggers?.rateLimited !== false,
      },
    };
  } catch {
    return readRoutingFromEmpty();
  }
}

function readRoutingFromEmpty(): RoutingConfig {
  return { enabled: false, primaryModelId: null, fallbacks: [], triggers: { providerFailure: true, modelUnavailable: true, timeout: true, rateLimited: true } };
}

adminUpgradeRouter.get(
  '/routing',
  asyncRoute(async (_req, res) => {
    const config = readRouting();
    const models = db.prepare('SELECT m.id, m.model_id, m.display_name, m.enabled, p.name AS provider_name, p.enabled AS provider_enabled FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id ORDER BY p.name, m.display_name').all();
    const events = db.prepare('SELECT * FROM fallback_events ORDER BY created_at DESC LIMIT 50').all();
    res.json({ config, models, events });
  }),
);

adminUpgradeRouter.put(
  '/routing',
  asyncRoute(async (req, res) => {
    const parsed = z
      .object({
        enabled: z.boolean(),
        primaryModelId: z.string().nullable().optional(),
        fallbacks: z.array(z.object({ modelRowId: z.string().min(1), priority: z.number().int().min(0).max(100).optional() })).max(8).optional(),
        triggers: z
          .object({ providerFailure: z.boolean().optional(), modelUnavailable: z.boolean().optional(), timeout: z.boolean().optional(), rateLimited: z.boolean().optional() })
          .optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'Invalid routing configuration', 'invalid_input');
    const primary = requireModel(parsed.data.primaryModelId ?? null, 'primaryModelId');
    const fallbacks = (parsed.data.fallbacks ?? [])
      .map((f, i) => ({ modelRowId: requireModel(f.modelRowId, 'fallbacks')!, priority: f.priority ?? i }))
      .sort((a, b) => a.priority - b.priority);
    const seen = new Set<string>();
    for (const f of fallbacks) {
      if (f.modelRowId === primary) fail(400, 'A fallback cannot be the primary model', 'invalid_fallback');
      if (seen.has(f.modelRowId)) fail(400, 'Duplicate fallback model', 'invalid_fallback');
      seen.add(f.modelRowId);
    }
    const config: RoutingConfig = {
      enabled: parsed.data.enabled,
      primaryModelId: primary,
      fallbacks,
      triggers: {
        providerFailure: parsed.data.triggers?.providerFailure !== false,
        modelUnavailable: parsed.data.triggers?.modelUnavailable !== false,
        timeout: parsed.data.triggers?.timeout !== false,
        rateLimited: parsed.data.triggers?.rateLimited !== false,
      },
    };
    setSetting('fallback_config', JSON.stringify(config));
    res.json({ config });
  }),
);

adminUpgradeRouter.get(
  '/routing/events',
  asyncRoute(async (_req, res) => {
    const events = db
      .prepare(
        `SELECT e.*, pm.model_id AS primary_model_code, um.model_id AS used_model_code
         FROM fallback_events e
         LEFT JOIN ai_models pm ON pm.id = e.primary_model_id
         LEFT JOIN ai_models um ON um.id = e.used_model_id
         ORDER BY e.created_at DESC LIMIT 200`,
      )
      .all();
    res.json({ events });
  }),
);

/* ------------------------------------------------------------------ */
/* Model Evaluation Lab                                                */
/* ------------------------------------------------------------------ */

adminUpgradeRouter.get(
  '/eval',
  asyncRoute(async (_req, res) => {
    const runs = (db.prepare('SELECT * FROM eval_runs ORDER BY created_at DESC LIMIT 20').all() as Array<Record<string, any>>).map((r) => ({
      ...r,
      results: JSON.parse(String(r.results || '[]')),
    }));
    const models = db
      .prepare(
        `SELECT m.id, m.model_id, m.display_name, m.enabled, m.context_window, m.max_output,
                p.id AS provider_id, p.name AS provider_name, p.kind AS provider_kind, p.enabled AS provider_enabled,
                p.scope AS provider_scope, p.audience AS provider_audience, p.last_test_ok
         FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id ORDER BY p.name, m.display_name`,
      )
      .all();
    res.json({ runs, models });
  }),
);

adminUpgradeRouter.post(
  '/eval',
  asyncRoute(async (req, res) => {
    const parsed = z
      .object({
        prompt: z.string().min(1).max(4000),
        modelRefs: z.array(z.string().min(1)).min(1).max(6),
        maxTokens: z.number().int().min(16).max(512).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'Provide a prompt and 1-6 models', 'invalid_input');
    const maxTokens = parsed.data.maxTokens ?? 256;
    const runId = newId('eval');
    const createdAt = nowIso();
    db.prepare('INSERT INTO eval_runs (id, created_by, prompt, max_tokens, status, results, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      runId,
      req.user!.id,
      parsed.data.prompt,
      maxTokens,
      'running',
      '[]',
      createdAt,
    );
    const results: Array<Record<string, unknown>> = [];
    for (const ref of parsed.data.modelRefs) {
      const row = db
        .prepare(
          `SELECT m.id, m.model_id, m.display_name, m.enabled, m.max_output, p.name AS provider_name, p.kind AS provider_kind,
                  p.base_url, p.api_key_enc, p.enabled AS provider_enabled, p.scope AS provider_scope
           FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id WHERE m.id = ? OR m.model_id = ? LIMIT 1`,
        )
        .get(ref, ref) as Record<string, any> | undefined;
      if (!row) {
        results.push({ modelRef: ref, modelRowId: null, displayName: ref, error: 'Model not found', ok: false });
        continue;
      }
      const base = {
        modelRef: row.model_id,
        modelRowId: row.id,
        displayName: row.display_name,
        providerName: row.provider_name,
        providerEnabled: row.provider_enabled === 1,
        modelEnabled: row.enabled === 1,
      };
      const started = Date.now();
      let output = '';
      let tokensOut = 0;
      try {
        const config = providerModelConfig(row as any);
        for await (const chunk of streamCompletion(config, {
          model: row.model_id,
          messages: [{ role: 'user', content: parsed.data.prompt }],
          maxOutput: Math.min(maxTokens, row.max_output || maxTokens),
          temperature: 0.2,
        })) {
          output += chunk;
          if (output.length > 12000) break;
        }
        tokensOut = estimateTokens(output);
        results.push({ ...base, ok: true, output, latencyMs: Date.now() - started, tokensOut, completedAt: nowIso() });
      } catch (err) {
        results.push({
          ...base,
          ok: false,
          error: err instanceof Error ? err.message.slice(0, 500) : 'Evaluation failed',
          output: '',
          latencyMs: Date.now() - started,
          completedAt: nowIso(),
        });
      }
    }
    const completedAt = nowIso();
    db.prepare('UPDATE eval_runs SET status = ?, results = ?, completed_at = ? WHERE id = ?').run('complete', JSON.stringify(results), completedAt, runId);
    res.status(201).json({ run: { id: runId, prompt: parsed.data.prompt, maxTokens, createdAt, completedAt, results } });
  }),
);

/* ------------------------------------------------------------------ */
/* Cost & Usage Intelligence                                           */
/* ------------------------------------------------------------------ */

adminUpgradeRouter.get(
  '/usage',
  asyncRoute(async (req, res) => {
    const from = typeof req.query.from === 'string' && !Number.isNaN(Date.parse(req.query.from)) ? new Date(req.query.from).toISOString() : new Date(Date.now() - 30 * 24 * 3600_000).toISOString();
    const to = typeof req.query.to === 'string' && !Number.isNaN(Date.parse(req.query.to)) ? new Date(req.query.to).toISOString() : new Date(Date.now() + 60_000).toISOString();
    const userId = typeof req.query.userId === 'string' ? req.query.userId : '';
    const providerId = typeof req.query.providerId === 'string' ? req.query.providerId : '';
    const modelId = typeof req.query.modelId === 'string' ? req.query.modelId : '';
    const clauses = ['e.created_at >= ?', 'e.created_at <= ?'];
    const args: unknown[] = [from, to];
    if (userId) {
      clauses.push('e.user_id = ?');
      args.push(userId);
    }
    if (providerId) {
      clauses.push('e.provider_id = ?');
      args.push(providerId);
    }
    if (modelId) {
      clauses.push('(e.model_id = ? OR e.model_ref = ?)');
      args.push(modelId, modelId);
    }
    const where = clauses.join(' AND ');
    const baseSql = `FROM usage_events e
      LEFT JOIN users u ON u.id = e.user_id
      LEFT JOIN ai_providers p ON p.id = e.provider_id
      LEFT JOIN ai_models m ON m.id = COALESCE(e.model_id, (SELECT mm.id FROM ai_models mm WHERE mm.model_id = e.model_ref LIMIT 1))`;
    const rows = db
      .prepare(
        `SELECT e.id, e.user_id, u.email, e.provider_id, p.name AS provider_name, e.model_ref, e.model_id, m.model_id AS model_code,
                m.display_name AS model_name, m.input_price_per_million, m.output_price_per_million,
                e.conversation_id, e.kind, e.engine, e.tokens_in, e.tokens_out, e.ok, e.error,
                e.token_source, e.cost_micros, e.cost_source, e.created_at
         ${baseSql} WHERE ${where} ORDER BY e.created_at DESC LIMIT 5000`,
      )
      .all(...args) as Array<Record<string, any>>;

    const summary = { requests: 0, success: 0, failed: 0, tokensIn: 0, tokensOut: 0, costMicros: 0, pricedRequests: 0, unpricedRequests: 0, estimatedTokenRequests: 0, providerTokenRequests: 0 };
    const users = new Map<string, any>();
    const providers = new Map<string, any>();
    const models = new Map<string, any>();
    const days = new Map<string, any>();
    const bump = (map: Map<string, any>, key: string, base: any, row: Record<string, any>) => {
      let item = map.get(key);
      if (!item) {
        item = { ...base, requests: 0, success: 0, failed: 0, tokensIn: 0, tokensOut: 0, tokensTotal: 0, costMicros: 0, pricedRequests: 0, unpricedRequests: 0 };
        map.set(key, item);
      }
      addToBucket(item, row);
    };
    const addToBucket = (b: any, row: Record<string, any>) => {
      b.requests += 1;
      if (row.ok === 1) b.success += 1;
      else b.failed += 1;
      b.tokensIn += row.tokens_in || 0;
      b.tokensOut += row.tokens_out || 0;
      b.tokensTotal = (b.tokensTotal || 0) + (row.tokens_in || 0) + (row.tokens_out || 0);
      if (row.cost_source === 'pricing' && row.cost_micros > 0) {
        b.costMicros += row.cost_micros;
        b.pricedRequests += 1;
      } else {
        b.unpricedRequests += 1;
      }
    };
    for (const row of rows) {
      summary.requests += 1;
      if (row.ok === 1) summary.success += 1;
      else summary.failed += 1;
      summary.tokensIn += row.tokens_in || 0;
      summary.tokensOut += row.tokens_out || 0;
      if (row.cost_source === 'pricing') {
        summary.pricedRequests += 1;
        summary.costMicros += row.cost_micros || 0;
      } else summary.unpricedRequests += 1;
      if (row.token_source === 'provider') summary.providerTokenRequests += 1;
      else summary.estimatedTokenRequests += 1;
      bump(users, row.user_id || 'unknown', { userId: row.user_id || null, email: row.email || 'Deleted / unknown user' }, row);
      bump(providers, row.provider_id || 'unknown', { providerId: row.provider_id || null, providerName: row.provider_name || 'Unknown provider' }, row);
      const mkey = row.model_id || row.model_ref || 'unknown';
      bump(models, mkey, { modelId: mkey, modelCode: row.model_code || row.model_ref || mkey, displayName: row.model_name || row.model_ref || 'Unknown model', pricingConfigured: row.input_price_per_million !== null || row.output_price_per_million !== null }, row);
      bump(days, String(row.created_at).slice(0, 10), { day: String(row.created_at).slice(0, 10) }, row);
    }
    const toArr = (map: Map<string, any>) => [...map.values()].sort((a, b) => b.requests - a.requests);
    const filtered = Boolean(userId || providerId || modelId);
    res.json({
      range: { from, to },
      filters: { userId, providerId, modelId },
      truncated: rows.length === 5000,
      summary,
      byUser: toArr(users),
      byProvider: toArr(providers),
      byModel: toArr(models),
      trends: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
      efficiency: toArr(models).map((m) => ({
        modelId: m.modelId,
        modelCode: m.modelCode,
        displayName: m.displayName,
        successRate: m.requests ? m.success / m.requests : null,
        avgTokensPerRequest: m.requests ? Math.round((m.tokensIn + m.tokensOut) / m.requests) : null,
        avgCostMicrosPerRequest: m.pricedRequests ? Math.round(m.costMicros / m.pricedRequests) : null,
      })),
      creditsReadiness: {
        trackingEnabled: true,
        paymentsEnabled: false,
        deductionsEnabled: false,
        note: filtered ? 'Filtered view' : 'Usage is recorded per user, provider, model and request. No payments or credit deductions are active.',
        accounts: (db.prepare('SELECT COUNT(*) AS n FROM credit_accounts').get() as { n: number }).n,
      },
    });
  }),
);
