import Database from 'better-sqlite3';
import { DB_FILE, IS_PROD } from './env.js';

export const db = new Database(DB_FILE);

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

/**
 * Schema migrations. Each entry runs once, tracked through PRAGMA user_version.
 * Never edit a shipped migration; append a new one.
 */
const MIGRATIONS: Array<(d: Database.Database) => void> = [
  (d) => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE COLLATE NOCASE,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT,
        avatar_url TEXT,
        role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('owner','admin','user')),
        locale TEXT NOT NULL DEFAULT 'en' CHECK (locale IN ('en','ar')),
        theme TEXT NOT NULL DEFAULT 'dark' CHECK (theme IN ('dark','light')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      -- Database-level guarantee: at most one initial owner can ever exist.
      CREATE UNIQUE INDEX IF NOT EXISTS users_single_owner ON users(role) WHERE role = 'owner';

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        user_agent TEXT
      );
      CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

      CREATE TABLE IF NOT EXISTS oauth_accounts (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        provider_user_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (provider, provider_user_id)
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        template TEXT NOT NULL DEFAULT 'blank',
        preview_path TEXT NOT NULL DEFAULT 'index.html',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS projects_owner_idx ON projects(owner_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS project_files (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        is_binary INTEGER NOT NULL DEFAULT 0,
        size INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, path)
      );
      CREATE INDEX IF NOT EXISTS project_files_project_idx ON project_files(project_id, path);

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        title TEXT NOT NULL DEFAULT 'New conversation',
        model_ref TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_message_at TEXT
      );
      CREATE INDEX IF NOT EXISTS conversations_owner_idx ON conversations(owner_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
        content TEXT NOT NULL DEFAULT '',
        model_ref TEXT,
        provider_id TEXT,
        status TEXT NOT NULL DEFAULT 'complete' CHECK (status IN ('complete','error','streaming')),
        error TEXT,
        client_request_id TEXT,
        tokens_in INTEGER NOT NULL DEFAULT 0,
        tokens_out INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_conversation_idx ON messages(conversation_id, created_at);
      -- Idempotency: one stored user message per client request id per conversation.
      CREATE UNIQUE INDEX IF NOT EXISTS messages_idempotency
        ON messages(conversation_id, client_request_id) WHERE client_request_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS ai_providers (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('openai','openai_compatible','anthropic','gemini')),
        name TEXT NOT NULL,
        base_url TEXT,
        api_key_enc TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ai_models (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL REFERENCES ai_providers(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        context_window INTEGER NOT NULL DEFAULT 16000,
        max_output INTEGER NOT NULL DEFAULT 4096,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE (provider_id, model_id)
      );

      CREATE TABLE IF NOT EXISTS github_connections (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        login TEXT NOT NULL,
        access_token_enc TEXT NOT NULL,
        scope TEXT,
        connected_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS uploads (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
        filename TEXT NOT NULL,
        stored_name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('image','video','audio','document','code','archive','other')),
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS uploads_owner_idx ON uploads(owner_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_events (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        provider_id TEXT,
        model_ref TEXT,
        conversation_id TEXT,
        kind TEXT NOT NULL,
        tokens_in INTEGER NOT NULL DEFAULT 0,
        tokens_out INTEGER NOT NULL DEFAULT 0,
        ok INTEGER NOT NULL DEFAULT 1,
        error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS usage_events_created_idx ON usage_events(created_at DESC);

      CREATE TABLE IF NOT EXISTS error_logs (
        id TEXT PRIMARY KEY,
        level TEXT NOT NULL DEFAULT 'error',
        scope TEXT NOT NULL,
        message TEXT NOT NULL,
        meta TEXT,
        user_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS error_logs_created_idx ON error_logs(created_at DESC);

      CREATE TABLE IF NOT EXISTS import_jobs (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued','running','complete','error')),
        progress INTEGER NOT NULL DEFAULT 0,
        total INTEGER NOT NULL DEFAULT 0,
        message TEXT,
        project_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  },
  /**
   * Hybrid AI architecture: engine scoping, per-user local access grants,
   * recorded connection-test results and credits-ready usage columns.
   * `scope` separates the administrator's local engine from the public cloud
   * engine; `audience` decides who may use a provider at all.
   */
  (d) => {
    d.exec(`
      ALTER TABLE ai_providers ADD COLUMN scope TEXT NOT NULL DEFAULT 'shared';
      ALTER TABLE ai_providers ADD COLUMN audience TEXT NOT NULL DEFAULT 'all';
      ALTER TABLE ai_providers ADD COLUMN last_test_at TEXT;
      ALTER TABLE ai_providers ADD COLUMN last_test_ok INTEGER;
      ALTER TABLE ai_providers ADD COLUMN last_test_error TEXT;

      ALTER TABLE usage_events ADD COLUMN model_id TEXT;
      ALTER TABLE usage_events ADD COLUMN engine TEXT;
      ALTER TABLE usage_events ADD COLUMN credits_micros INTEGER NOT NULL DEFAULT 0;

      CREATE TABLE IF NOT EXISTS local_ai_access (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'granted',
        granted_by TEXT,
        note TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS local_ai_access_status_idx ON local_ai_access(status);

      CREATE TABLE IF NOT EXISTS credit_accounts (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        plan TEXT NOT NULL DEFAULT 'free',
        balance_micros INTEGER NOT NULL DEFAULT 0,
        lifetime_micros INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS usage_events_user_idx ON usage_events(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS usage_events_provider_idx ON usage_events(provider_id, created_at DESC);
    `);
  },
  /**
   * Core platform upgrade: automatic protocol detection state, per-model pricing
   * for cost intelligence, model access-control groups/assignments, local AI
   * invitation lifecycle, evaluation lab runs and fallback audit trails.
   * Strictly additive: existing rows and defaults stay valid.
   */
  (d) => {
    d.exec(`
      ALTER TABLE ai_providers ADD COLUMN protocol_auto INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE ai_providers ADD COLUMN detected_kind TEXT;
      ALTER TABLE ai_providers ADD COLUMN detected_at TEXT;

      ALTER TABLE ai_models ADD COLUMN input_price_per_million REAL;
      ALTER TABLE ai_models ADD COLUMN output_price_per_million REAL;

      ALTER TABLE local_ai_access ADD COLUMN expires_at TEXT;
      ALTER TABLE local_ai_access ADD COLUMN invitation_token TEXT;

      ALTER TABLE usage_events ADD COLUMN token_source TEXT NOT NULL DEFAULT 'estimated';
      ALTER TABLE usage_events ADD COLUMN cost_micros INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE usage_events ADD COLUMN cost_source TEXT NOT NULL DEFAULT 'unavailable';
      ALTER TABLE usage_events ADD COLUMN request_id TEXT;

      CREATE TABLE IF NOT EXISTS model_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        description TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        fixed_model_id TEXT REFERENCES ai_models(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS model_group_members (
        group_id TEXT NOT NULL REFERENCES model_groups(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (group_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS model_group_members_user_idx ON model_group_members(user_id);

      CREATE TABLE IF NOT EXISTS model_group_models (
        group_id TEXT NOT NULL REFERENCES model_groups(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL REFERENCES ai_models(id) ON DELETE CASCADE,
        effect TEXT NOT NULL DEFAULT 'allow' CHECK (effect IN ('allow','deny')),
        expires_at TEXT,
        PRIMARY KEY (group_id, model_id)
      );

      CREATE TABLE IF NOT EXISTS user_model_access (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        mode TEXT NOT NULL DEFAULT 'inherit' CHECK (mode IN ('inherit','fixed','approved','individual')),
        fixed_model_id TEXT REFERENCES ai_models(id) ON DELETE SET NULL,
        default_model_id TEXT REFERENCES ai_models(id) ON DELETE SET NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        expires_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS user_model_permissions (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL REFERENCES ai_models(id) ON DELETE CASCADE,
        effect TEXT NOT NULL CHECK (effect IN ('allow','deny')),
        expires_at TEXT,
        note TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, model_id)
      );

      CREATE TABLE IF NOT EXISTS eval_runs (
        id TEXT PRIMARY KEY,
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        prompt TEXT NOT NULL,
        max_tokens INTEGER NOT NULL DEFAULT 256,
        status TEXT NOT NULL DEFAULT 'complete',
        results TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS fallback_events (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        conversation_id TEXT,
        primary_model_id TEXT,
        used_model_id TEXT,
        reason TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS fallback_events_created_idx ON fallback_events(created_at DESC);

      CREATE INDEX IF NOT EXISTS usage_events_model_idx ON usage_events(model_id, created_at DESC);
    `);
  },
];

export function migrate(): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let version = current; version < MIGRATIONS.length; version += 1) {
    const run = db.transaction(() => {
      MIGRATIONS[version](db);
      db.pragma(`user_version = ${version + 1}`);
    });
    run();
  }
  seedSettings();
}

const DEFAULT_SETTINGS: Record<string, string> = {
  platform_name: 'NOVA AI STUDIO 2.0',
  platform_logo_url: '',
  default_theme: 'dark',
  registration_enabled: 'true',
  max_upload_mb: '25',
  system_prompt:
    'You are NOVA, an expert full-stack software engineer embedded in NOVA AI STUDIO 2.0. ' +
    'You help users design, build, debug and explain complete web applications. ' +
    'Answer in the language the user writes in (English, Modern Standard Arabic or Egyptian Arabic). ' +
    'When you create or change project files, output every changed file as a fenced block whose ' +
    'info string is exactly: ```file path=<relative/path> — followed by the complete file content. ' +
    'Only include files you actually changed, use relative paths, and never invent test or deployment results.',
};

export function seedSettings(): void {
  const insert = db.prepare('INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)');
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) insert.run(key, value, now);
  });
  tx();
}

export function getSetting(key: string, fallback = ''): string {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? row.value : fallback;
}

export function setSetting(key: string, value: string): void {
  db.prepare(
    'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(key, value, new Date().toISOString());
}

export function publicSettings() {
  return {
    platformName: getSetting('platform_name', 'NOVA AI STUDIO 2.0'),
    logoUrl: getSetting('platform_logo_url', ''),
    defaultTheme: getSetting('default_theme', 'dark'),
    registrationEnabled: getSetting('registration_enabled', 'true') === 'true',
    maxUploadMb: Number(getSetting('max_upload_mb', '25')),
    version: '2.0.0',
    env: IS_PROD ? 'production' : 'development',
  };
}

export function logError(scope: string, message: string, meta?: unknown, userId?: string | null): void {
  try {
    db.prepare('INSERT INTO error_logs (id, level, scope, message, meta, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      `err_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      'error',
      scope,
      message.slice(0, 2000),
      meta ? JSON.stringify(meta).slice(0, 4000) : null,
      userId ?? null,
      new Date().toISOString(),
    );
  } catch (err) {
    console.error('[nova] failed to persist error log', err);
  }
}

migrate();
