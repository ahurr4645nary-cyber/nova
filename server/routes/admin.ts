import { Router } from 'express';
import { z } from 'zod';
import { db, getSetting, logError, publicSettings, setSetting } from '../db.js';
import { requireAdmin, isAdmin } from '../auth.js';
import { asyncRoute, fail, nowIso, clamp } from '../util.js';
import { decryptSecret, encryptSecret, maskSecret, newId } from '../crypto.js';
import { listProviderModels, ProviderError, type ProviderKind } from '../ai.js';
import { oauthAvailability } from '../oauth.js';
import { LIMITS } from '../env.js';

export const adminRouter = Router();
adminRouter.use(requireAdmin);

const PROVIDER_KINDS: ProviderKind[] = ['openai', 'openai_compatible', 'anthropic', 'gemini'];

function providerRow(id: string) {
  const row = db.prepare('SELECT * FROM ai_providers WHERE id = ?').get(id) as
    | { id: string; kind: ProviderKind; name: string; base_url: string | null; api_key_enc: string | null; enabled: number; created_at: string; updated_at: string }
    | undefined;
  if (!row) fail(404, 'AI provider not found', 'provider_not_found');
  return row;
}

function safeProvider(row: { id: string; kind: string; name: string; base_url: string | null; api_key_enc: string | null; enabled: number; created_at: string }) {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    baseUrl: row.base_url,
    enabled: row.enabled === 1,
    hasKey: Boolean(row.api_key_enc),
    maskedKey: maskSecret(decryptSecret(row.api_key_enc)),
    createdAt: row.created_at,
  };
}

adminRouter.get(
  '/overview',
  asyncRoute(async (_req, res) => {
    const count = (sql: string, ...params: unknown[]) => (db.prepare(sql).get(...params) as { n: number }).n;
    const providers = db.prepare('SELECT * FROM ai_providers ORDER BY created_at ASC').all() as Array<Parameters<typeof safeProvider>[0]>;
    const models = db
      .prepare(
        `SELECT m.*, p.name AS provider_name FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id
         ORDER BY m.is_default DESC, p.name ASC, m.display_name ASC`,
      )
      .all();
    res.json({
      stats: {
        users: count('SELECT COUNT(*) AS n FROM users'),
        projects: count('SELECT COUNT(*) AS n FROM projects'),
        conversations: count('SELECT COUNT(*) AS n FROM conversations'),
        messages: count('SELECT COUNT(*) AS n FROM messages'),
        uploads: count('SELECT COUNT(*) AS n FROM uploads'),
        enabledModels: count('SELECT COUNT(*) AS n FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id WHERE m.enabled = 1 AND p.enabled = 1'),
      },
      providers: providers.map(safeProvider),
      models,
      settings: {
        platformName: getSetting('platform_name', 'NOVA AI STUDIO 2.0'),
        logoUrl: getSetting('platform_logo_url', ''),
        defaultTheme: getSetting('default_theme', 'dark'),
        registrationEnabled: getSetting('registration_enabled', 'true') === 'true',
        systemPrompt: getSetting('system_prompt', ''),
        temperature: Number(getSetting('temperature', '0.7')),
        maxUploadMb: Number(getSetting('max_upload_mb', '25')),
      },
      integrations: {
        oauth: oauthAvailability(),
        githubConnect: Boolean(process.env.GITHUB_CONNECT_CLIENT_ID && process.env.GITHUB_CONNECT_CLIENT_SECRET),
      },
      limits: LIMITS,
      usage: db
        .prepare(
          `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS requests,
                  COALESCE(SUM(tokens_in), 0) AS tokens_in, COALESCE(SUM(tokens_out), 0) AS tokens_out,
                  COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS failures
           FROM usage_events WHERE created_at >= ? GROUP BY day ORDER BY day DESC LIMIT 14`,
        )
        .all(new Date(Date.now() - 14 * 86400000).toISOString()),
    });
  }),
);

const providerSchema = z.object({
  kind: z.enum(['openai', 'openai_compatible', 'anthropic', 'gemini']),
  name: z.string().min(1).max(80),
  baseUrl: z.string().max(500).optional().nullable(),
  apiKey: z.string().max(500).optional().nullable(),
  enabled: z.boolean().optional(),
});

adminRouter.post(
  '/providers',
  asyncRoute(async (req, res) => {
    const parsed = providerSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'Provider name and kind are required', 'invalid_input');
    if (!PROVIDER_KINDS.includes(parsed.data.kind)) fail(400, 'Unsupported provider kind', 'invalid_kind');
    const id = newId('prv');
    const now = nowIso();
    db.prepare(
      `INSERT INTO ai_providers (id, kind, name, base_url, api_key_enc, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      parsed.data.kind,
      parsed.data.name.trim(),
      parsed.data.baseUrl?.trim() || null,
      parsed.data.apiKey ? encryptSecret(parsed.data.apiKey.trim()) : null,
      parsed.data.enabled === false ? 0 : 1,
      now,
      now,
    );
    res.status(201).json({ provider: safeProvider(providerRow(id)) });
  }),
);

adminRouter.patch(
  '/providers/:id',
  asyncRoute(async (req, res) => {
    const existing = providerRow(String(req.params.id));
    const parsed = providerSchema.partial().safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'Invalid provider update', 'invalid_input');
    const nextKey = parsed.data.apiKey === undefined ? existing.api_key_enc : parsed.data.apiKey ? encryptSecret(parsed.data.apiKey.trim()) : null;
    db.prepare('UPDATE ai_providers SET name = ?, base_url = ?, api_key_enc = ?, enabled = ?, kind = ?, updated_at = ? WHERE id = ?').run(
      parsed.data.name?.trim() || existing.name,
      parsed.data.baseUrl === undefined ? existing.base_url : parsed.data.baseUrl?.trim() || null,
      nextKey,
      parsed.data.enabled === undefined ? existing.enabled : parsed.data.enabled ? 1 : 0,
      parsed.data.kind ?? existing.kind,
      nowIso(),
      existing.id,
    );
    res.json({ provider: safeProvider(providerRow(existing.id)) });
  }),
);

adminRouter.delete(
  '/providers/:id',
  asyncRoute(async (req, res) => {
    const existing = providerRow(String(req.params.id));
    db.prepare('DELETE FROM ai_providers WHERE id = ?').run(existing.id);
    res.json({ ok: true });
  }),
);

adminRouter.post(
  '/providers/:id/test',
  asyncRoute(async (req, res) => {
    const existing = providerRow(String(req.params.id));
    const apiKey = decryptSecret(existing.api_key_enc);
    if (!apiKey) fail(400, 'This provider has no API key yet', 'missing_key');
    try {
      const models = await listProviderModels({ kind: existing.kind, baseUrl: existing.base_url, apiKey, name: existing.name });
      db.prepare('UPDATE ai_providers SET updated_at = ? WHERE id = ?').run(nowIso(), existing.id);
      res.json({ ok: true, modelCount: models.length, models: models.slice(0, 200) });
    } catch (err) {
      const message = err instanceof ProviderError ? err.message : err instanceof Error ? err.message : 'Provider test failed';
      logError('admin.provider_test', message, { provider: existing.name }, req.user!.id);
      fail(502, message, 'provider_test_failed');
    }
  }),
);

const modelSchema = z.object({
  modelId: z.string().min(1).max(200),
  displayName: z.string().min(1).max(120),
  contextWindow: z.number().int().min(1000).max(2_000_000).optional(),
  maxOutput: z.number().int().min(256).max(200_000).optional(),
  enabled: z.boolean().optional(),
});

adminRouter.post(
  '/providers/:id/models',
  asyncRoute(async (req, res) => {
    const provider = providerRow(String(req.params.id));
    const parsed = modelSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'Model id and display name are required', 'invalid_input');
    const existing = db
      .prepare('SELECT id FROM ai_models WHERE provider_id = ? AND model_id = ?')
      .get(provider.id, parsed.data.modelId.trim()) as { id: string } | undefined;
    if (existing) fail(409, 'This model already exists for the provider', 'model_exists');
    const id = newId('mdl');
    const isFirst = (db.prepare('SELECT COUNT(*) AS n FROM ai_models').get() as { n: number }).n === 0;
    db.prepare(
      `INSERT INTO ai_models (id, provider_id, model_id, display_name, enabled, context_window, max_output, is_default, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      provider.id,
      parsed.data.modelId.trim(),
      parsed.data.displayName.trim(),
      parsed.data.enabled === false ? 0 : 1,
      parsed.data.contextWindow ?? 128000,
      parsed.data.maxOutput ?? 8192,
      isFirst ? 1 : 0,
      nowIso(),
    );
    res.status(201).json({ model: db.prepare('SELECT * FROM ai_models WHERE id = ?').get(id) });
  }),
);

adminRouter.patch(
  '/models/:id',
  asyncRoute(async (req, res) => {
    const row = db.prepare('SELECT * FROM ai_models WHERE id = ?').get(String(req.params.id)) as
      | { id: string; model_id: string; display_name: string; enabled: number; context_window: number; max_output: number }
      | undefined;
    if (!row) fail(404, 'Model not found', 'model_not_found');
    const parsed = modelSchema.partial().safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'Invalid model update', 'invalid_input');
    db.prepare('UPDATE ai_models SET display_name = ?, enabled = ?, context_window = ?, max_output = ? WHERE id = ?').run(
      parsed.data.displayName?.trim() || row.display_name,
      parsed.data.enabled === undefined ? row.enabled : parsed.data.enabled ? 1 : 0,
      parsed.data.contextWindow ?? row.context_window,
      parsed.data.maxOutput ?? row.max_output,
      row.id,
    );
    res.json({ model: db.prepare('SELECT * FROM ai_models WHERE id = ?').get(row.id) });
  }),
);

adminRouter.delete(
  '/models/:id',
  asyncRoute(async (req, res) => {
    db.prepare('DELETE FROM ai_models WHERE id = ?').run(String(req.params.id));
    res.json({ ok: true });
  }),
);

adminRouter.post(
  '/models/:id/default',
  asyncRoute(async (req, res) => {
    const row = db.prepare('SELECT id FROM ai_models WHERE id = ?').get(String(req.params.id));
    if (!row) fail(404, 'Model not found', 'model_not_found');
    const tx = db.transaction(() => {
      db.prepare('UPDATE ai_models SET is_default = 0').run();
      db.prepare('UPDATE ai_models SET is_default = 1 WHERE id = ?').run(String(req.params.id));
    });
    tx();
    res.json({ ok: true });
  }),
);

const settingsSchema = z.object({
  platformName: z.string().min(1).max(80).optional(),
  logoUrl: z.string().max(2000).optional(),
  defaultTheme: z.enum(['dark', 'light']).optional(),
  registrationEnabled: z.boolean().optional(),
  systemPrompt: z.string().max(8000).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxUploadMb: z.number().min(1).max(200).optional(),
});

adminRouter.patch(
  '/settings',
  asyncRoute(async (req, res) => {
    const parsed = settingsSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, parsed.error.issues[0]?.message ?? 'Invalid settings', 'invalid_input');
    const data = parsed.data;
    const tx = db.transaction(() => {
      if (data.platformName !== undefined) setSetting('platform_name', data.platformName.trim());
      if (data.logoUrl !== undefined) setSetting('platform_logo_url', data.logoUrl.trim());
      if (data.defaultTheme !== undefined) setSetting('default_theme', data.defaultTheme);
      if (data.registrationEnabled !== undefined) setSetting('registration_enabled', data.registrationEnabled ? 'true' : 'false');
      if (data.systemPrompt !== undefined) setSetting('system_prompt', data.systemPrompt);
      if (data.temperature !== undefined) setSetting('temperature', String(data.temperature));
      if (data.maxUploadMb !== undefined) setSetting('max_upload_mb', String(data.maxUploadMb));
    });
    tx();
    res.json({ settings: publicSettings(), admin: { systemPrompt: getSetting('system_prompt'), temperature: Number(getSetting('temperature', '0.7')) } });
  }),
);

adminRouter.get(
  '/users',
  asyncRoute(async (req, res) => {
    const limit = clamp(Number(req.query.limit ?? 25), 1, 100);
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
    const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const rows = db
      .prepare(
        `SELECT u.id, u.email, u.username, u.role, u.avatar_url, u.locale, u.theme, u.created_at,
                (SELECT COUNT(*) FROM projects p WHERE p.owner_id = u.id) AS projects,
                (SELECT COUNT(*) FROM conversations c WHERE c.owner_id = u.id) AS conversations
         FROM users u ${search ? 'WHERE u.email LIKE ? OR u.username LIKE ?' : ''}
         ORDER BY u.created_at ASC LIMIT ? OFFSET ?`,
      )
      .all(...(search ? [`%${search}%`, `%${search}%`, limit, offset] : [limit, offset]));
    const total = (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
    res.json({ users: rows, total, limit, offset });
  }),
);

adminRouter.patch(
  '/users/:id',
  asyncRoute(async (req, res) => {
    const schema = z.object({ role: z.enum(['owner', 'admin', 'user']) });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'A valid role is required', 'invalid_input');
    const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(String(req.params.id)) as { id: string; role: string } | undefined;
    if (!target) fail(404, 'User not found', 'user_not_found');
    if (req.user!.role !== 'owner') fail(403, 'Only the platform owner can change roles', 'forbidden');
    if (target.role === 'owner') fail(400, 'The platform owner role cannot be changed', 'protected_owner');
    if (parsed.data.role === 'owner') fail(400, 'Only the first registered account can hold the owner role', 'protected_owner');
    db.prepare('UPDATE users SET role = ?, updated_at = ? WHERE id = ?').run(parsed.data.role, nowIso(), target.id);
    res.json({ ok: true });
  }),
);

adminRouter.delete(
  '/users/:id',
  asyncRoute(async (req, res) => {
    if (req.user!.role !== 'owner') fail(403, 'Only the platform owner can delete accounts', 'forbidden');
    const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(String(req.params.id)) as { id: string; role: string } | undefined;
    if (!target) fail(404, 'User not found', 'user_not_found');
    if (target.role === 'owner') fail(400, 'The platform owner account cannot be deleted', 'protected_owner');
    db.prepare('DELETE FROM users WHERE id = ?').run(target.id);
    res.json({ ok: true });
  }),
);

adminRouter.get(
  '/logs',
  asyncRoute(async (req, res) => {
    const limit = clamp(Number(req.query.limit ?? 50), 1, 200);
    const rows = db.prepare('SELECT * FROM error_logs ORDER BY created_at DESC LIMIT ?').all(limit);
    res.json({ logs: rows });
  }),
);

adminRouter.get(
  '/status',
  asyncRoute(async (req, res) => {
    let dbOk = true;
    try {
      db.prepare('SELECT 1').get();
    } catch {
      dbOk = false;
    }
    const enabledModels = (db
      .prepare('SELECT COUNT(*) AS n FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id WHERE m.enabled = 1 AND p.enabled = 1')
      .get() as { n: number }).n;
    res.json({
      db: dbOk ? 'ok' : 'error',
      uptimeSeconds: Math.round(process.uptime()),
      memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      enabledModels,
      admin: isAdmin(req.user),
      node: process.version,
    });
  }),
);
