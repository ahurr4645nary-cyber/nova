var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// server/env.ts
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
function loadAppSecret() {
  if (process.env.APP_SECRET && process.env.APP_SECRET.length >= 16) return process.env.APP_SECRET;
  const secretFile = path.join(DATA_DIR, "app-secret.key");
  try {
    if (fs.existsSync(secretFile)) {
      const existing = fs.readFileSync(secretFile, "utf8").trim();
      if (existing.length >= 32) return existing;
    }
  } catch {
  }
  const generated = crypto.randomBytes(48).toString("base64url");
  fs.writeFileSync(secretFile, generated, { mode: 384 });
  return generated;
}
var DATA_DIR, UPLOAD_DIR, DB_FILE, CLIENT_DIR, PORT, NODE_ENV, IS_PROD, APP_SECRET, SECRET_KEY, SESSION_COOKIE, SESSION_TTL_MS, OWNER_EMAIL, OAUTH_ENV, LIMITS;
var init_env = __esm({
  "server/env.ts"() {
    "use strict";
    DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.resolve(process.cwd(), "data");
    UPLOAD_DIR = path.join(DATA_DIR, "uploads");
    DB_FILE = process.env.DB_FILE ? path.resolve(process.env.DB_FILE) : path.join(DATA_DIR, "nova.db");
    CLIENT_DIR = process.env.CLIENT_DIR ? path.resolve(process.env.CLIENT_DIR) : path.resolve(process.cwd(), "client/dist");
    PORT = Number(process.env.PORT || 8787);
    NODE_ENV = process.env.NODE_ENV || "development";
    IS_PROD = NODE_ENV === "production";
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    APP_SECRET = loadAppSecret();
    SECRET_KEY = crypto.scryptSync(APP_SECRET, "nova-ai-studio-secret-v1", 32);
    SESSION_COOKIE = "nova_session";
    SESSION_TTL_MS = 1e3 * 60 * 60 * 24 * 30;
    OWNER_EMAIL = (process.env.OWNER_EMAIL || "").trim().toLowerCase();
    OAUTH_ENV = {
      google: {
        clientId: process.env.GOOGLE_CLIENT_ID || "",
        clientSecret: process.env.GOOGLE_CLIENT_SECRET || ""
      },
      github: {
        clientId: process.env.GITHUB_CLIENT_ID || "",
        clientSecret: process.env.GITHUB_CLIENT_SECRET || ""
      },
      microsoft: {
        clientId: process.env.MICROSOFT_CLIENT_ID || "",
        clientSecret: process.env.MICROSOFT_CLIENT_SECRET || ""
      },
      apple: {
        clientId: process.env.APPLE_CLIENT_ID || "",
        clientSecret: process.env.APPLE_CLIENT_SECRET || ""
      }
    };
    LIMITS = {
      maxUploadBytes: Number(process.env.MAX_UPLOAD_BYTES || 25 * 1024 * 1024),
      maxProjectFileBytes: 1024 * 1024,
      maxGithubFiles: 2e3,
      maxGithubFileBytes: 512 * 1024,
      maxGithubRepoBytes: 40 * 1024 * 1024
    };
  }
});

// server/db.ts
import Database from "better-sqlite3";
function migrate() {
  const current = db.pragma("user_version", { simple: true });
  for (let version = current; version < MIGRATIONS.length; version += 1) {
    const run = db.transaction(() => {
      MIGRATIONS[version](db);
      db.pragma(`user_version = ${version + 1}`);
    });
    run();
  }
  seedSettings();
}
function seedSettings() {
  const insert = db.prepare("INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)");
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const tx = db.transaction(() => {
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) insert.run(key, value, now);
  });
  tx();
}
function getSetting(key, fallback = "") {
  const row = db.prepare("SELECT value FROM app_settings WHERE key = ?").get(key);
  return row ? row.value : fallback;
}
function setSetting(key, value) {
  db.prepare(
    "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
  ).run(key, value, (/* @__PURE__ */ new Date()).toISOString());
}
function publicSettings() {
  return {
    platformName: getSetting("platform_name", "NOVA AI STUDIO 2.0"),
    logoUrl: getSetting("platform_logo_url", ""),
    defaultTheme: getSetting("default_theme", "dark"),
    registrationEnabled: getSetting("registration_enabled", "true") === "true",
    maxUploadMb: Number(getSetting("max_upload_mb", "25")),
    version: "2.0.0",
    env: IS_PROD ? "production" : "development"
  };
}
function logError(scope, message, meta, userId) {
  try {
    db.prepare("INSERT INTO error_logs (id, level, scope, message, meta, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      `err_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      "error",
      scope,
      message.slice(0, 2e3),
      meta ? JSON.stringify(meta).slice(0, 4e3) : null,
      userId ?? null,
      (/* @__PURE__ */ new Date()).toISOString()
    );
  } catch (err) {
    console.error("[nova] failed to persist error log", err);
  }
}
var db, MIGRATIONS, DEFAULT_SETTINGS;
var init_db = __esm({
  "server/db.ts"() {
    "use strict";
    init_env();
    db = new Database(DB_FILE);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    MIGRATIONS = [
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
      }
    ];
    DEFAULT_SETTINGS = {
      platform_name: "NOVA AI STUDIO 2.0",
      platform_logo_url: "",
      default_theme: "dark",
      registration_enabled: "true",
      max_upload_mb: "25",
      system_prompt: "You are NOVA, an expert full-stack software engineer embedded in NOVA AI STUDIO 2.0. You help users design, build, debug and explain complete web applications. Answer in the language the user writes in (English, Modern Standard Arabic or Egyptian Arabic). When you create or change project files, output every changed file as a fenced block whose info string is exactly: ```file path=<relative/path> \u2014 followed by the complete file content. Only include files you actually changed, use relative paths, and never invent test or deployment results."
    };
    migrate();
  }
});

// server/crypto.ts
import crypto2 from "node:crypto";
function hashPassword(password) {
  const salt = crypto2.randomBytes(16);
  const derived = crypto2.scryptSync(password, salt, 64, SCRYPT_PARAMS);
  return `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt.toString("base64")}$${derived.toString("base64")}`;
}
function verifyPassword(password, stored) {
  if (!stored) return false;
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltB64, hashB64] = parts;
  const salt = Buffer.from(saltB64, "base64");
  const expected = Buffer.from(hashB64, "base64");
  try {
    const derived = crypto2.scryptSync(password, salt, expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
      maxmem: 64 * 1024 * 1024
    });
    return derived.length === expected.length && crypto2.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}
function randomToken(bytes = 32) {
  return crypto2.randomBytes(bytes).toString("base64url");
}
function sha256(value) {
  return crypto2.createHash("sha256").update(value).digest("hex");
}
function newId(prefix) {
  return `${prefix}_${crypto2.randomBytes(12).toString("hex")}`;
}
function encryptSecret(plaintext) {
  const iv = crypto2.randomBytes(12);
  const cipher = crypto2.createCipheriv("aes-256-gcm", SECRET_KEY, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64")}.${tag.toString("base64")}.${ciphertext.toString("base64")}`;
}
function decryptSecret(payload) {
  if (!payload) return null;
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  try {
    const iv = Buffer.from(parts[1], "base64");
    const tag = Buffer.from(parts[2], "base64");
    const ciphertext = Buffer.from(parts[3], "base64");
    const decipher = crypto2.createDecipheriv("aes-256-gcm", SECRET_KEY, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
function maskSecret(secret) {
  if (!secret) return null;
  if (secret.length <= 8) return "\u2022\u2022\u2022\u2022";
  return `${secret.slice(0, 4)}\u2022\u2022\u2022\u2022${secret.slice(-4)}`;
}
var SCRYPT_PARAMS;
var init_crypto = __esm({
  "server/crypto.ts"() {
    "use strict";
    init_env();
    SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
  }
});

// server/auth.ts
var auth_exports = {};
__export(auth_exports, {
  attachUser: () => attachUser,
  authenticate: () => authenticate,
  clearSessionCookie: () => clearSessionCookie,
  countUsers: () => countUsers,
  createSession: () => createSession,
  destroySession: () => destroySession,
  findUserByEmail: () => findUserByEmail,
  findUserById: () => findUserById,
  findUserByUsername: () => findUserByUsername,
  isAdmin: () => isAdmin,
  registerUser: () => registerUser,
  requireAdmin: () => requireAdmin,
  requireAuth: () => requireAuth,
  sessionCookie: () => sessionCookie,
  sessionUser: () => sessionUser,
  updatePassword: () => updatePassword,
  verifyUserPassword: () => verifyUserPassword
});
function findUserById(id) {
  return db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).get(id);
}
function findUserByEmail(email) {
  return db.prepare(`SELECT ${USER_COLUMNS}, password_hash FROM users WHERE email = ? COLLATE NOCASE`).get(email);
}
function findUserByUsername(username) {
  return db.prepare(`SELECT ${USER_COLUMNS}, password_hash FROM users WHERE username = ? COLLATE NOCASE`).get(username);
}
function countUsers() {
  return db.prepare("SELECT COUNT(*) AS c FROM users").get().c;
}
function registerUser(input) {
  const email = input.email.trim().toLowerCase();
  const username = input.username.trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { ok: false, code: "invalid_input", message: "Enter a valid email address" };
  if (username.length < 3 || username.length > 32) return { ok: false, code: "invalid_input", message: "Username must be 3-32 characters" };
  if (!/^[a-zA-Z0-9_.-]+$/.test(username)) return { ok: false, code: "invalid_input", message: "Username may only contain letters, numbers, dot, dash and underscore" };
  if (input.password.length < 8) return { ok: false, code: "weak_password", message: "Password must be at least 8 characters" };
  const passwordHash = hashPassword(input.password);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  try {
    const tx = db.transaction(() => {
      const existingEmail = db.prepare("SELECT id FROM users WHERE email = ? COLLATE NOCASE").get(email);
      if (existingEmail) return { ok: false, code: "email_taken", message: "An account with this email already exists" };
      const existingUsername = db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE").get(username);
      if (existingUsername) return { ok: false, code: "username_taken", message: "This username is already taken" };
      const ownerExists = db.prepare("SELECT 1 AS x FROM users WHERE role = 'owner' LIMIT 1").get();
      const allowedOwnerEmail = !OWNER_EMAIL || email === OWNER_EMAIL;
      const role = !ownerExists && allowedOwnerEmail ? "owner" : "user";
      const id = newId("usr");
      db.prepare(
        "INSERT INTO users (id, email, username, password_hash, role, locale, theme, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(id, email, username, passwordHash, role, input.locale ?? "en", "dark", now, now);
      const user = findUserById(id);
      if (!user) throw new Error("user creation failed");
      return { ok: true, user, isFirstOwner: role === "owner" };
    });
    return tx.immediate();
  } catch (err) {
    logError("auth.register", err instanceof Error ? err.message : String(err));
    if (err instanceof Error && /UNIQUE constraint failed: users.role|users_single_owner/.test(err.message)) {
      return { ok: false, code: "email_taken", message: "Registration conflict, please retry" };
    }
    throw err;
  }
}
function authenticate(emailOrUsername, password) {
  const identifier = emailOrUsername.trim();
  const record = identifier.includes("@") ? findUserByEmail(identifier) : findUserByUsername(identifier);
  if (!record) return null;
  if (!verifyPassword(password, record.password_hash)) return null;
  const { password_hash: _ignored, ...user } = record;
  void _ignored;
  return user;
}
function createSession(userId, userAgent) {
  const token = randomToken(32);
  const id = newId("ses");
  const now = /* @__PURE__ */ new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  db.prepare("INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?, ?)").run(
    id,
    userId,
    sha256(token),
    now.toISOString(),
    expiresAt,
    userAgent?.slice(0, 300) ?? null
  );
  return { token, expiresAt };
}
function destroySession(token) {
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
}
function sessionUser(token) {
  if (!token) return null;
  const row = db.prepare(
    `SELECT s.id AS session_id, s.expires_at, ${USER_COLUMNS.split(", ").map((c) => `u.${c.trim()}`).join(", ")} FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`
  ).get(sha256(token));
  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    db.prepare("DELETE FROM sessions WHERE id = ?").run(row.session_id);
    return null;
  }
  const { session_id, expires_at: _expires, ...user } = row;
  void _expires;
  return { user, sessionId: session_id };
}
function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return void 0;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return void 0;
}
function sessionCookie(token, expiresAt) {
  const attrs = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Expires=${new Date(expiresAt).toUTCString()}`
  ];
  if (process.env.NODE_ENV === "production") attrs.push("Secure");
  return attrs.join("; ");
}
function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}
function attachUser(req, _res, next) {
  const token = readCookie(req, SESSION_COOKIE);
  const found = sessionUser(token);
  if (found) {
    req.user = found.user;
    req.sessionId = found.sessionId;
  }
  next();
}
function requireAuth(req, res, next) {
  if (!req.user) {
    res.status(401).json({ error: "Authentication required", code: "unauthenticated" });
    return;
  }
  next();
}
function isAdmin(user) {
  return user?.role === "owner" || user?.role === "admin";
}
function requireAdmin(req, res, next) {
  if (!req.user) {
    res.status(401).json({ error: "Authentication required", code: "unauthenticated" });
    return;
  }
  if (!isAdmin(req.user)) {
    res.status(403).json({ error: "Administrator access required", code: "forbidden" });
    return;
  }
  next();
}
function updatePassword(userId, newPassword) {
  db.prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?").run(hashPassword(newPassword), (/* @__PURE__ */ new Date()).toISOString(), userId);
  db.prepare("DELETE FROM sessions WHERE user_id = ? AND id != COALESCE(?, id)").run(userId, null);
}
function verifyUserPassword(userId, password) {
  const row = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(userId);
  return verifyPassword(password, row?.password_hash);
}
var USER_COLUMNS;
var init_auth = __esm({
  "server/auth.ts"() {
    "use strict";
    init_db();
    init_crypto();
    init_env();
    USER_COLUMNS = "id, email, username, avatar_url, role, locale, theme, created_at";
  }
});

// server/index.ts
init_env();
init_db();
init_auth();
import express from "express";
import helmet from "helmet";
import compression from "compression";
import fs6 from "node:fs";
import path6 from "node:path";

// server/util.ts
var ApiError = class extends Error {
  status;
  code;
  constructor(status, message, code = "error") {
    super(message);
    this.status = status;
    this.code = code;
  }
};
function fail(status, message, code = "error") {
  throw new ApiError(status, message, code);
}
var asyncRoute = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};
function nowIso() {
  return (/* @__PURE__ */ new Date()).toISOString();
}
function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 3.6);
}
var buckets = /* @__PURE__ */ new Map();
function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  const entry = buckets.get(key);
  if (!entry || entry.resetAt < now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    if (buckets.size > 5e3) {
      for (const [k, v] of buckets) if (v.resetAt < now) buckets.delete(k);
    }
    return;
  }
  entry.count += 1;
  if (entry.count > limit) {
    throw new ApiError(429, "Too many requests, please slow down and try again shortly", "rate_limited");
  }
}
function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) return forwarded.split(",")[0].trim();
  return req.ip || req.socket.remoteAddress || "unknown";
}
function sanitizeRelPath(input) {
  const raw = String(input || "").replace(/\\/g, "/").trim();
  if (!raw) fail(400, "File path is required", "invalid_path");
  if (raw.startsWith("/") || /^[a-zA-Z]:/.test(raw)) fail(400, `Absolute paths are not allowed: ${raw}`, "invalid_path");
  const parts = raw.split("/").filter((p) => p.length > 0 && p !== ".");
  if (parts.some((p) => p === "..")) fail(400, `Path traversal is not allowed: ${raw}`, "invalid_path");
  const clean = parts.join("/");
  if (clean.length > 400) fail(400, "File path is too long", "invalid_path");
  return clean;
}
function humanBytes(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

// server/routes/auth.ts
init_db();
init_auth();
import { Router } from "express";
import { z } from "zod";

// server/oauth.ts
init_env();
init_db();
init_auth();
init_crypto();
import crypto3 from "node:crypto";
import { Router as createRouter } from "express";
init_db();
function baseUrl(req) {
  const proto = req.headers["x-forwarded-proto"]?.split(",")[0]?.trim() || req.protocol || "http";
  const host = req.headers["x-forwarded-host"]?.split(",")[0]?.trim() || req.get("host");
  return `${proto}://${host}`;
}
async function readJson(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Unexpected OAuth response: ${text.slice(0, 200)}`);
  }
}
function appleClientSecret() {
  const teamId = process.env.APPLE_TEAM_ID;
  const keyId = process.env.APPLE_KEY_ID;
  const privateKey = process.env.APPLE_PRIVATE_KEY?.replace(/\\n/g, "\n");
  if (!teamId || !keyId || !privateKey || !OAUTH_ENV.apple.clientId) return null;
  const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: keyId })).toString("base64url");
  const now = Math.floor(Date.now() / 1e3);
  const payload = Buffer.from(
    JSON.stringify({ iss: teamId, iat: now, exp: now + 3600, aud: "https://appleid.apple.com", sub: OAUTH_ENV.apple.clientId })
  ).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const signature = crypto3.sign("sha256", Buffer.from(signingInput), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `${signingInput}.${signature}`;
}
var PROVIDERS = {
  google: {
    id: "google",
    label: "Google",
    scopes: "openid email profile",
    configured: () => Boolean(OAUTH_ENV.google.clientId && OAUTH_ENV.google.clientSecret),
    authorizeUrl: (state, redirectUri) => `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
      client_id: OAUTH_ENV.google.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid email profile",
      state,
      access_type: "offline",
      prompt: "select_account"
    })}`,
    exchange: async (code, redirectUri) => {
      const response = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: OAUTH_ENV.google.clientId,
          client_secret: OAUTH_ENV.google.clientSecret,
          redirect_uri: redirectUri,
          grant_type: "authorization_code"
        })
      });
      if (!response.ok) throw new Error(`Google token exchange failed (${response.status})`);
      const data = await readJson(response);
      if (!data.access_token) throw new Error("Google did not return an access token");
      return { accessToken: data.access_token, scope: data.scope };
    },
    profile: async (accessToken) => {
      const response = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      if (!response.ok) throw new Error(`Google profile request failed (${response.status})`);
      const data = await readJson(response);
      if (!data.email) throw new Error("Google account did not expose an email address");
      return { providerUserId: data.sub, email: data.email, name: data.name, avatar: data.picture };
    }
  },
  github: {
    id: "github",
    label: "GitHub",
    scopes: "read:user user:email",
    configured: () => Boolean(OAUTH_ENV.github.clientId && OAUTH_ENV.github.clientSecret),
    authorizeUrl: (state, redirectUri) => `https://github.com/login/oauth/authorize?${new URLSearchParams({
      client_id: OAUTH_ENV.github.clientId,
      redirect_uri: redirectUri,
      scope: "read:user user:email",
      state
    })}`,
    exchange: async (code, redirectUri) => {
      const response = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          code,
          client_id: OAUTH_ENV.github.clientId,
          client_secret: OAUTH_ENV.github.clientSecret,
          redirect_uri: redirectUri
        })
      });
      if (!response.ok) throw new Error(`GitHub token exchange failed (${response.status})`);
      const data = await readJson(response);
      if (!data.access_token) throw new Error(data.error_description || "GitHub did not return an access token");
      return { accessToken: data.access_token, scope: data.scope };
    },
    profile: async (accessToken) => {
      const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/vnd.github+json", "User-Agent": "nova-ai-studio" };
      const response = await fetch("https://api.github.com/user", { headers });
      if (!response.ok) throw new Error(`GitHub profile request failed (${response.status})`);
      const data = await readJson(response);
      let email = data.email ?? null;
      if (!email) {
        const emailsResponse = await fetch("https://api.github.com/user/emails", { headers });
        if (emailsResponse.ok) {
          const emails = await readJson(emailsResponse);
          email = emails.find((entry) => entry.primary && entry.verified)?.email ?? emails[0]?.email ?? null;
        }
      }
      if (!email) throw new Error("GitHub account has no accessible email address");
      return { providerUserId: String(data.id), email, name: data.name ?? data.login, avatar: data.avatar_url };
    }
  },
  microsoft: {
    id: "microsoft",
    label: "Microsoft",
    scopes: "openid profile email User.Read",
    configured: () => Boolean(OAUTH_ENV.microsoft.clientId && OAUTH_ENV.microsoft.clientSecret),
    authorizeUrl: (state, redirectUri) => `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?${new URLSearchParams({
      client_id: OAUTH_ENV.microsoft.clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      response_mode: "query",
      scope: "openid profile email User.Read",
      state
    })}`,
    exchange: async (code, redirectUri) => {
      const response = await fetch("https://login.microsoftonline.com/common/oauth2/v2.0/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: OAUTH_ENV.microsoft.clientId,
          client_secret: OAUTH_ENV.microsoft.clientSecret,
          redirect_uri: redirectUri,
          grant_type: "authorization_code"
        })
      });
      if (!response.ok) throw new Error(`Microsoft token exchange failed (${response.status})`);
      const data = await readJson(response);
      if (!data.access_token) throw new Error("Microsoft did not return an access token");
      return { accessToken: data.access_token, scope: data.scope };
    },
    profile: async (accessToken) => {
      const response = await fetch("https://graph.microsoft.com/oidc/userinfo", { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!response.ok) throw new Error(`Microsoft profile request failed (${response.status})`);
      const data = await readJson(response);
      const email = data.email ?? data.preferred_username;
      if (!email) throw new Error("Microsoft account did not expose an email address");
      return { providerUserId: data.sub, email, name: data.name, avatar: data.picture };
    }
  },
  apple: {
    id: "apple",
    label: "Apple",
    scopes: "name email",
    configured: () => Boolean(OAUTH_ENV.apple.clientId && appleClientSecret()),
    authorizeUrl: (state, redirectUri) => `https://appleid.apple.com/auth/authorize?${new URLSearchParams({
      client_id: OAUTH_ENV.apple.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      response_mode: "form_post",
      scope: "name email",
      state
    })}`,
    exchange: async (code, redirectUri) => {
      const clientSecret = appleClientSecret();
      if (!clientSecret) throw new Error("Apple sign-in is not configured");
      const response = await fetch("https://appleid.apple.com/auth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: OAUTH_ENV.apple.clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: "authorization_code"
        })
      });
      if (!response.ok) throw new Error(`Apple token exchange failed (${response.status})`);
      const data = await readJson(response);
      if (!data.id_token) throw new Error("Apple did not return an identity token");
      return { accessToken: data.id_token };
    },
    profile: async (idToken) => {
      const [, payload] = idToken.split(".");
      if (!payload) throw new Error("Invalid Apple identity token");
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      if (!claims.email) throw new Error("Apple account did not expose an email address");
      return { providerUserId: claims.sub, email: claims.email };
    }
  }
};
function oauthAvailability() {
  const result = {};
  for (const provider of Object.values(PROVIDERS)) {
    result[provider.id] = { configured: provider.configured(), label: provider.label };
  }
  return result;
}
var STATE_COOKIE = "nova_oauth_state";
function sanitizeUsername(value) {
  const base = value.toLowerCase().replace(/[^a-z0-9_.-]+/g, "").slice(0, 24);
  return base.length >= 3 ? base : `user${Math.floor(Math.random() * 9e5 + 1e5)}`;
}
function uniqueUsername(candidate) {
  let username = sanitizeUsername(candidate);
  let attempt = 1;
  while (db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE").get(username)) {
    attempt += 1;
    username = `${sanitizeUsername(candidate).slice(0, 20)}${attempt}`;
  }
  return username;
}
function upsertOAuthUser(provider, profile) {
  const link = db.prepare("SELECT user_id FROM oauth_accounts WHERE provider = ? AND provider_user_id = ?").get(provider, profile.providerUserId);
  if (link) {
    const user = db.prepare("SELECT id, email, username, avatar_url, role, locale, theme, created_at FROM users WHERE id = ?").get(link.user_id);
    if (user) return user;
  }
  const existing = findUserByEmail(profile.email);
  if (existing) {
    db.prepare("INSERT INTO oauth_accounts (id, user_id, provider, provider_user_id, created_at) VALUES (?, ?, ?, ?, ?)").run(
      newId("oau"),
      existing.id,
      provider,
      profile.providerUserId,
      nowIso()
    );
    return existing;
  }
  const registration = registerUser({
    email: profile.email,
    username: uniqueUsername(profile.name ?? profile.email.split("@")[0]),
    password: randomToken(24)
  });
  if (!registration.ok) throw new Error(registration.message);
  db.prepare("INSERT INTO oauth_accounts (id, user_id, provider, provider_user_id, created_at) VALUES (?, ?, ?, ?, ?)").run(
    newId("oau"),
    registration.user.id,
    provider,
    profile.providerUserId,
    nowIso()
  );
  if (profile.avatar) {
    db.prepare("UPDATE users SET avatar_url = ? WHERE id = ?").run(profile.avatar, registration.user.id);
  }
  return registration.user;
}
var oauthRouter = createRouter();
oauthRouter.get("/:provider/start", (req, res) => {
  const provider = PROVIDERS[req.params.provider];
  if (!provider) fail(404, "Unknown sign-in provider", "unknown_provider");
  if (!provider.configured()) {
    fail(
      503,
      `${provider.label} sign-in is not configured. An administrator must add ${provider.label} OAuth credentials.`,
      "provider_not_configured"
    );
  }
  rateLimit(`oauth:${clientIp(req)}`, 30, 6e4);
  const nonce = randomToken(16);
  const state = `${provider.id}.${nonce}`;
  const redirectUri = `${baseUrl(req)}/api/${provider.id}/callback`;
  res.setHeader(
    "Set-Cookie",
    `${STATE_COOKIE}=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${process.env.NODE_ENV === "production" ? "; Secure" : ""}`
  );
  res.redirect(provider.authorizeUrl(state, redirectUri));
});
oauthRouter.get("/:provider/callback", async (req, res) => {
  const provider = PROVIDERS[req.params.provider];
  if (!provider) {
    res.redirect("/?oauth=unknown_provider");
    return;
  }
  const cookieHeader = req.headers.cookie ?? "";
  const stateCookie = new RegExp(`${STATE_COOKIE}=([^;]+)`).exec(cookieHeader)?.[1];
  const state = String(req.query.state ?? "");
  if (!stateCookie || stateCookie !== state || !state.startsWith(`${provider.id}.`)) {
    res.redirect("/?oauth=invalid_state");
    return;
  }
  const code = String(req.query.code ?? "");
  if (!code) {
    res.redirect("/?oauth=denied");
    return;
  }
  try {
    const redirectUri = `${baseUrl(req)}/api/${provider.id}/callback`;
    const tokens = await provider.exchange(code, redirectUri);
    const profile = await provider.profile(tokens.accessToken);
    const user = upsertOAuthUser(provider.id, profile);
    const session = createSession(user.id, req.headers["user-agent"]);
    res.setHeader("Set-Cookie", [sessionCookie(session.token, session.expiresAt), `${STATE_COOKIE}=; Path=/; Max-Age=0`]);
    res.redirect("/?oauth=success");
  } catch (err) {
    console.error("[nova] oauth callback failed", err);
    res.redirect(`/?oauth=error&message=${encodeURIComponent(err instanceof Error ? err.message : "unknown error")}`);
  }
});

// server/routes/auth.ts
var authRouter = Router();
var registerSchema = z.object({
  email: z.string().min(3).max(200),
  username: z.string().min(3).max(32),
  password: z.string().min(8).max(200),
  locale: z.enum(["en", "ar"]).optional()
});
authRouter.post(
  "/register",
  asyncRoute(async (req, res) => {
    rateLimit(`register:${clientIp(req)}`, 10, 6e4);
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) fail(400, parsed.error.issues[0]?.message ?? "Invalid registration input", "invalid_input");
    if (countUsers() > 0 && getSetting("registration_enabled", "true") !== "true") {
      fail(403, "Registration is currently disabled by the administrator", "registration_disabled");
    }
    const result = registerUser(parsed.data);
    if (!result.ok) fail(400, result.message, result.code);
    const session = createSession(result.user.id, req.headers["user-agent"]);
    res.setHeader("Set-Cookie", sessionCookie(session.token, session.expiresAt));
    res.status(201).json({ user: result.user, isFirstOwner: result.isFirstOwner, settings: publicSettings() });
  })
);
var loginSchema = z.object({ identifier: z.string().min(1).max(200), password: z.string().min(1).max(200) });
authRouter.post(
  "/login",
  asyncRoute(async (req, res) => {
    const ip = clientIp(req);
    rateLimit(`login:${ip}`, 20, 6e4);
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) fail(400, "Email/username and password are required", "invalid_input");
    const user = authenticate(parsed.data.identifier, parsed.data.password);
    if (!user) fail(401, "Incorrect email/username or password", "invalid_credentials");
    const session = createSession(user.id, req.headers["user-agent"]);
    res.setHeader("Set-Cookie", sessionCookie(session.token, session.expiresAt));
    res.json({ user, settings: publicSettings() });
  })
);
authRouter.post(
  "/logout",
  asyncRoute(async (req, res) => {
    const cookie = req.headers.cookie ?? "";
    const match = /nova_session=([^;]+)/.exec(cookie);
    if (match) destroySession(decodeURIComponent(match[1]));
    res.setHeader("Set-Cookie", clearSessionCookie());
    res.json({ ok: true });
  })
);
authRouter.get(
  "/me",
  asyncRoute(async (req, res) => {
    if (!req.user) {
      res.json({ user: null, settings: publicSettings(), providers: oauthAvailability(), userCount: countUsers() });
      return;
    }
    const connections = db.prepare("SELECT provider, provider_user_id, created_at FROM oauth_accounts WHERE user_id = ?").all(req.user.id);
    const hasPassword = Boolean(
      db.prepare("SELECT password_hash FROM users WHERE id = ?").get(req.user.id).password_hash
    );
    res.json({
      user: req.user,
      settings: publicSettings(),
      providers: oauthAvailability(),
      connections,
      hasPassword,
      userCount: countUsers()
    });
  })
);
var profileSchema = z.object({
  username: z.string().min(3).max(32).optional(),
  avatarUrl: z.string().max(2e3).optional(),
  locale: z.enum(["en", "ar"]).optional(),
  theme: z.enum(["dark", "light"]).optional()
});
authRouter.patch(
  "/profile",
  requireAuth,
  asyncRoute(async (req, res) => {
    const parsed = profileSchema.safeParse(req.body);
    if (!parsed.success) fail(400, parsed.error.issues[0]?.message ?? "Invalid profile data", "invalid_input");
    const user = req.user;
    const updates = [];
    const values = [];
    if (parsed.data.username && parsed.data.username !== user.username) {
      if (!/^[a-zA-Z0-9_.-]+$/.test(parsed.data.username)) fail(400, "Username may only contain letters, numbers, dot, dash and underscore", "invalid_input");
      const clash = findUserByUsername(parsed.data.username);
      if (clash && clash.id !== user.id) fail(409, "This username is already taken", "username_taken");
      updates.push("username = ?");
      values.push(parsed.data.username);
    }
    if (parsed.data.avatarUrl !== void 0) {
      updates.push("avatar_url = ?");
      values.push(parsed.data.avatarUrl.trim().slice(0, 2e3) || null);
    }
    if (parsed.data.locale) {
      updates.push("locale = ?");
      values.push(parsed.data.locale);
    }
    if (parsed.data.theme) {
      updates.push("theme = ?");
      values.push(parsed.data.theme);
    }
    if (updates.length > 0) {
      updates.push("updated_at = ?");
      values.push(nowIso());
      db.prepare(`UPDATE users SET ${updates.join(", ")} WHERE id = ?`).run(...values, user.id);
    }
    res.json({ user: findUserById(user.id) });
  })
);
var passwordSchema = z.object({ currentPassword: z.string().max(200).optional(), newPassword: z.string().min(8).max(200) });
authRouter.post(
  "/password",
  requireAuth,
  asyncRoute(async (req, res) => {
    rateLimit(`password:${req.user.id}`, 10, 6e4);
    const parsed = passwordSchema.safeParse(req.body);
    if (!parsed.success) fail(400, "New password must be at least 8 characters", "invalid_input");
    const row = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(req.user.id);
    if (row.password_hash) {
      if (!parsed.data.currentPassword || !verifyUserPassword(req.user.id, parsed.data.currentPassword)) {
        fail(401, "Current password is incorrect", "invalid_credentials");
      }
    }
    updatePassword(req.user.id, parsed.data.newPassword);
    res.json({ ok: true });
  })
);
authRouter.post(
  "/email",
  requireAuth,
  asyncRoute(async (req, res) => {
    const schema = z.object({ email: z.string().min(3).max(200), password: z.string().min(1).max(200) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) fail(400, "Email and password are required", "invalid_input");
    if (!verifyUserPassword(req.user.id, parsed.data.password)) fail(401, "Password is incorrect", "invalid_credentials");
    const email = parsed.data.email.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(400, "Enter a valid email address", "invalid_input");
    const clash = findUserByEmail(email);
    if (clash && clash.id !== req.user.id) fail(409, "That email is already in use", "email_taken");
    db.prepare("UPDATE users SET email = ?, updated_at = ? WHERE id = ?").run(email, nowIso(), req.user.id);
    res.json({ user: findUserById(req.user.id) });
  })
);

// server/routes/chat.ts
init_db();
init_auth();
import { Router as Router2 } from "express";
import { z as z2 } from "zod";
import fs2 from "node:fs";
import path2 from "node:path";

// server/context.ts
init_db();
init_crypto();

// server/aiState.ts
init_db();
init_crypto();

// server/access.ts
init_db();
function active(expiresAt, now) {
  return !expiresAt || expiresAt > now;
}
function isAdminCaller(caller) {
  return Boolean(caller && (caller.role === "owner" || caller.role === "admin"));
}
function loadAccessContext(caller, now = (/* @__PURE__ */ new Date()).toISOString()) {
  const empty = {
    admin: false,
    unrestricted: true,
    userId: caller?.id ?? null,
    mode: "inherit",
    fixedModelId: null,
    defaultModelId: null,
    groupIds: [],
    groupAllows: /* @__PURE__ */ new Set(),
    groupDenies: /* @__PURE__ */ new Set(),
    individualAllows: /* @__PURE__ */ new Set(),
    individualDenies: /* @__PURE__ */ new Set()
  };
  if (!caller) return empty;
  if (isAdminCaller(caller)) return { ...empty, admin: true, unrestricted: true };
  const account = db.prepare("SELECT * FROM user_model_access WHERE user_id = ?").get(caller.id);
  const accountActive = Boolean(account && account.enabled === 1 && active(account.expires_at, now));
  const groups = db.prepare(
    `SELECT gm.group_id, g.fixed_model_id
       FROM model_group_members gm JOIN model_groups g ON g.id = gm.group_id
       WHERE gm.user_id = ? AND g.enabled = 1`
  ).all(caller.id);
  const activeGroupRows = db.prepare("SELECT group_id, expires_at FROM model_group_members WHERE user_id = ?").all(caller.id);
  const activeGroups = new Set(
    activeGroupRows.filter((row) => active(row.expires_at, now)).map((row) => row.group_id)
  );
  const memberGroups = groups.filter((row) => activeGroups.has(row.group_id));
  const groupAllows = /* @__PURE__ */ new Set();
  const groupDenies = /* @__PURE__ */ new Set();
  for (const group of memberGroups) {
    if (group.fixed_model_id) groupAllows.add(group.fixed_model_id);
    const perms = db.prepare("SELECT model_id, effect, expires_at FROM model_group_models WHERE group_id = ?").all(group.group_id);
    for (const perm of perms) {
      if (!active(perm.expires_at, now)) continue;
      if (perm.effect === "allow") groupAllows.add(perm.model_id);
      else groupDenies.add(perm.model_id);
    }
  }
  const individualAllows = /* @__PURE__ */ new Set();
  const individualDenies = /* @__PURE__ */ new Set();
  const personal = db.prepare("SELECT model_id, effect, expires_at FROM user_model_permissions WHERE user_id = ?").all(caller.id);
  for (const perm of personal) {
    if (!active(perm.expires_at, now)) continue;
    if (perm.effect === "allow") individualAllows.add(perm.model_id);
    else individualDenies.add(perm.model_id);
  }
  return {
    admin: false,
    unrestricted: false,
    userId: caller.id,
    mode: accountActive ? account.mode : "inherit",
    fixedModelId: accountActive ? account.fixed_model_id : null,
    defaultModelId: accountActive ? account.default_model_id : null,
    groupIds: [...activeGroups],
    groupAllows,
    groupDenies,
    individualAllows,
    individualDenies
  };
}
function decideModelAccess(ctx, modelRowId) {
  if (ctx.admin || ctx.unrestricted) return { allowed: true, reason: "unrestricted" };
  if (ctx.individualDenies.has(modelRowId)) return { allowed: false, reason: "individual_deny" };
  if (ctx.individualAllows.has(modelRowId)) return { allowed: true, reason: "individual_allow" };
  if (ctx.mode === "fixed") {
    return ctx.fixedModelId === modelRowId ? { allowed: true, reason: "account_fixed" } : { allowed: false, reason: "fixed_model_only" };
  }
  if (ctx.mode === "individual") return { allowed: false, reason: "individual_mode_not_granted" };
  if (ctx.mode === "approved") {
    if (ctx.groupAllows.has(modelRowId) && !ctx.groupDenies.has(modelRowId)) {
      return { allowed: true, reason: "group_approved" };
    }
    return { allowed: false, reason: "not_approved" };
  }
  if (ctx.groupIds.length === 0) return { allowed: true, reason: "unrestricted" };
  if (ctx.groupDenies.has(modelRowId)) return { allowed: false, reason: "group_deny" };
  if (ctx.groupAllows.has(modelRowId)) return { allowed: true, reason: "group_allow" };
  return { allowed: false, reason: "not_in_group_models" };
}
function preferredModelForUser(ctx) {
  if (ctx.fixedModelId) return ctx.fixedModelId;
  return ctx.defaultModelId;
}
function localGrantStatus(caller) {
  if (!caller) return "none";
  if (isAdminCaller(caller)) return "granted";
  const row = db.prepare("SELECT status, expires_at FROM local_ai_access WHERE user_id = ?").get(caller.id);
  if (!row) return "none";
  if (row.expires_at && row.expires_at <= (/* @__PURE__ */ new Date()).toISOString()) return "none";
  if (row.status === "granted") return "granted";
  if (row.status === "invited") return "invited";
  return "none";
}

// server/aiState.ts
function isAdminRole(role) {
  return role === "owner" || role === "admin";
}
function hasLocalGrant(userId) {
  const row = db.prepare("SELECT expires_at FROM local_ai_access WHERE user_id = ? AND status = 'granted'").get(userId);
  if (!row) return false;
  return !row.expires_at || row.expires_at > (/* @__PURE__ */ new Date()).toISOString();
}
function readCatalog() {
  return db.prepare(
    `SELECT m.id, m.provider_id, m.model_id, m.display_name, m.enabled AS model_enabled,
              m.context_window, m.max_output, m.is_default,
              p.name AS provider_name, p.kind AS provider_kind, p.enabled AS provider_enabled,
              p.scope AS provider_scope, p.audience AS provider_audience,
              p.base_url, p.api_key_enc
       FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id
       ORDER BY m.is_default DESC, p.name ASC, m.display_name ASC`
  ).all();
}
function evaluateRow(row, caller, granted = false, accessCtx) {
  const providerEnabled = row.provider_enabled === 1;
  const modelEnabled = row.model_enabled === 1;
  const hasKey = Boolean(row.api_key_enc);
  const keyUsable = row.provider_scope === "local" ? true : hasKey ? decryptSecret(row.api_key_enc) !== null : false;
  let accessGranted = true;
  if (row.provider_audience === "admins") accessGranted = Boolean(caller && isAdminRole(caller.role));
  else if (row.provider_audience === "invited") accessGranted = Boolean(caller && (isAdminRole(caller.role) || granted));
  if (caller && !isAdminRole(caller.role)) {
    const ctx = accessCtx ?? loadAccessContext(caller);
    if (!decideModelAccess(ctx, row.id).allowed) accessGranted = false;
  }
  let blockedBy = null;
  if (!providerEnabled) blockedBy = "provider_disabled";
  else if (!modelEnabled) blockedBy = "model_disabled";
  else if (!keyUsable) blockedBy = "missing_key";
  else if (!accessGranted) blockedBy = "access_denied";
  return {
    id: row.id,
    providerId: row.provider_id,
    providerName: row.provider_name,
    providerKind: row.provider_kind,
    providerScope: row.provider_scope ?? "shared",
    providerAudience: row.provider_audience ?? "all",
    providerBaseUrl: row.base_url,
    providerEnabled,
    providerHasKey: hasKey,
    modelId: row.model_id,
    displayName: row.display_name,
    modelEnabled,
    contextWindow: row.context_window,
    maxOutput: row.max_output,
    isDefault: row.is_default === 1,
    available: blockedBy === null,
    blockedBy,
    accessGranted
  };
}
function catalogFor(caller) {
  const granted = caller ? hasLocalGrant(caller.id) : false;
  const ctx = loadAccessContext(caller);
  return readCatalog().map((row) => evaluateRow(row, caller, granted, ctx));
}
function countsFor(catalog, providers) {
  const providerIds = new Set(catalog.map((model) => model.providerId));
  const enabledProviderIds = new Set(catalog.filter((model) => model.providerEnabled).map((model) => model.providerId));
  return {
    providers: Math.max(providers.length, providerIds.size),
    enabledProviders: providers.length > 0 ? providers.filter((p) => p.enabled === 1).length : enabledProviderIds.size,
    models: catalog.length,
    enabledModels: catalog.filter((model) => model.modelEnabled).length,
    usableKeys: new Set(catalog.filter((model) => model.providerHasKey).map((model) => model.providerId)).size,
    availableModels: catalog.filter((model) => model.available).length,
    accessDenied: catalog.filter((model) => model.blockedBy === "access_denied").length
  };
}
function reasonFor(counts, catalog) {
  if (counts.providers === 0) return "no_providers";
  if (counts.enabledProviders === 0) return "no_enabled_providers";
  if (counts.models === 0) return "no_models";
  if (counts.enabledModels === 0) return "no_enabled_models";
  if (counts.availableModels > 0) return "ok";
  const blocked = catalog.filter((model) => model.blockedBy !== null);
  if (blocked.length > 0 && blocked.every((model) => model.blockedBy === "access_denied")) return "access_denied";
  return "no_usable_key";
}
function detailFor(reason, counts, catalog) {
  switch (reason) {
    case "ok":
      return `${counts.availableModels} model(s) available.`;
    case "no_providers":
      return "No AI provider is configured yet. Add one in Administration \u2192 AI Providers.";
    case "no_enabled_providers":
      return `All ${counts.providers} configured provider(s) are disabled. Enable a provider in Administration \u2192 AI Providers.`;
    case "no_models":
      return `${counts.providers} provider(s) configured but no models were added. Add a model to a provider.`;
    case "no_enabled_models":
      return `All ${counts.models} model(s) are switched off. Enable at least one model in Administration \u2192 Models.`;
    case "access_denied":
      return "The only enabled models are restricted engines your account has no access to. Ask an administrator for local AI access.";
    case "no_usable_key":
    default: {
      const withoutKey = new Set(
        catalog.filter((model) => model.blockedBy === "missing_key").map((model) => model.providerName)
      );
      if (withoutKey.size > 0) {
        return `These providers have no usable API key: ${[...withoutKey].join(", ")}. Save the key in Administration \u2192 AI Providers.`;
      }
      return "No enabled model is usable. Check provider and model activation in Administration.";
    }
  }
}
function availability(caller) {
  const providers = db.prepare("SELECT enabled FROM ai_providers").all();
  const catalog = catalogFor(caller);
  const counts = countsFor(catalog, providers);
  const reason = reasonFor(counts, catalog);
  return {
    reason,
    detail: detailFor(reason, counts, catalog),
    counts,
    models: catalog.filter((model) => model.available)
  };
}
function publicModels(caller) {
  const state = availability(caller);
  return {
    models: state.models.map((model) => ({
      ref: model.id,
      modelId: model.modelId,
      displayName: model.displayName,
      provider: model.providerName,
      providerKind: model.providerKind,
      scope: model.providerScope,
      contextWindow: model.contextWindow,
      isDefault: model.isDefault
    })),
    state: { reason: state.reason, detail: state.detail, counts: state.counts }
  };
}
function resolveCatalogModel(ref, caller) {
  const granted = hasLocalGrant(caller.id);
  const ctx = loadAccessContext(caller);
  const rows = readCatalog();
  let raw;
  if (ref) {
    raw = rows.find((row) => row.id === ref) ?? rows.find((row) => row.model_id === ref);
  }
  if (!raw) {
    const state2 = availability(caller);
    const preferredId = preferredModelForUser(ctx);
    const preferred = (preferredId ? state2.models.find((model) => model.id === preferredId) : void 0) ?? state2.models.find((model) => model.isDefault) ?? state2.models[0];
    if (preferred) {
      raw = rows.find((row) => row.id === preferred.id);
    }
  }
  if (!raw) return { model: null, state: availability(caller) };
  const state = availability(caller);
  return { model: evaluateRow(raw, caller, granted, ctx), state };
}

// server/context.ts
var REASON_CODES = {
  ok: { status: 409, code: "no_model_configured" },
  no_providers: { status: 409, code: "no_providers" },
  no_enabled_providers: { status: 409, code: "no_enabled_providers" },
  no_models: { status: 409, code: "no_models" },
  no_enabled_models: { status: 409, code: "no_enabled_models" },
  no_usable_key: { status: 409, code: "missing_api_key" },
  access_denied: { status: 403, code: "access_denied" },
  db_error: { status: 503, code: "db_error" }
};
var BLOCK_CODES = {
  provider_disabled: {
    status: 409,
    code: "provider_disabled",
    message: "The selected model belongs to a provider the administrator has disabled. Enable the provider in Administration \u2192 AI Providers."
  },
  model_disabled: {
    status: 409,
    code: "model_disabled",
    message: "The selected AI model is currently disabled by the administrator."
  },
  missing_key: {
    status: 409,
    code: "missing_api_key",
    message: "The selected provider has no usable API key. An administrator must save the key again."
  },
  access_denied: {
    status: 403,
    code: "access_denied",
    message: "Your account is not authorized to use this AI engine. Ask an administrator for access."
  }
};
function httpError(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}
function resolveModel(ref, caller) {
  const { model, state } = resolveCatalogModel(ref ?? null, caller);
  if (!model) {
    const mapped = REASON_CODES[state.reason] ?? REASON_CODES.no_providers;
    throw httpError(state.detail, mapped.status, mapped.code);
  }
  if (!model.available) {
    const blocked = BLOCK_CODES[model.blockedBy ?? "model_disabled"];
    throw httpError(blocked.message, blocked.status, blocked.code);
  }
  const provider = db.prepare("SELECT base_url, api_key_enc, name FROM ai_providers WHERE id = ?").get(model.providerId);
  if (!provider) throw httpError("The selected provider no longer exists.", 409, "provider_not_found");
  const apiKey = decryptSecret(provider.api_key_enc);
  if (!apiKey && model.providerScope !== "local") throw httpError(BLOCK_CODES.missing_key.message, 409, "missing_api_key");
  if (model.providerScope === "local") {
    return {
      modelRowId: model.id,
      modelId: model.modelId,
      displayName: model.displayName,
      providerId: model.providerId,
      providerName: model.providerName,
      providerKind: "openai_compatible",
      providerScope: "local",
      contextWindow: model.contextWindow,
      maxOutput: model.maxOutput,
      ref: model.id,
      provider: { kind: "openai_compatible", baseUrl: model.providerBaseUrl, apiKey: apiKey ?? "", name: model.providerName, viaAgent: true }
    };
  }
  return {
    modelRowId: model.id,
    modelId: model.modelId,
    displayName: model.displayName,
    providerId: model.providerId,
    providerName: model.providerName,
    providerKind: model.providerKind,
    contextWindow: model.contextWindow,
    maxOutput: model.maxOutput,
    ref: model.id,
    providerScope: model.providerScope,
    provider: { kind: model.providerKind, baseUrl: model.providerBaseUrl, apiKey: apiKey ?? "", name: model.providerName, viaAgent: false }
  };
}
var MAX_PROJECT_CONTEXT_CHARS = 24e3;
function projectContext(projectId, userPrompt) {
  const project = db.prepare("SELECT name, description, preview_path FROM projects WHERE id = ?").get(projectId);
  if (!project) return "";
  const files = db.prepare("SELECT path, content, size FROM project_files WHERE project_id = ? ORDER BY path ASC LIMIT 400").all(projectId);
  if (files.length === 0) {
    return `

## Project context
The linked project "${project.name}" has no files yet. Create the files the user asks for.`;
  }
  const manifest = files.map((f) => `- ${f.path} (${f.size} bytes)`).join("\n");
  const lowerPrompt = userPrompt.toLowerCase();
  const prioritized = [...files].sort((a, b) => {
    const score = (path7) => {
      let value = 0;
      if (path7 === project.preview_path) value += 3;
      if (lowerPrompt.includes(path7.toLowerCase())) value += 5;
      if (path7.split("/").length === 1) value += 1;
      return value;
    };
    return score(b.path) - score(a.path);
  });
  let budget = MAX_PROJECT_CONTEXT_CHARS;
  const chunks = [];
  for (const file of prioritized) {
    if (file.size > 2e5) continue;
    const body = file.content.slice(0, budget);
    if (budget - body.length < 0) break;
    budget -= body.length;
    chunks.push(`### ${file.path}
\`\`\`
${body}
\`\`\``);
    if (budget < 2e3) break;
  }
  return `

## Project context
Project: "${project.name}"${project.description ? ` \u2014 ${project.description}` : ""}
Entry file: ${project.preview_path}

Files:
${manifest}

${chunks.join("\n\n")}`;
}
function buildPrompt(conversationId, model, userPrompt) {
  const systemPrompt = getSetting("system_prompt", "You are NOVA, an expert full-stack engineer.");
  const conversation = db.prepare("SELECT project_id FROM conversations WHERE id = ?").get(conversationId);
  const projectSection = conversation?.project_id ? projectContext(conversation.project_id, userPrompt) : "";
  const fileProtocol = "\n\n## Workspace file protocol\nWhen you create, modify or fix application files for the user, write every complete file inside a fenced block exactly like:\n```file path=index.html\n<full file content>\n```\nOutput complete file contents (never ellipses or partial snippets) and keep paths relative to the project root (index.html, styles.css, app.js). Use index.html as the entry page for any web application. Brief explanations may surround the blocks, but never paste an entire generated HTML document outside a ```file block.\n";
  const system = { role: "system", content: `${systemPrompt}${fileProtocol}${projectSection}` };
  const history = db.prepare(
    `SELECT role, content, status FROM messages WHERE conversation_id = ? AND status = 'complete' AND role IN ('user','assistant')
       ORDER BY created_at DESC, rowid DESC LIMIT 60`
  ).all(conversationId);
  const budget = Math.max(2e3, model.contextWindow - model.maxOutput - 600);
  let used = estimateTokens(system.content);
  const selected = [];
  for (const message of history) {
    if (!message.content.trim()) continue;
    const cost = estimateTokens(message.content);
    if (used + cost > budget && selected.length >= 2) break;
    used += cost;
    selected.push({ role: message.role, content: message.content });
  }
  selected.reverse();
  return [system, ...selected];
}

// server/localAgent.ts
init_db();
import crypto4 from "node:crypto";
var pending = /* @__PURE__ */ new Map();
var waiting = /* @__PURE__ */ new Map();
var lastSeenAt = 0;
var AGENT_TOKEN_KEY = "local_agent_token_hash";
var AGENT_SEEN_KEY = "local_agent_last_seen";
function hashAgentToken(token) {
  return crypto4.createHash("sha256").update(token).digest("hex");
}
function createAgentToken() {
  const token = `nvl_${crypto4.randomBytes(32).toString("base64url")}`;
  setSetting(AGENT_TOKEN_KEY, hashAgentToken(token));
  return token;
}
function revokeAgentToken() {
  setSetting(AGENT_TOKEN_KEY, "");
  failAllPending(new Error("Local agent credentials were revoked"));
}
function agentTokenConfigured() {
  return Boolean(getSetting(AGENT_TOKEN_KEY, ""));
}
function verifyAgentToken(token) {
  const stored = getSetting(AGENT_TOKEN_KEY, "");
  if (!stored || !token) return false;
  const given = hashAgentToken(token);
  return given.length === stored.length && crypto4.timingSafeEqual(Buffer.from(given), Buffer.from(stored));
}
function touchAgent() {
  lastSeenAt = Date.now();
  try {
    setSetting(AGENT_SEEN_KEY, new Date(lastSeenAt).toISOString());
  } catch {
  }
}
function agentOnline() {
  return lastSeenAt > 0 && Date.now() - lastSeenAt < 2500;
}
function agentStatus() {
  return {
    configured: agentTokenConfigured(),
    online: agentOnline(),
    lastSeenAt: getSetting(AGENT_SEEN_KEY, "") || null,
    pendingJobs: pending.size
  };
}
function nextJobForAgent() {
  const [job] = [...pending.values()];
  return job ?? null;
}
function completeJob(id, ok, result, error) {
  const job = pending.get(id);
  if (!job) return false;
  pending.delete(id);
  const waiter = waiting.get(id);
  if (!waiter) return true;
  waiting.delete(id);
  clearTimeout(waiter.timer);
  if (ok) waiter.resolve(result);
  else waiter.reject(new Error(error || "Local agent request failed"));
  return true;
}
function failAllPending(err) {
  pending.clear();
  for (const [id, waiter] of waiting) {
    clearTimeout(waiter.timer);
    waiting.delete(id);
    waiter.reject(err);
  }
}
function agentRequest(kind, payload, timeoutMs = 6e4) {
  if (!agentTokenConfigured()) {
    return Promise.reject(new Error("Local AI agent is not configured. Generate an agent token in Administration \u2192 Local AI Access."));
  }
  if (!agentOnline()) {
    return Promise.reject(new Error("Local AI agent is offline. Start the NOVA local agent on the administrator computer."));
  }
  const id = `job_${crypto4.randomUUID()}`;
  const job = { id, kind, payload, createdAt: Date.now() };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      waiting.delete(id);
      reject(new Error("Local AI agent timed out. The administrator computer may be offline or busy."));
    }, timeoutMs);
    timer.unref?.();
    waiting.set(id, {
      ...job,
      resolve,
      reject,
      timer
    });
    pending.set(id, job);
  });
}
function consumeAgentJob(id) {
  const job = pending.get(id);
  if (!job) return null;
  pending.delete(id);
  return job;
}

// server/ai.ts
var ProviderError = class extends Error {
  status;
  constructor(message, status) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
  }
};
async function* parseSse(response) {
  if (!response.body) throw new ProviderError("Provider returned an empty response body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index = buffer.indexOf("\n\n");
    while (index !== -1) {
      const rawEvent = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      for (const line of rawEvent.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        yield data;
      }
      index = buffer.indexOf("\n\n");
    }
  }
  const tail = buffer.trim();
  if (tail.startsWith("data:")) {
    const data = tail.slice(5).trim();
    if (data && data !== "[DONE]") yield data;
  }
}
async function readError(response) {
  try {
    const text = await response.text();
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed.error === "string") return parsed.error;
      if (parsed.error?.message) return parsed.error.message;
      if (parsed.message) return parsed.message;
    } catch {
    }
    return text.slice(0, 500) || `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}
function assertNotHtmlResponse(response) {
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/html") || contentType.includes("application/xhtml+xml")) {
    throw new ProviderError(
      "The provider endpoint returned an HTML page instead of an AI API response. Check the provider Base URL (it should be the API root, for example https://api.openai.com/v1 or https://ollama.com/v1).",
      502
    );
  }
}
function trimBaseUrl(baseUrl3, fallback) {
  const value = (baseUrl3 || fallback).trim();
  return value.replace(/\/+$/, "");
}
async function* streamCompletion(provider, options) {
  if (provider.viaAgent) {
    let result;
    try {
      result = await agentRequest("chat", {
        path: "/v1/chat/completions",
        body: {
          model: options.model,
          messages: options.messages,
          stream: false,
          max_tokens: options.maxOutput,
          temperature: options.temperature ?? 0.4
        }
      });
    } catch (err) {
      throw new ProviderError(err instanceof Error ? err.message : "Local AI agent request failed", 503);
    }
    const parsed = result;
    if (typeof parsed?.error === "string") throw new ProviderError(parsed.error, 502);
    if (parsed?.error?.message) throw new ProviderError(parsed.error.message, 502);
    const text = parsed?.choices?.[0]?.message?.content ?? parsed?.choices?.[0]?.text ?? "";
    if (text) yield text;
    return;
  }
  switch (provider.kind) {
    case "openai":
    case "openai_compatible": {
      const base = trimBaseUrl(provider.baseUrl, "https://api.openai.com/v1");
      const response = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${provider.apiKey}`
        },
        body: JSON.stringify({
          model: options.model,
          messages: options.messages,
          stream: true,
          max_tokens: options.maxOutput,
          temperature: options.temperature ?? 0.4
        }),
        signal: options.signal
      });
      if (!response.ok) throw new ProviderError(await readError(response), response.status);
      assertNotHtmlResponse(response);
      for await (const data of parseSse(response)) {
        try {
          const parsed = JSON.parse(data);
          if (parsed.error?.message) throw new ProviderError(parsed.error.message);
          const text = parsed.choices?.[0]?.delta?.content;
          if (text) yield text;
        } catch (err) {
          if (err instanceof ProviderError) throw err;
        }
      }
      return;
    }
    case "anthropic": {
      const base = trimBaseUrl(provider.baseUrl, "https://api.anthropic.com/v1");
      const system = options.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
      const messages = options.messages.filter((m) => m.role !== "system");
      const response = await fetch(`${base}/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": provider.apiKey,
          "anthropic-version": "2023-06-01"
        },
        body: JSON.stringify({
          model: options.model,
          max_tokens: options.maxOutput,
          temperature: options.temperature ?? 0.4,
          system: system || void 0,
          messages: messages.map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content })),
          stream: true
        }),
        signal: options.signal
      });
      if (!response.ok) throw new ProviderError(await readError(response), response.status);
      assertNotHtmlResponse(response);
      for await (const data of parseSse(response)) {
        try {
          const parsed = JSON.parse(data);
          if (parsed.type === "error" && parsed.error?.message) throw new ProviderError(parsed.error.message);
          if (parsed.type === "content_block_delta" && parsed.delta?.text) yield parsed.delta.text;
        } catch (err) {
          if (err instanceof ProviderError) throw err;
        }
      }
      return;
    }
    case "gemini": {
      const base = trimBaseUrl(provider.baseUrl, "https://generativelanguage.googleapis.com/v1beta");
      const system = options.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
      const contents = options.messages.filter((m) => m.role !== "system").map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));
      const response = await fetch(`${base}/models/${encodeURIComponent(options.model)}:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": provider.apiKey
        },
        body: JSON.stringify({
          contents,
          systemInstruction: system ? { parts: [{ text: system }] } : void 0,
          generationConfig: { maxOutputTokens: options.maxOutput, temperature: options.temperature ?? 0.4 }
        }),
        signal: options.signal
      });
      if (!response.ok) throw new ProviderError(await readError(response), response.status);
      assertNotHtmlResponse(response);
      for await (const data of parseSse(response)) {
        try {
          const parsed = JSON.parse(data);
          if (parsed.error?.message) throw new ProviderError(parsed.error.message);
          const parts = parsed.candidates?.[0]?.content?.parts ?? [];
          for (const part of parts) if (part.text) yield part.text;
        } catch (err) {
          if (err instanceof ProviderError) throw err;
        }
      }
      return;
    }
    default:
      throw new ProviderError(`Unsupported provider kind: ${provider.kind}`);
  }
}
async function listProviderModels(provider) {
  if (provider.viaAgent) {
    let result;
    try {
      result = await agentRequest("models", { path: "/v1/models" });
    } catch (err) {
      throw new ProviderError(err instanceof Error ? err.message : "Local AI agent request failed", 503);
    }
    const parsed2 = result;
    const list = Array.isArray(parsed2?.data) ? parsed2.data.map((m) => m.id) : Array.isArray(parsed2?.models) ? parsed2.models.map((m) => m.name) : [];
    return list.filter((id) => Boolean(id)).sort();
  }
  if (provider.kind === "openai" || provider.kind === "openai_compatible") {
    const base2 = trimBaseUrl(provider.baseUrl, "https://api.openai.com/v1");
    const response2 = await fetch(`${base2}/models`, { headers: { Authorization: `Bearer ${provider.apiKey}` } });
    if (!response2.ok) throw new ProviderError(await readError(response2), response2.status);
    assertNotHtmlResponse(response2);
    const parsed2 = await response2.json();
    return (parsed2.data ?? []).map((m) => m.id).filter((id) => Boolean(id)).sort();
  }
  if (provider.kind === "anthropic") {
    const base2 = trimBaseUrl(provider.baseUrl, "https://api.anthropic.com/v1");
    const response2 = await fetch(`${base2}/models`, {
      headers: { "x-api-key": provider.apiKey, "anthropic-version": "2023-06-01" }
    });
    if (!response2.ok) throw new ProviderError(await readError(response2), response2.status);
    const parsed2 = await response2.json();
    return (parsed2.data ?? []).map((m) => m.id).filter((id) => Boolean(id));
  }
  const base = trimBaseUrl(provider.baseUrl, "https://generativelanguage.googleapis.com/v1beta");
  const response = await fetch(`${base}/models`, { headers: { "x-goog-api-key": provider.apiKey } });
  if (!response.ok) throw new ProviderError(await readError(response), response.status);
  const parsed = await response.json();
  return (parsed.models ?? []).filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent")).map((m) => (m.name ?? "").replace(/^models\//, "")).filter(Boolean);
}

// server/projectFiles.ts
init_db();
init_crypto();

// server/templates.ts
var BASE_STYLES = `:root {
  color-scheme: dark;
  --bg: #07080d;
  --panel: #0f1220;
  --border: #1f2537;
  --text: #e8ecf6;
  --muted: #9aa4bf;
  --accent: #2f6bff;
  --accent-2: #7b5cff;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  background: var(--bg);
  color: var(--text);
  min-height: 100vh;
}
.container { max-width: 960px; margin: 0 auto; padding: 48px 20px; }
h1 { font-size: 32px; margin: 0 0 12px; }
p { color: var(--muted); line-height: 1.6; }
button {
  background: var(--accent);
  border: 0;
  color: white;
  padding: 10px 18px;
  border-radius: 10px;
  font-size: 15px;
  cursor: pointer;
}
button:hover { background: #1f56e0; }
.card {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 24px;
  margin-top: 24px;
}
`;
var TEMPLATES = {
  blank: {
    name: "Blank web app",
    description: "Minimal HTML, CSS and JavaScript starter",
    previewPath: "index.html",
    files: [
      {
        path: "index.html",
        content: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>My NOVA project</title>
    <link rel="stylesheet" href="styles.css" />
  </head>
  <body>
    <main class="container">
      <h1>Hello from NOVA</h1>
      <p>Edit <code>index.html</code>, <code>styles.css</code> or <code>app.js</code> in the code editor.</p>
      <div class="card">
        <button id="action">Click me</button>
        <p id="out">Nothing happened yet.</p>
      </div>
    </main>
    <script src="app.js"></script>
  </body>
</html>
`
      },
      { path: "styles.css", content: BASE_STYLES },
      {
        path: "app.js",
        content: `const button = document.getElementById('action');
const out = document.getElementById('out');
let clicks = 0;
button.addEventListener('click', () => {
  clicks += 1;
  out.textContent = \`You clicked \${clicks} time\${clicks === 1 ? '' : 's'}.\`;
});
`
      }
    ]
  },
  landing: {
    name: "Landing page",
    description: "Responsive marketing page with hero and feature cards",
    previewPath: "index.html",
    files: [
      {
        path: "index.html",
        content: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Nebula \u2014 ship faster</title>
    <link rel="stylesheet" href="styles.css" />
  </head>
  <body>
    <header class="nav">
      <span class="logo">Nebula</span>
      <nav><a href="#features">Features</a><a href="#contact">Contact</a></nav>
    </header>
    <section class="hero">
      <h1>Ship your next product in days, not months</h1>
      <p>Nebula gives small teams the tooling of a large engineering org.</p>
      <a class="cta" href="#features">Get started</a>
    </section>
    <section id="features" class="features">
      <article><h3>Fast by default</h3><p>Edge-ready builds with zero configuration.</p></article>
      <article><h3>Secure</h3><p>Server-side authorization on every request.</p></article>
      <article><h3>Observable</h3><p>Structured logs and clear error states.</p></article>
    </section>
    <footer id="contact">\xA9 <span id="year"></span> Nebula</footer>
    <script src="app.js"></script>
  </body>
</html>
`
      },
      {
        path: "styles.css",
        content: `${BASE_STYLES}
.nav { display: flex; align-items: center; justify-content: space-between; padding: 20px 32px; border-bottom: 1px solid var(--border); }
.logo { font-weight: 700; letter-spacing: 0.5px; }
.nav a { color: var(--muted); text-decoration: none; margin-left: 20px; font-size: 14px; }
.nav a:hover { color: var(--text); }
.hero { padding: 96px 24px 64px; text-align: center; }
.hero h1 { font-size: clamp(28px, 5vw, 48px); max-width: 720px; margin: 0 auto 16px; }
.hero p { max-width: 560px; margin: 0 auto 28px; }
.cta { display: inline-block; background: var(--accent); color: #fff; text-decoration: none; padding: 12px 24px; border-radius: 10px; }
.features { display: grid; gap: 16px; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); max-width: 960px; margin: 0 auto; padding: 24px; }
.features article { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 20px; }
footer { text-align: center; color: var(--muted); padding: 40px; font-size: 13px; }
`
      },
      {
        path: "app.js",
        content: `document.getElementById('year').textContent = String(new Date().getFullYear());
`
      }
    ]
  },
  todo: {
    name: "Task app",
    description: "Interactive task list with local persistence",
    previewPath: "index.html",
    files: [
      {
        path: "index.html",
        content: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Tasks</title>
    <link rel="stylesheet" href="styles.css" />
  </head>
  <body>
    <main class="container">
      <h1>Tasks</h1>
      <form id="form">
        <input id="input" placeholder="What needs doing?" autocomplete="off" />
        <button type="submit">Add</button>
      </form>
      <ul id="list"></ul>
      <p id="empty">No tasks yet.</p>
    </main>
    <script src="app.js"></script>
  </body>
</html>
`
      },
      {
        path: "styles.css",
        content: `${BASE_STYLES}
form { display: flex; gap: 10px; margin-bottom: 20px; }
input { flex: 1; padding: 12px; border-radius: 10px; border: 1px solid var(--border); background: var(--panel); color: var(--text); }
ul { list-style: none; padding: 0; margin: 0; }
li { display: flex; justify-content: space-between; align-items: center; padding: 12px 16px; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; margin-bottom: 8px; }
li.done span { text-decoration: line-through; color: var(--muted); }
li button { background: transparent; color: #ff6b6b; padding: 4px 8px; }
`
      },
      {
        path: "app.js",
        content: `const KEY = 'nova-tasks';
const list = document.getElementById('list');
const empty = document.getElementById('empty');
const input = document.getElementById('input');
let tasks = JSON.parse(localStorage.getItem(KEY) || '[]');

function render() {
  list.innerHTML = '';
  empty.style.display = tasks.length ? 'none' : 'block';
  tasks.forEach((task, index) => {
    const li = document.createElement('li');
    if (task.done) li.className = 'done';
    const label = document.createElement('span');
    label.textContent = task.title;
    label.style.cursor = 'pointer';
    label.addEventListener('click', () => {
      tasks[index].done = !tasks[index].done;
      save();
    });
    const remove = document.createElement('button');
    remove.textContent = 'Delete';
    remove.addEventListener('click', () => {
      tasks.splice(index, 1);
      save();
    });
    li.append(label, remove);
    list.append(li);
  });
}

function save() {
  localStorage.setItem(KEY, JSON.stringify(tasks));
  render();
}

document.getElementById('form').addEventListener('submit', (event) => {
  event.preventDefault();
  const title = input.value.trim();
  if (!title) return;
  tasks.push({ title, done: false });
  input.value = '';
  save();
});

render();
`
      }
    ]
  }
};
var TEMPLATE_KEYS = Object.keys(TEMPLATES);

// server/projectFiles.ts
init_env();
function getProject(projectId, ownerId) {
  if (ownerId) {
    return db.prepare("SELECT * FROM projects WHERE id = ? AND owner_id = ?").get(projectId, ownerId);
  }
  return db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId);
}
function requireProject(projectId, ownerId) {
  const project = getProject(projectId, ownerId);
  if (!project) fail(404, "Project not found", "project_not_found");
  return project;
}
function createProject(ownerId, input) {
  const name = input.name.trim().slice(0, 120) || "Untitled project";
  const templateKey = input.template && TEMPLATES[input.template] ? input.template : "blank";
  const template = TEMPLATES[templateKey];
  const id = newId("prj");
  const now = nowIso();
  const create = db.transaction(() => {
    db.prepare(
      "INSERT INTO projects (id, owner_id, name, description, template, preview_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(id, ownerId, name, (input.description ?? "").slice(0, 500), templateKey, template.previewPath, now, now);
    const insertFile = db.prepare(
      "INSERT INTO project_files (id, project_id, path, content, is_binary, size, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)"
    );
    for (const file of template.files) {
      insertFile.run(newId("pfl"), id, file.path, file.content, Buffer.byteLength(file.content), now);
    }
  });
  create();
  return getProject(id, ownerId);
}
function listProjectFiles(projectId) {
  const rows = db.prepare("SELECT id, path, size, updated_at FROM project_files WHERE project_id = ? ORDER BY path ASC").all(projectId);
  return rows.map((row) => ({ id: row.id, path: row.path, size: row.size, updatedAt: row.updated_at }));
}
function getProjectFile(projectId, path7) {
  return db.prepare("SELECT * FROM project_files WHERE project_id = ? AND path = ?").get(projectId, sanitizeRelPath(path7));
}
function upsertProjectFile(projectId, rawPath, content) {
  const path7 = sanitizeRelPath(rawPath);
  const size = Buffer.byteLength(content);
  if (size > LIMITS.maxProjectFileBytes) fail(413, `File ${path7} exceeds the ${LIMITS.maxProjectFileBytes} byte limit`, "file_too_large");
  const now = nowIso();
  db.prepare(
    `INSERT INTO project_files (id, project_id, path, content, is_binary, size, updated_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)
     ON CONFLICT(project_id, path) DO UPDATE SET content = excluded.content, size = excluded.size, updated_at = excluded.updated_at`
  ).run(newId("pfl"), projectId, path7, content, size, now);
  db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now, projectId);
  return { path: path7, size };
}
function deleteProjectFile(projectId, rawPath) {
  const path7 = sanitizeRelPath(rawPath);
  const result = db.prepare("DELETE FROM project_files WHERE project_id = ? AND path = ?").run(projectId, path7);
  if (result.changes === 0) fail(404, `File not found: ${path7}`, "file_not_found");
  db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(nowIso(), projectId);
}
function extractFileBlocks(text) {
  const blocks = [];
  const pattern = /```file[ \t]+path=("[^"]+"|'[^']+'|\S+)[^\n]*\n([\s\S]*?)```/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const rawPath = match[1].replace(/^["']|["']$/g, "");
    const content = match[2];
    try {
      const path7 = sanitizeRelPath(rawPath);
      if (Buffer.byteLength(content) > LIMITS.maxProjectFileBytes) continue;
      blocks.push({ path: path7, content });
    } catch {
    }
  }
  const seen = /* @__PURE__ */ new Set();
  return blocks.filter((block) => {
    if (seen.has(block.path)) return false;
    seen.add(block.path);
    return true;
  });
}
function applyFileBlocks(projectId, blocks) {
  if (blocks.length === 0) return [];
  const applied = [];
  const apply = db.transaction(() => {
    for (const block of blocks) {
      upsertProjectFile(projectId, block.path, block.content);
      applied.push(block.path);
    }
  });
  apply();
  return applied;
}
function projectStats(projectId) {
  const row = db.prepare("SELECT COUNT(*) AS files, COALESCE(SUM(size),0) AS bytes FROM project_files WHERE project_id = ?").get(projectId);
  return { files: row.files, bytes: row.bytes };
}

// server/routes/chat.ts
init_env();
init_crypto();
var chatRouter = Router2();
chatRouter.use(requireAuth);
function ownedConversation(id, userId) {
  const row = db.prepare("SELECT * FROM conversations WHERE id = ? AND owner_id = ?").get(id, userId);
  if (!row) fail(404, "Conversation not found", "conversation_not_found");
  return row;
}
function messageList(conversationId, limit, before) {
  const rows = before ? db.prepare(
    `SELECT * FROM messages WHERE conversation_id = ? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT ?`
  ).all(conversationId, before, limit) : db.prepare(`SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(conversationId, limit);
  return rows.reverse();
}
chatRouter.get(
  "/conversations",
  asyncRoute(async (req, res) => {
    const limit = clamp(Number(req.query.limit ?? 30), 1, 100);
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
    const search = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const rows = search ? db.prepare(
      `SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
             FROM conversations c WHERE c.owner_id = ? AND c.title LIKE ?
             ORDER BY COALESCE(c.last_message_at, c.updated_at) DESC LIMIT ? OFFSET ?`
    ).all(req.user.id, `%${search}%`, limit, offset) : db.prepare(
      `SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
             FROM conversations c WHERE c.owner_id = ?
             ORDER BY COALESCE(c.last_message_at, c.updated_at) DESC LIMIT ? OFFSET ?`
    ).all(req.user.id, limit, offset);
    const total = db.prepare("SELECT COUNT(*) AS n FROM conversations WHERE owner_id = ?").get(req.user.id).n;
    res.json({ conversations: rows, total, limit, offset });
  })
);
var createConversationSchema = z2.object({
  title: z2.string().max(200).optional(),
  projectId: z2.string().max(64).nullable().optional(),
  modelRef: z2.string().max(64).nullable().optional()
});
chatRouter.post(
  "/conversations",
  asyncRoute(async (req, res) => {
    const parsed = createConversationSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "Invalid conversation payload", "invalid_input");
    if (parsed.data.projectId) requireProject(parsed.data.projectId, req.user.id);
    const id = newId("cnv");
    const now = nowIso();
    db.prepare(
      `INSERT INTO conversations (id, owner_id, project_id, title, model_ref, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(id, req.user.id, parsed.data.projectId ?? null, parsed.data.title?.trim() || "New conversation", parsed.data.modelRef ?? null, now, now);
    res.status(201).json({ conversation: ownedConversation(id, req.user.id) });
  })
);
chatRouter.get(
  "/conversations/:id",
  asyncRoute(async (req, res) => {
    const conversation = ownedConversation(String(req.params.id), req.user.id);
    const limit = clamp(Number(req.query.limit ?? 200), 1, 500);
    const before = typeof req.query.before === "string" ? req.query.before : void 0;
    const messages = messageList(conversation.id, limit, before);
    const project = conversation.project_id ? requireProject(conversation.project_id, req.user.id) : null;
    res.json({ conversation, messages, project, hasMore: messages.length === limit });
  })
);
chatRouter.patch(
  "/conversations/:id",
  asyncRoute(async (req, res) => {
    const conversation = ownedConversation(String(req.params.id), req.user.id);
    const schema = z2.object({
      title: z2.string().min(1).max(200).optional(),
      projectId: z2.string().max(64).nullable().optional(),
      modelRef: z2.string().max(64).nullable().optional()
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "Invalid conversation update", "invalid_input");
    if (parsed.data.projectId) requireProject(parsed.data.projectId, req.user.id);
    db.prepare(
      `UPDATE conversations SET title = ?, project_id = ?, model_ref = ?, updated_at = ? WHERE id = ? AND owner_id = ?`
    ).run(
      parsed.data.title?.trim() || conversation.title,
      parsed.data.projectId === void 0 ? conversation.project_id : parsed.data.projectId,
      parsed.data.modelRef === void 0 ? conversation.model_ref : parsed.data.modelRef,
      nowIso(),
      conversation.id,
      req.user.id
    );
    res.json({ conversation: ownedConversation(conversation.id, req.user.id) });
  })
);
chatRouter.delete(
  "/conversations/:id",
  asyncRoute(async (req, res) => {
    const conversation = ownedConversation(String(req.params.id), req.user.id);
    db.prepare("DELETE FROM conversations WHERE id = ? AND owner_id = ?").run(conversation.id, req.user.id);
    res.json({ ok: true });
  })
);
chatRouter.get(
  "/models",
  asyncRoute(async (req, res) => {
    res.json(publicModels(req.user));
  })
);
var attachmentSchema = z2.object({ uploadId: z2.string().min(3).max(64) });
var sendSchema = z2.object({
  conversationId: z2.string().min(3).max(64).optional().nullable(),
  projectId: z2.string().max(64).optional().nullable(),
  modelRef: z2.string().max(64).optional().nullable(),
  content: z2.string().max(6e4).default(""),
  clientRequestId: z2.string().min(8).max(120),
  retry: z2.boolean().optional(),
  attachments: z2.array(attachmentSchema).max(8).optional()
});
var TEXT_KINDS = /* @__PURE__ */ new Set(["code", "document"]);
var BUILD_INTENT = /\b(create|build|make|generate|develop|design|scaffold|code)\b|اعمل|اصنع|ابن|انشئ|أنشئ|صمم/i;
var BUILD_TARGET = /\b(app|application|website|web app|site|landing|page|calculator|dashboard|todo|game|portfolio|form|component|clone|ui|html|css|js|react)\b|تطبيق|موقع|صفحة|لعبة|حاسبة/i;
function isBuildRequest(text) {
  return BUILD_INTENT.test(text) && BUILD_TARGET.test(text);
}
function isNovaInfrastructureDocument(content) {
  return /src=["']\/assets\/index-[^"']+\.js["']/.test(content) || /\/api\/(auth|chat|admin|local-agent)\b/.test(content) || /id=["']root["'][^>]*>\s*<\/?div[^>]*>\s*<script[^>]+\/assets\//.test(content);
}
function fallbackHtmlDocument(text) {
  const fenced = text.match(/```(?:html)?[ \t]*\n([\s\S]*?)```/i);
  if (fenced && /<!doctype html|<html[\s>]/i.test(fenced[1])) {
    return { path: "index.html", content: fenced[1].trim() };
  }
  const start = text.search(/<!doctype html|<html[\s>]/i);
  if (start === -1) return null;
  const endMatch = /<\/html>/i.exec(text.slice(start));
  if (!endMatch) return null;
  return { path: "index.html", content: text.slice(start, start + endMatch.index + endMatch[0].length).trim() };
}
function attachmentContext(ownerId, ids) {
  if (ids.length === 0) return { text: "", ids: [] };
  const placeholders = ids.map(() => "?").join(",");
  const rows = db.prepare(`SELECT * FROM uploads WHERE owner_id = ? AND id IN (${placeholders})`).all(ownerId, ...ids);
  const parts = [];
  let budget = 16e3;
  for (const row of rows) {
    if (TEXT_KINDS.has(row.kind) && budget > 0) {
      try {
        const raw = fs2.readFileSync(path2.join(UPLOAD_DIR, row.stored_name), "utf8");
        const body = raw.slice(0, budget);
        budget -= body.length;
        parts.push(`Attached file ${row.filename}:
\`\`\`
${body}
\`\`\``);
      } catch {
        parts.push(`Attached file ${row.filename} (could not be read).`);
      }
    } else {
      parts.push(`Attached ${row.kind} file: ${row.filename} (${row.mime}, ${row.size} bytes).`);
    }
  }
  return { text: parts.join("\n\n"), ids: rows.map((row) => row.id) };
}
chatRouter.post(
  "/chat/send",
  asyncRoute(async (req, res) => {
    const user = req.user;
    rateLimit(`chat:${user.id}`, 40, 6e4);
    const parsed = sendSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, parsed.error.issues[0]?.message ?? "Invalid message payload", "invalid_input");
    const body = parsed.data;
    if (!body.content.trim() && (body.attachments?.length ?? 0) === 0) fail(400, "Message content is required", "empty_message");
    let conversation;
    if (body.conversationId) {
      conversation = ownedConversation(body.conversationId, user.id);
    } else {
      if (body.projectId) requireProject(body.projectId, user.id);
      const id = newId("cnv");
      const now2 = nowIso();
      db.prepare(
        `INSERT INTO conversations (id, owner_id, project_id, title, model_ref, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(id, user.id, body.projectId ?? null, "New conversation", body.modelRef ?? null, now2, now2);
      conversation = ownedConversation(id, user.id);
    }
    let model;
    try {
      model = resolveModel(body.modelRef ?? conversation.model_ref, user);
    } catch (err) {
      const status = err.status ?? 409;
      const code = err.code ?? "model_unavailable";
      fail(status, err.message, code);
    }
    const attachments = attachmentContext(user.id, (body.attachments ?? []).map((a) => a.uploadId));
    const promptText = attachments.text ? `${body.content}

${attachments.text}`.trim() : body.content.trim();
    const existing = db.prepare("SELECT * FROM messages WHERE conversation_id = ? AND client_request_id = ?").get(conversation.id, body.clientRequestId);
    if (existing && !body.retry) {
      res.json({ duplicate: true, conversationId: conversation.id, userMessage: existing });
      return;
    }
    let autoCreatedProjectId = null;
    if (!conversation.project_id && !existing && isBuildRequest(body.content)) {
      const projectName = body.content.replace(/\s+/g, " ").trim().slice(0, 60) || "New project";
      const created = createProject(user.id, { name: projectName, description: "Generated from chat", template: "blank" });
      db.prepare("UPDATE conversations SET project_id = ? WHERE id = ? AND owner_id = ?").run(created.id, conversation.id, user.id);
      autoCreatedProjectId = created.id;
      conversation = ownedConversation(conversation.id, user.id);
    }
    const now = nowIso();
    let userMessageId = existing?.id ?? "";
    const persistUserMessage = db.transaction(() => {
      if (!existing) {
        const id = newId("msg");
        db.prepare(
          `INSERT INTO messages (id, conversation_id, role, content, model_ref, status, client_request_id, tokens_in, created_at)
           VALUES (?, ?, 'user', ?, ?, 'complete', ?, ?, ?)`
        ).run(id, conversation.id, promptText, model.modelRowId, body.clientRequestId, estimateTokens(promptText), now);
        userMessageId = id;
        for (const uploadId of attachments.ids) {
          db.prepare("UPDATE uploads SET conversation_id = ? WHERE id = ? AND owner_id = ?").run(conversation.id, uploadId, user.id);
        }
        const title = conversation.title === "New conversation" || !conversation.title.trim() ? promptText.replace(/\s+/g, " ").slice(0, 70) || "New conversation" : conversation.title;
        db.prepare(
          `UPDATE conversations SET title = ?, updated_at = ?, last_message_at = ?, model_ref = ? WHERE id = ? AND owner_id = ?`
        ).run(title, now, now, model.modelRowId, conversation.id, user.id);
      } else {
        db.prepare("UPDATE conversations SET updated_at = ?, last_message_at = ?, model_ref = ? WHERE id = ? AND owner_id = ?").run(
          now,
          now,
          model.modelRowId,
          conversation.id,
          user.id
        );
      }
    });
    persistUserMessage();
    const verified = ownedConversation(conversation.id, user.id);
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
    const sendEvent = (event, data) => {
      if (res.writableEnded) return;
      res.write(`event: ${event}
data: ${JSON.stringify(data)}

`);
    };
    const controller = new AbortController();
    let clientGone = false;
    const onResponseClose = () => {
      if (!res.writableEnded) {
        clientGone = true;
        controller.abort();
      }
    };
    res.on("close", onResponseClose);
    sendEvent("start", {
      conversationId: verified.id,
      userMessageId,
      projectId: verified.project_id ?? null,
      model: { ref: model.modelRowId, id: model.modelId, name: model.displayName, provider: model.providerName }
    });
    let assistantText = "";
    let failed = false;
    let failureMessage = "";
    let failureReason = "";
    let activeModel = model;
    let routing = null;
    try {
      const raw = getSetting("fallback_config", "");
      if (raw) {
        const parsedConfig = JSON.parse(raw);
        if (parsedConfig?.enabled) routing = parsedConfig;
      }
    } catch {
      routing = null;
    }
    const triggers = routing?.triggers ?? {};
    const tryModels = [model];
    if (routing) {
      const fallbackRefs = (routing.fallbacks ?? []).slice().sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100)).map((entry) => entry.modelRowId).filter((ref) => Boolean(ref) && ref !== model.modelRowId);
      for (const ref of fallbackRefs) {
        if (tryModels.length >= 4) break;
        try {
          tryModels.push(resolveModel(ref, user));
        } catch {
        }
      }
    }
    const temperature = Number(getSetting("temperature", "0.7")) || 0.7;
    for (let index = 0; index < tryModels.length; index += 1) {
      const candidate = tryModels[index];
      activeModel = candidate;
      assistantText = "";
      const messages = buildPrompt(verified.id, candidate, promptText);
      try {
        for await (const chunk of streamCompletion(candidate.provider, {
          model: candidate.modelId,
          messages,
          maxOutput: candidate.maxOutput,
          temperature,
          signal: controller.signal
        })) {
          assistantText += chunk;
          sendEvent("delta", { text: chunk });
        }
        failed = false;
        failureMessage = "";
        if (index > 0) {
          try {
            db.prepare(
              "INSERT INTO fallback_events (id, user_id, conversation_id, primary_model_id, used_model_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
            ).run(newId("fev"), user.id, verified.id, model.modelRowId, candidate.modelRowId, failureReason, nowIso());
          } catch (logErr) {
            logError("chat.fallback_log", logErr instanceof Error ? logErr.message : String(logErr), null, user.id);
          }
        }
        break;
      } catch (err) {
        if (controller.signal.aborted && clientGone) {
          break;
        }
        failureMessage = err instanceof ProviderError ? err.message : err instanceof Error ? err.message : "The AI provider request failed.";
        const status = err instanceof ProviderError ? err.status : void 0;
        failureReason = status === 429 ? "rate_limited" : status === 404 || status === 400 ? "model_unavailable" : /timeout|timed out|aborted/i.test(failureMessage) ? "timeout" : "provider_failure";
        const triggerName = failureReason === "rate_limited" ? "rateLimited" : failureReason === "timeout" ? "timeout" : failureReason === "model_unavailable" ? "modelUnavailable" : "providerFailure";
        const allowed = triggers[triggerName] !== false;
        const hasNext = index + 1 < tryModels.length;
        if (!allowed || !hasNext) {
          failed = true;
          logError("chat.provider", failureMessage, { provider: candidate.providerName, model: candidate.modelId }, user.id);
          break;
        }
      }
    }
    const finalText = assistantText.trim();
    const finishedAt = nowIso();
    let assistantMessageId = null;
    const tokensIn = estimateTokens(promptText);
    const tokensOut = estimateTokens(assistantText);
    const pricing = db.prepare("SELECT input_price_per_million, output_price_per_million FROM ai_models WHERE id = ?").get(activeModel.modelRowId);
    let costMicros = 0;
    let costSource = "unavailable";
    if (pricing && (pricing.input_price_per_million != null || pricing.output_price_per_million != null)) {
      costMicros = Math.round(Number(pricing.input_price_per_million ?? 0) * tokensIn + Number(pricing.output_price_per_million ?? 0) * tokensOut);
      costSource = "estimated";
    }
    try {
      const finish = db.transaction(() => {
        if (finalText) {
          assistantMessageId = newId("msg");
          db.prepare(
            `INSERT INTO messages (id, conversation_id, role, content, model_ref, provider_id, status, error, tokens_in, tokens_out, created_at)
             VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, 0, ?, ?)`
          ).run(
            assistantMessageId,
            verified.id,
            assistantText,
            activeModel.modelRowId,
            activeModel.providerId,
            failed ? "error" : "complete",
            failed ? failureMessage : null,
            tokensOut,
            finishedAt
          );
        }
        db.prepare("UPDATE conversations SET updated_at = ?, last_message_at = ? WHERE id = ? AND owner_id = ?").run(
          finishedAt,
          finishedAt,
          verified.id,
          user.id
        );
        db.prepare(
          `INSERT INTO usage_events (id, user_id, provider_id, model_ref, model_id, engine, conversation_id, kind, tokens_in, tokens_out, ok, error,
                                    token_source, cost_micros, cost_source, request_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'chat', ?, ?, ?, ?, 'estimated', ?, ?, ?, ?)`
        ).run(
          newId("use"),
          user.id,
          activeModel.providerId,
          activeModel.modelRowId,
          activeModel.modelId,
          activeModel.providerScope === "local" ? "local" : "cloud",
          verified.id,
          tokensIn,
          tokensOut,
          failed ? 0 : 1,
          failed ? failureMessage : null,
          costMicros,
          costSource,
          body.clientRequestId ?? null,
          finishedAt
        );
      });
      finish();
    } catch (err) {
      logError("chat.persist", err instanceof Error ? err.message : String(err), null, user.id);
      sendEvent("error", { message: "The reply could not be saved. Please retry.", code: "persist_failed" });
      res.end();
      return;
    }
    let appliedFiles = [];
    const currentProjectId = ownedConversation(verified.id, user.id).project_id;
    if (!failed && finalText && currentProjectId) {
      try {
        let blocks = extractFileBlocks(assistantText).filter((block) => !isNovaInfrastructureDocument(block.content));
        if (blocks.length === 0) {
          const fallback = fallbackHtmlDocument(assistantText);
          if (fallback && !isNovaInfrastructureDocument(fallback.content)) blocks = [fallback];
        }
        if (blocks.length > 0) {
          if (autoCreatedProjectId === currentProjectId) {
            db.prepare("DELETE FROM project_files WHERE project_id = ?").run(currentProjectId);
          }
          appliedFiles = applyFileBlocks(currentProjectId, blocks);
        }
      } catch (err) {
        logError("chat.apply_files", err instanceof Error ? err.message : String(err), null, user.id);
      }
    }
    if (appliedFiles.length > 0) sendEvent("files", { applied: appliedFiles, projectId: currentProjectId });
    if (failed) {
      sendEvent("error", { message: failureMessage, code: "provider_error", retryable: true });
    } else {
      sendEvent("done", {
        conversationId: verified.id,
        messageId: assistantMessageId,
        projectId: currentProjectId,
        stopped: clientGone,
        appliedFiles
      });
    }
    res.end();
  })
);
chatRouter.get(
  "/usage/summary",
  asyncRoute(async (req, res) => {
    const isAdmin2 = req.user.role === "owner" || req.user.role === "admin";
    const scope = isAdmin2 ? "" : "AND user_id = ?";
    const params = isAdmin2 ? [] : [req.user.id];
    const rows = db.prepare(
      `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS requests,
                COALESCE(SUM(tokens_in), 0) AS tokens_in, COALESCE(SUM(tokens_out), 0) AS tokens_out,
                COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS failures
         FROM usage_events WHERE created_at >= ? ${scope}
         GROUP BY day ORDER BY day DESC LIMIT 30`
    ).all(new Date(Date.now() - 30 * 864e5).toISOString(), ...params);
    res.json({ days: rows, limits: { maxUploadBytes: LIMITS.maxUploadBytes } });
  })
);

// server/routes/projects.ts
init_db();
init_auth();
import { Router as Router3 } from "express";
import { z as z3 } from "zod";
import crypto5 from "node:crypto";
import fs3 from "node:fs";
import path3 from "node:path";
init_env();
var projectsRouter = Router3();
projectsRouter.use(requireAuth);
projectsRouter.get(
  "/templates",
  asyncRoute(async (_req, res) => {
    res.json({
      templates: TEMPLATE_KEYS.map((key) => ({
        key,
        name: TEMPLATES[key].name,
        description: TEMPLATES[key].description,
        files: TEMPLATES[key].files.length
      }))
    });
  })
);
projectsRouter.get(
  "/projects",
  asyncRoute(async (req, res) => {
    const limit = clamp(Number(req.query.limit ?? 24), 1, 100);
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
    const search = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const rows = db.prepare(
      `SELECT p.*, (SELECT COUNT(*) FROM project_files f WHERE f.project_id = p.id) AS file_count,
                (SELECT COUNT(*) FROM conversations c WHERE c.project_id = p.id) AS conversation_count
         FROM projects p WHERE p.owner_id = ? ${search ? "AND p.name LIKE ?" : ""}
         ORDER BY p.updated_at DESC LIMIT ? OFFSET ?`
    ).all(...search ? [req.user.id, `%${search}%`, limit, offset] : [req.user.id, limit, offset]);
    const total = db.prepare("SELECT COUNT(*) AS n FROM projects WHERE owner_id = ?").get(req.user.id).n;
    res.json({ projects: rows, total, limit, offset });
  })
);
var createSchema = z3.object({
  name: z3.string().min(1).max(120),
  description: z3.string().max(2e3).optional(),
  template: z3.string().max(40).optional()
});
projectsRouter.post(
  "/projects",
  asyncRoute(async (req, res) => {
    const parsed = createSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "A project name is required", "invalid_input");
    if (parsed.data.template && !TEMPLATES[parsed.data.template]) fail(400, "Unknown project template", "invalid_template");
    const project = createProject(req.user.id, parsed.data);
    res.status(201).json({ project, files: listProjectFiles(project.id) });
  })
);
projectsRouter.get(
  "/projects/:id",
  asyncRoute(async (req, res) => {
    const project = requireProject(String(req.params.id), req.user.id);
    res.json({ project, files: listProjectFiles(project.id), stats: projectStats(project.id) });
  })
);
projectsRouter.patch(
  "/projects/:id",
  asyncRoute(async (req, res) => {
    const project = requireProject(String(req.params.id), req.user.id);
    const schema = z3.object({
      name: z3.string().min(1).max(120).optional(),
      description: z3.string().max(2e3).optional(),
      previewPath: z3.string().max(300).optional()
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "Invalid project update", "invalid_input");
    db.prepare("UPDATE projects SET name = ?, description = ?, preview_path = ?, updated_at = ? WHERE id = ?").run(
      parsed.data.name?.trim() || project.name,
      parsed.data.description ?? project.description,
      parsed.data.previewPath ? sanitizeRelPath(parsed.data.previewPath) : project.preview_path,
      nowIso(),
      project.id
    );
    res.json({ project: requireProject(project.id, req.user.id) });
  })
);
projectsRouter.delete(
  "/projects/:id",
  asyncRoute(async (req, res) => {
    const project = requireProject(String(req.params.id), req.user.id);
    db.prepare("DELETE FROM projects WHERE id = ?").run(project.id);
    res.json({ ok: true });
  })
);
projectsRouter.get(
  "/projects/:id/preview-token",
  asyncRoute(async (req, res) => {
    const project = requireProject(String(req.params.id), req.user.id);
    res.json({
      token: createPreviewToken(project.id, req.user.id),
      path: project.preview_path,
      expiresInMs: PREVIEW_TOKEN_TTL_MS
    });
  })
);
projectsRouter.get(
  "/projects/:id/files",
  asyncRoute(async (req, res) => {
    const project = requireProject(String(req.params.id), req.user.id);
    res.json({ files: listProjectFiles(project.id), stats: projectStats(project.id) });
  })
);
projectsRouter.get(
  "/projects/:id/file",
  asyncRoute(async (req, res) => {
    const project = requireProject(String(req.params.id), req.user.id);
    const relPath = sanitizeRelPath(String(req.query.path ?? ""));
    const file = getProjectFile(project.id, relPath);
    if (!file) fail(404, "File not found in this project", "file_not_found");
    res.json({ file });
  })
);
var writeSchema = z3.object({ path: z3.string().min(1).max(300), content: z3.string().max(2e6) });
projectsRouter.put(
  "/projects/:id/file",
  asyncRoute(async (req, res) => {
    const project = requireProject(String(req.params.id), req.user.id);
    const parsed = writeSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "A file path and content are required", "invalid_input");
    const result = upsertProjectFile(project.id, parsed.data.path, parsed.data.content);
    db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(nowIso(), project.id);
    res.json({ file: { path: result.path, size: result.size } });
  })
);
projectsRouter.delete(
  "/projects/:id/file",
  asyncRoute(async (req, res) => {
    const project = requireProject(String(req.params.id), req.user.id);
    const relPath = sanitizeRelPath(String(req.query.path ?? ""));
    if (relPath === project.preview_path) fail(400, "The preview entry file cannot be deleted", "protected_file");
    deleteProjectFile(project.id, relPath);
    res.json({ ok: true });
  })
);
var previewRouter = Router3();
var PREVIEW_TOKEN_TTL_MS = 60 * 60 * 1e3;
function previewSignature(payload) {
  return crypto5.createHmac("sha256", SECRET_KEY).update(payload).digest("base64url");
}
function createPreviewToken(projectId, userId) {
  const body = Buffer.from(
    JSON.stringify({ p: projectId, u: userId, e: Date.now() + PREVIEW_TOKEN_TTL_MS })
  ).toString("base64url");
  return `${body}.${previewSignature(body)}`;
}
function verifyPreviewToken(token) {
  const [body, signature] = token.split(".");
  if (!body || !signature) return null;
  const expected = previewSignature(body);
  const given = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length || !crypto5.timingSafeEqual(given, wanted)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (typeof parsed.p !== "string" || typeof parsed.u !== "string" || typeof parsed.e !== "number") return null;
    if (Date.now() > parsed.e) return null;
    return { projectId: parsed.p, userId: parsed.u };
  } catch {
    return null;
  }
}
var MIME = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  txt: "text/plain; charset=utf-8",
  md: "text/plain; charset=utf-8",
  mp4: "video/mp4",
  webm: "video/webm",
  woff2: "font/woff2"
};
previewRouter.get("/:token/:projectId/*splat", asyncRoute(async (req, res) => {
  const projectId = String(req.params.projectId);
  const claims = verifyPreviewToken(String(req.params.token));
  if (!claims || claims.projectId !== projectId) {
    res.status(403).type("text/plain").send("This preview link has expired. Reopen the workspace to refresh it.");
    return;
  }
  const project = db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId);
  if (!project) {
    res.status(404).type("text/plain").send("Preview not found");
    return;
  }
  if (project.owner_id !== claims.userId) {
    res.status(403).type("text/plain").send("This preview belongs to another account");
    return;
  }
  const rawPath = Array.isArray(req.params.splat) ? req.params.splat.join("/") : String(req.params.splat ?? "");
  let relPath = rawPath.replace(/^\/+/, "");
  if (!relPath) relPath = project.preview_path;
  const file = getProjectFile(project.id, sanitizeRelPath(relPath));
  if (!file) {
    const fallback = getProjectFile(project.id, project.preview_path);
    if (!fallback) {
      res.status(404).type("text/html").send('<!doctype html><meta charset="utf-8"><body style="background:#07080d;color:#e8ecf6;font-family:system-ui;padding:40px">This project has no preview file yet. Ask NOVA to create one.</body>');
      return;
    }
    res.setHeader("Content-Type", MIME.html);
    res.send(fallback.content);
    return;
  }
  const ext = file.path.split(".").pop()?.toLowerCase() ?? "";
  res.setHeader("Content-Type", MIME[ext] ?? "application/octet-stream");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval' https:; frame-ancestors 'self'"
  );
  res.send(file.content);
}));
var mediaRouter = Router3();
mediaRouter.use(requireAuth);
mediaRouter.get(
  "/media/:uploadId",
  asyncRoute(async (req, res) => {
    const row = db.prepare("SELECT * FROM uploads WHERE id = ?").get(req.params.uploadId);
    if (!row) fail(404, "File not found", "upload_not_found");
    if (row.owner_id !== req.user.id && req.user.role === "user") fail(403, "This file belongs to another account", "forbidden");
    const full = path3.join(UPLOAD_DIR, row.stored_name);
    if (!fs3.existsSync(full)) fail(410, "The stored file is no longer available", "file_missing");
    res.setHeader("Content-Type", row.mime);
    res.setHeader("Content-Disposition", `inline; filename="${row.filename.replace(/"/g, "")}"`);
    res.setHeader("Cache-Control", "private, max-age=300");
    const stat = fs3.statSync(full);
    const range = req.headers.range;
    if (range && row.mime.startsWith("video/")) {
      const match = /bytes=(\d*)-(\d*)/.exec(range);
      const start = match?.[1] ? Number(match[1]) : 0;
      const end = match?.[2] ? Number(match[2]) : Math.min(start + LIMITS.maxUploadBytes - 1, stat.size - 1);
      res.status(206);
      res.setHeader("Content-Range", `bytes ${start}-${end}/${stat.size}`);
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Length", String(end - start + 1));
      fs3.createReadStream(full, { start, end }).pipe(res);
      return;
    }
    res.setHeader("Content-Length", String(stat.size));
    fs3.createReadStream(full).pipe(res);
  })
);

// server/routes/admin.ts
init_db();
init_auth();
import { Router as Router4 } from "express";
import { z as z4 } from "zod";
init_crypto();
init_env();
var adminRouter = Router4();
adminRouter.use(requireAdmin);
var PROVIDER_KINDS = ["openai", "openai_compatible", "anthropic", "gemini"];
function providerRow(id) {
  const row = db.prepare("SELECT * FROM ai_providers WHERE id = ?").get(id);
  if (!row) fail(404, "AI provider not found", "provider_not_found");
  return row;
}
function safeProvider(row) {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    baseUrl: row.base_url,
    enabled: row.enabled === 1,
    scope: row.scope ?? "shared",
    audience: row.audience ?? "all",
    hasKey: Boolean(row.api_key_enc),
    maskedKey: maskSecret(decryptSecret(row.api_key_enc)),
    lastTestAt: row.last_test_at,
    lastTestOk: row.last_test_ok === null ? null : row.last_test_ok === 1,
    lastTestError: row.last_test_error,
    createdAt: row.created_at
  };
}
function providerActivation(row) {
  const models = db.prepare("SELECT COUNT(*) AS n, SUM(enabled) AS enabled_count FROM ai_models WHERE provider_id = ?").get(row.id);
  const modelCount = models.n ?? 0;
  const enabledModels = models.enabled_count ?? 0;
  const keyUsable = decryptSecret(row.api_key_enc) !== null;
  const reasons = [];
  if (row.enabled !== 1) reasons.push("provider_disabled");
  if (!row.api_key_enc) reasons.push("missing_key");
  else if (!keyUsable) reasons.push("key_undecryptable");
  if (modelCount === 0) reasons.push("no_models");
  else if (enabledModels === 0) reasons.push("no_enabled_models");
  return {
    providerEnabled: row.enabled === 1,
    modelCount,
    enabledModels,
    keyUsable,
    availableForChat: reasons.length === 0,
    reasons
  };
}
adminRouter.get(
  "/overview",
  asyncRoute(async (req, res) => {
    const count = (sql, ...params) => db.prepare(sql).get(...params).n;
    const providers = db.prepare("SELECT * FROM ai_providers ORDER BY created_at ASC").all();
    const models = catalogFor(req.user).map((model) => ({
      id: model.id,
      provider_id: model.providerId,
      provider_name: model.providerName,
      model_id: model.modelId,
      display_name: model.displayName,
      enabled: model.modelEnabled,
      context_window: model.contextWindow,
      max_output: model.maxOutput,
      is_default: model.isDefault,
      provider_enabled: model.providerEnabled,
      provider_scope: model.providerScope,
      provider_audience: model.providerAudience,
      has_key: model.providerHasKey,
      available: model.available,
      blocked_by: model.blockedBy
    }));
    const state = availability(req.user);
    res.json({
      stats: {
        users: count("SELECT COUNT(*) AS n FROM users"),
        projects: count("SELECT COUNT(*) AS n FROM projects"),
        conversations: count("SELECT COUNT(*) AS n FROM conversations"),
        messages: count("SELECT COUNT(*) AS n FROM messages"),
        uploads: count("SELECT COUNT(*) AS n FROM uploads"),
        enabledModels: state.counts.availableModels
      },
      availability: { reason: state.reason, detail: state.detail, counts: state.counts },
      providers: providers.map((row) => ({ ...safeProvider(row), activation: providerActivation(row) })),
      models,
      diagnostics: {
        providersWithoutModels: providers.filter((row) => db.prepare("SELECT COUNT(*) AS n FROM ai_models WHERE provider_id = ?").get(row.id).n === 0).map((row) => row.name),
        modelsBlockedByProvider: models.filter((model) => model.blocked_by === "provider_disabled").length,
        modelsBlockedByKey: models.filter((model) => model.blocked_by === "missing_key").length,
        localAccessGrants: count("SELECT COUNT(*) AS n FROM local_ai_access WHERE status = 'granted'")
      },
      settings: {
        platformName: getSetting("platform_name", "NOVA AI STUDIO 2.0"),
        logoUrl: getSetting("platform_logo_url", ""),
        defaultTheme: getSetting("default_theme", "dark"),
        registrationEnabled: getSetting("registration_enabled", "true") === "true",
        systemPrompt: getSetting("system_prompt", ""),
        temperature: Number(getSetting("temperature", "0.7")),
        maxUploadMb: Number(getSetting("max_upload_mb", "25"))
      },
      integrations: {
        oauth: oauthAvailability(),
        githubConnect: Boolean(process.env.GITHUB_CONNECT_CLIENT_ID && process.env.GITHUB_CONNECT_CLIENT_SECRET)
      },
      limits: LIMITS,
      usage: db.prepare(
        `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS requests,
                  COALESCE(SUM(tokens_in), 0) AS tokens_in, COALESCE(SUM(tokens_out), 0) AS tokens_out,
                  COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS failures
           FROM usage_events WHERE created_at >= ? GROUP BY day ORDER BY day DESC LIMIT 14`
      ).all(new Date(Date.now() - 14 * 864e5).toISOString())
    });
  })
);
var providerSchema = z4.object({
  kind: z4.enum(["openai", "openai_compatible", "anthropic", "gemini"]),
  name: z4.string().min(1).max(80),
  baseUrl: z4.string().max(500).optional().nullable(),
  apiKey: z4.string().max(500).optional().nullable(),
  enabled: z4.boolean().optional(),
  scope: z4.enum(["shared", "local", "cloud"]).optional(),
  audience: z4.enum(["all", "admins", "invited"]).optional()
});
adminRouter.post(
  "/providers",
  asyncRoute(async (req, res) => {
    const parsed = providerSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "Provider name and kind are required", "invalid_input");
    if (!PROVIDER_KINDS.includes(parsed.data.kind)) fail(400, "Unsupported provider kind", "invalid_kind");
    const id = newId("prv");
    const now = nowIso();
    db.prepare(
      `INSERT INTO ai_providers (id, kind, name, base_url, api_key_enc, enabled, scope, audience, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      parsed.data.kind,
      parsed.data.name.trim(),
      parsed.data.baseUrl?.trim() || null,
      parsed.data.apiKey ? encryptSecret(parsed.data.apiKey.trim()) : null,
      parsed.data.enabled === false ? 0 : 1,
      parsed.data.scope ?? "shared",
      parsed.data.audience ?? "all",
      now,
      now
    );
    res.status(201).json({ provider: safeProvider(providerRow(id)) });
  })
);
adminRouter.patch(
  "/providers/:id",
  asyncRoute(async (req, res) => {
    const existing = providerRow(String(req.params.id));
    const parsed = providerSchema.partial().safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "Invalid provider update", "invalid_input");
    const nextKey = parsed.data.apiKey === void 0 ? existing.api_key_enc : parsed.data.apiKey ? encryptSecret(parsed.data.apiKey.trim()) : null;
    db.prepare(
      "UPDATE ai_providers SET name = ?, base_url = ?, api_key_enc = ?, enabled = ?, kind = ?, scope = ?, audience = ?, updated_at = ? WHERE id = ?"
    ).run(
      parsed.data.name?.trim() || existing.name,
      parsed.data.baseUrl === void 0 ? existing.base_url : parsed.data.baseUrl?.trim() || null,
      nextKey,
      parsed.data.enabled === void 0 ? existing.enabled : parsed.data.enabled ? 1 : 0,
      parsed.data.kind ?? existing.kind,
      parsed.data.scope ?? existing.scope ?? "shared",
      parsed.data.audience ?? existing.audience ?? "all",
      nowIso(),
      existing.id
    );
    const saved = providerRow(existing.id);
    const state = availability(req.user);
    res.json({
      provider: { ...safeProvider(saved), activation: providerActivation(saved) },
      availability: { reason: state.reason, detail: state.detail, counts: state.counts }
    });
  })
);
adminRouter.delete(
  "/providers/:id",
  asyncRoute(async (req, res) => {
    const existing = providerRow(String(req.params.id));
    db.prepare("DELETE FROM ai_providers WHERE id = ?").run(existing.id);
    res.json({ ok: true });
  })
);
adminRouter.post(
  "/providers/:id/test",
  asyncRoute(async (req, res) => {
    const existing = providerRow(String(req.params.id));
    const apiKey = decryptSecret(existing.api_key_enc);
    if (!apiKey) fail(400, "This provider has no API key yet", "missing_key");
    try {
      const models = await listProviderModels({ kind: existing.kind, baseUrl: existing.base_url, apiKey, name: existing.name });
      const at = nowIso();
      db.prepare("UPDATE ai_providers SET last_test_at = ?, last_test_ok = 1, last_test_error = NULL WHERE id = ?").run(at, existing.id);
      const saved = providerRow(existing.id);
      res.json({
        ok: true,
        // Kept for existing clients/tests that read these top-level fields.
        modelCount: models.length,
        models: models.slice(0, 200),
        connection: { reachable: true, modelCount: models.length, models: models.slice(0, 200), testedAt: at },
        activation: providerActivation(saved),
        message: saved.enabled === 1 ? "Connection successful. The provider is enabled; its enabled models are available for chat." : "Connection successful, but this provider is still DISABLED. Its models stay unavailable for chat until you enable the provider."
      });
    } catch (err) {
      const message = err instanceof ProviderError ? err.message : err instanceof Error ? err.message : "Provider test failed";
      db.prepare("UPDATE ai_providers SET last_test_at = ?, last_test_ok = 0, last_test_error = ? WHERE id = ?").run(nowIso(), message.slice(0, 500), existing.id);
      logError("admin.provider_test", message, { provider: existing.name }, req.user.id);
      res.status(502).json({
        ok: false,
        error: message,
        connection: { reachable: false },
        activation: providerActivation(providerRow(existing.id))
      });
    }
  })
);
var modelSchema = z4.object({
  modelId: z4.string().min(1).max(200),
  displayName: z4.string().min(1).max(120),
  contextWindow: z4.number().int().min(1e3).max(2e6).optional(),
  maxOutput: z4.number().int().min(256).max(2e5).optional(),
  enabled: z4.boolean().optional()
});
adminRouter.post(
  "/providers/:id/models",
  asyncRoute(async (req, res) => {
    const provider = providerRow(String(req.params.id));
    const parsed = modelSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "Model id and display name are required", "invalid_input");
    const existing = db.prepare("SELECT id FROM ai_models WHERE provider_id = ? AND model_id = ?").get(provider.id, parsed.data.modelId.trim());
    if (existing) fail(409, "This model already exists for the provider", "model_exists");
    const id = newId("mdl");
    const isFirst = db.prepare("SELECT COUNT(*) AS n FROM ai_models").get().n === 0;
    db.prepare(
      `INSERT INTO ai_models (id, provider_id, model_id, display_name, enabled, context_window, max_output, is_default, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      provider.id,
      parsed.data.modelId.trim(),
      parsed.data.displayName.trim(),
      parsed.data.enabled === false ? 0 : 1,
      parsed.data.contextWindow ?? 128e3,
      parsed.data.maxOutput ?? 8192,
      isFirst ? 1 : 0,
      nowIso()
    );
    res.status(201).json({ model: db.prepare("SELECT * FROM ai_models WHERE id = ?").get(id) });
  })
);
adminRouter.patch(
  "/models/:id",
  asyncRoute(async (req, res) => {
    const row = db.prepare("SELECT * FROM ai_models WHERE id = ?").get(String(req.params.id));
    if (!row) fail(404, "Model not found", "model_not_found");
    const parsed = modelSchema.partial().safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "Invalid model update", "invalid_input");
    db.prepare("UPDATE ai_models SET display_name = ?, enabled = ?, context_window = ?, max_output = ? WHERE id = ?").run(
      parsed.data.displayName?.trim() || row.display_name,
      parsed.data.enabled === void 0 ? row.enabled : parsed.data.enabled ? 1 : 0,
      parsed.data.contextWindow ?? row.context_window,
      parsed.data.maxOutput ?? row.max_output,
      row.id
    );
    res.json({ model: db.prepare("SELECT * FROM ai_models WHERE id = ?").get(row.id) });
  })
);
adminRouter.delete(
  "/models/:id",
  asyncRoute(async (req, res) => {
    db.prepare("DELETE FROM ai_models WHERE id = ?").run(String(req.params.id));
    res.json({ ok: true });
  })
);
adminRouter.post(
  "/models/:id/default",
  asyncRoute(async (req, res) => {
    const row = db.prepare("SELECT id FROM ai_models WHERE id = ?").get(String(req.params.id));
    if (!row) fail(404, "Model not found", "model_not_found");
    const tx = db.transaction(() => {
      db.prepare("UPDATE ai_models SET is_default = 0").run();
      db.prepare("UPDATE ai_models SET is_default = 1 WHERE id = ?").run(String(req.params.id));
    });
    tx();
    res.json({ ok: true });
  })
);
var settingsSchema = z4.object({
  platformName: z4.string().min(1).max(80).optional(),
  logoUrl: z4.string().max(2e3).optional(),
  defaultTheme: z4.enum(["dark", "light"]).optional(),
  registrationEnabled: z4.boolean().optional(),
  systemPrompt: z4.string().max(8e3).optional(),
  temperature: z4.number().min(0).max(2).optional(),
  maxUploadMb: z4.number().min(1).max(200).optional()
});
adminRouter.patch(
  "/settings",
  asyncRoute(async (req, res) => {
    const parsed = settingsSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, parsed.error.issues[0]?.message ?? "Invalid settings", "invalid_input");
    const data = parsed.data;
    const tx = db.transaction(() => {
      if (data.platformName !== void 0) setSetting("platform_name", data.platformName.trim());
      if (data.logoUrl !== void 0) setSetting("platform_logo_url", data.logoUrl.trim());
      if (data.defaultTheme !== void 0) setSetting("default_theme", data.defaultTheme);
      if (data.registrationEnabled !== void 0) setSetting("registration_enabled", data.registrationEnabled ? "true" : "false");
      if (data.systemPrompt !== void 0) setSetting("system_prompt", data.systemPrompt);
      if (data.temperature !== void 0) setSetting("temperature", String(data.temperature));
      if (data.maxUploadMb !== void 0) setSetting("max_upload_mb", String(data.maxUploadMb));
    });
    tx();
    res.json({ settings: publicSettings(), admin: { systemPrompt: getSetting("system_prompt"), temperature: Number(getSetting("temperature", "0.7")) } });
  })
);
adminRouter.get(
  "/users",
  asyncRoute(async (req, res) => {
    const limit = clamp(Number(req.query.limit ?? 25), 1, 100);
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
    const search = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const rows = db.prepare(
      `SELECT u.id, u.email, u.username, u.role, u.avatar_url, u.locale, u.theme, u.created_at,
                (SELECT COUNT(*) FROM projects p WHERE p.owner_id = u.id) AS projects,
                (SELECT COUNT(*) FROM conversations c WHERE c.owner_id = u.id) AS conversations
         FROM users u ${search ? "WHERE u.email LIKE ? OR u.username LIKE ?" : ""}
         ORDER BY u.created_at ASC LIMIT ? OFFSET ?`
    ).all(...search ? [`%${search}%`, `%${search}%`, limit, offset] : [limit, offset]);
    const total = db.prepare("SELECT COUNT(*) AS n FROM users").get().n;
    res.json({ users: rows, total, limit, offset });
  })
);
adminRouter.patch(
  "/users/:id",
  asyncRoute(async (req, res) => {
    const schema = z4.object({ role: z4.enum(["owner", "admin", "user"]) });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "A valid role is required", "invalid_input");
    const target = db.prepare("SELECT id, role FROM users WHERE id = ?").get(String(req.params.id));
    if (!target) fail(404, "User not found", "user_not_found");
    if (req.user.role !== "owner") fail(403, "Only the platform owner can change roles", "forbidden");
    if (target.role === "owner") fail(400, "The platform owner role cannot be changed", "protected_owner");
    if (parsed.data.role === "owner") fail(400, "Only the first registered account can hold the owner role", "protected_owner");
    db.prepare("UPDATE users SET role = ?, updated_at = ? WHERE id = ?").run(parsed.data.role, nowIso(), target.id);
    res.json({ ok: true });
  })
);
adminRouter.delete(
  "/users/:id",
  asyncRoute(async (req, res) => {
    if (req.user.role !== "owner") fail(403, "Only the platform owner can delete accounts", "forbidden");
    const target = db.prepare("SELECT id, role FROM users WHERE id = ?").get(String(req.params.id));
    if (!target) fail(404, "User not found", "user_not_found");
    if (target.role === "owner") fail(400, "The platform owner account cannot be deleted", "protected_owner");
    db.prepare("DELETE FROM users WHERE id = ?").run(target.id);
    res.json({ ok: true });
  })
);
adminRouter.get(
  "/logs",
  asyncRoute(async (req, res) => {
    const limit = clamp(Number(req.query.limit ?? 50), 1, 200);
    const rows = db.prepare("SELECT * FROM error_logs ORDER BY created_at DESC LIMIT ?").all(limit);
    res.json({ logs: rows });
  })
);
adminRouter.get(
  "/status",
  asyncRoute(async (req, res) => {
    let dbOk = true;
    try {
      db.prepare("SELECT 1").get();
    } catch {
      dbOk = false;
    }
    const state = availability(req.user);
    res.json({
      db: dbOk ? "ok" : "error",
      uptimeSeconds: Math.round(process.uptime()),
      memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      enabledModels: state.counts.availableModels,
      availability: { reason: state.reason, detail: state.detail, counts: state.counts },
      admin: isAdmin(req.user),
      node: process.version
    });
  })
);

// server/routes/github.ts
init_db();
init_auth();
import crypto6 from "node:crypto";
import { Router as Router5 } from "express";
import { z as z5 } from "zod";
init_crypto();
init_env();
var githubRouter = Router5();
var CONNECT_COOKIE = "nova_gh_state";
var API = "https://api.github.com";
function connectCredentials() {
  const clientId = process.env.GITHUB_CONNECT_CLIENT_ID || "";
  const clientSecret = process.env.GITHUB_CONNECT_CLIENT_SECRET || "";
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}
function baseUrl2(req) {
  const proto = String(req.headers["x-forwarded-proto"]?.split(",")[0] ?? req.protocol ?? "https").trim();
  const host = String(req.headers["x-forwarded-host"]?.split(",")[0] ?? req.get("host") ?? "").trim();
  return `${proto}://${host}`;
}
function connectionFor(userId) {
  return db.prepare("SELECT * FROM github_connections WHERE user_id = ?").get(userId);
}
async function githubFetch(token, path7, init) {
  const response = await fetch(`${API}${path7}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "nova-ai-studio",
      ...init?.headers ?? {}
    }
  });
  if (response.status === 401) throw Object.assign(new Error("GitHub rejected the stored token. Reconnect your GitHub account."), { status: 401 });
  if (response.status === 403 || response.status === 429) {
    const remaining = response.headers.get("x-ratelimit-remaining");
    throw Object.assign(
      new Error(remaining === "0" ? "GitHub API rate limit reached. Please retry later." : "GitHub denied access to this resource."),
      { status: 429 }
    );
  }
  if (response.status === 404) throw Object.assign(new Error("Repository or path not found, or your account cannot access it."), { status: 404 });
  if (!response.ok) throw Object.assign(new Error(`GitHub request failed (${response.status})`), { status: 502 });
  return response;
}
githubRouter.get(
  "/github/status",
  requireAuth,
  asyncRoute(async (req, res) => {
    const connection = connectionFor(req.user.id);
    res.json({
      configured: Boolean(connectCredentials()),
      connected: Boolean(connection),
      login: connection?.login ?? null,
      scope: connection?.scope ?? null,
      connectedAt: connection?.connected_at ?? null
    });
  })
);
githubRouter.get(
  "/github/connect",
  requireAuth,
  asyncRoute(async (req, res) => {
    const credentials = connectCredentials();
    if (!credentials) {
      fail(
        503,
        "GitHub repository import is not configured. An administrator must set GITHUB_CONNECT_CLIENT_ID and GITHUB_CONNECT_CLIENT_SECRET with callback URL /api/github/callback.",
        "github_not_configured"
      );
    }
    const state = randomToken(16);
    res.setHeader("Set-Cookie", `${CONNECT_COOKIE}=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${process.env.NODE_ENV === "production" ? "; Secure" : ""}`);
    const url = `https://github.com/login/oauth/authorize?${new URLSearchParams({
      client_id: credentials.clientId,
      redirect_uri: `${baseUrl2(req)}/api/github/callback`,
      scope: "repo read:user",
      state
    })}`;
    res.json({ authorizeUrl: url });
  })
);
githubRouter.get(
  "/github/callback",
  asyncRoute(async (req, res) => {
    const credentials = connectCredentials();
    if (!credentials) {
      res.redirect("/?github=not_configured");
      return;
    }
    const cookieHeader = req.headers.cookie ?? "";
    const cookieState = new RegExp(`${CONNECT_COOKIE}=([^;]+)`).exec(cookieHeader)?.[1];
    const state = String(req.query.state ?? "");
    if (!cookieState || cookieState !== state) {
      res.redirect("/?github=invalid_state");
      return;
    }
    const code = String(req.query.code ?? "");
    if (!code) {
      res.redirect("/?github=denied");
      return;
    }
    const { sessionUser: sessionUser2 } = await Promise.resolve().then(() => (init_auth(), auth_exports));
    const token = /nova_session=([^;]+)/.exec(cookieHeader)?.[1];
    const session = sessionUser2(token ? decodeURIComponent(token) : void 0);
    if (!session) {
      res.redirect("/?github=signin_required");
      return;
    }
    try {
      const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          code,
          client_id: credentials.clientId,
          client_secret: credentials.clientSecret,
          redirect_uri: `${baseUrl2(req)}/api/github/callback`
        })
      });
      const data = await tokenResponse.json();
      if (!data.access_token) throw new Error(data.error_description || "GitHub did not return an access token");
      const profileResponse = await githubFetch(data.access_token, "/user");
      const profile = await profileResponse.json();
      db.prepare(
        `INSERT INTO github_connections (user_id, login, access_token_enc, scope, connected_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET login = excluded.login, access_token_enc = excluded.access_token_enc,
           scope = excluded.scope, connected_at = excluded.connected_at`
      ).run(session.user.id, profile.login, encryptSecret(data.access_token), data.scope ?? null, nowIso());
      res.setHeader("Set-Cookie", `${CONNECT_COOKIE}=; Path=/; Max-Age=0`);
      res.redirect("/?github=connected");
    } catch (err) {
      logError("github.connect", err instanceof Error ? err.message : String(err), null, session.user.id);
      res.redirect(`/?github=error&message=${encodeURIComponent(err instanceof Error ? err.message : "unknown error")}`);
    }
  })
);
githubRouter.delete(
  "/github/connection",
  requireAuth,
  asyncRoute(async (req, res) => {
    db.prepare("DELETE FROM github_connections WHERE user_id = ?").run(req.user.id);
    res.json({ ok: true });
  })
);
githubRouter.get(
  "/github/repos",
  requireAuth,
  asyncRoute(async (req, res) => {
    const connection = connectionFor(req.user.id);
    if (!connection) fail(400, "Connect your GitHub account first", "github_not_connected");
    const token = decryptSecret(connection.access_token_enc);
    if (!token) fail(400, "The stored GitHub token cannot be decrypted. Reconnect your account.", "github_token_invalid");
    const page = clamp(Number(req.query.page ?? 1), 1, 50);
    const search = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const path7 = search ? `/search/repositories?q=${encodeURIComponent(`${search} user:${connection.login}`)}&per_page=30&page=${page}` : `/user/repos?per_page=30&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`;
    const response = await githubFetch(token, path7);
    const payload = await response.json();
    const items = Array.isArray(payload) ? payload : payload.items ?? [];
    res.json({
      page,
      repos: items.map((repo) => ({
        id: repo.id,
        name: repo.name,
        fullName: repo.full_name,
        owner: repo.owner?.login ?? "",
        private: Boolean(repo.private),
        defaultBranch: repo.default_branch,
        description: repo.description,
        updatedAt: repo.updated_at,
        language: repo.language,
        sizeKb: repo.size
      }))
    });
  })
);
githubRouter.get(
  "/github/repos/:owner/:repo/tree",
  requireAuth,
  asyncRoute(async (req, res) => {
    const connection = connectionFor(req.user.id);
    if (!connection) fail(400, "Connect your GitHub account first", "github_not_connected");
    const token = decryptSecret(connection.access_token_enc);
    if (!token) fail(400, "The stored GitHub token cannot be decrypted. Reconnect your account.", "github_token_invalid");
    const { owner, repo } = req.params;
    const ref = typeof req.query.ref === "string" && req.query.ref ? req.query.ref : void 0;
    let branch = ref;
    if (!branch) {
      const repoResponse = await githubFetch(token, `/repos/${owner}/${repo}`);
      branch = (await repoResponse.json()).default_branch;
    }
    const treeResponse = await githubFetch(token, `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
    const tree = await treeResponse.json();
    const files = tree.tree.filter((entry) => entry.type === "blob");
    res.json({
      ref: branch,
      truncated: tree.truncated,
      total: files.length,
      files: files.slice(0, LIMITS.maxGithubFiles).map((file) => ({ path: file.path, size: file.size ?? 0 }))
    });
  })
);
var importSchema = z5.object({
  owner: z5.string().min(1).max(120),
  repo: z5.string().min(1).max(200),
  ref: z5.string().max(200).optional(),
  paths: z5.array(z5.string().max(400)).max(5e3).optional(),
  name: z5.string().max(120).optional()
});
var BINARY_EXT = /* @__PURE__ */ new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "ico",
  "bmp",
  "tiff",
  "psd",
  "mp4",
  "mov",
  "avi",
  "mkv",
  "webm",
  "mp3",
  "wav",
  "ogg",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "zip",
  "gz",
  "tar",
  "rar",
  "7z",
  "pdf",
  "exe",
  "dll",
  "so",
  "dylib",
  "class",
  "jar",
  "bin",
  "dat",
  "sqlite",
  "db",
  "node",
  "wasm"
]);
var SKIP_SEGMENTS = /* @__PURE__ */ new Set([".git", "node_modules", ".next", "dist", "build", ".cache", "vendor", "coverage", "__pycache__", ".venv", "venv"]);
function shouldSkip(filePath) {
  const segments = filePath.split("/");
  if (segments.some((segment) => SKIP_SEGMENTS.has(segment))) return true;
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  return BINARY_EXT.has(ext);
}
githubRouter.post(
  "/github/import",
  requireAuth,
  asyncRoute(async (req, res) => {
    const connection = connectionFor(req.user.id);
    if (!connection) fail(400, "Connect your GitHub account first", "github_not_connected");
    const token = decryptSecret(connection.access_token_enc);
    if (!token) fail(400, "The stored GitHub token cannot be decrypted. Reconnect your account.", "github_token_invalid");
    const parsed = importSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "A repository owner and name are required", "invalid_input");
    const { owner, repo } = parsed.data;
    const projectId = newId("prj");
    const jobId = newId("imp");
    const now = nowIso();
    const projectName = parsed.data.name?.trim() || `${owner}/${repo}`.slice(0, 120);
    db.prepare(
      `INSERT INTO projects (id, owner_id, name, description, template, preview_path, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'github', 'index.html', ?, ?)`
    ).run(projectId, req.user.id, projectName, `Imported from GitHub ${owner}/${repo}`, now, now);
    db.prepare(
      `INSERT INTO import_jobs (id, owner_id, kind, status, progress, total, message, project_id, created_at, updated_at)
       VALUES (?, ?, 'github', 'queued', 0, 0, 'Queued', ?, ?, ?)`
    ).run(jobId, req.user.id, projectId, now, now);
    res.status(202).json({ jobId, projectId });
    void runImport({
      jobId,
      projectId,
      owner,
      repo,
      ref: parsed.data.ref,
      paths: parsed.data.paths,
      token,
      userId: req.user.id
    });
  })
);
githubRouter.get(
  "/github/import/:jobId",
  requireAuth,
  asyncRoute(async (req, res) => {
    const job = db.prepare("SELECT * FROM import_jobs WHERE id = ? AND owner_id = ?").get(req.params.jobId, req.user.id);
    if (!job) fail(404, "Import job not found", "job_not_found");
    res.json({ job });
  })
);
function gitBlobSha(content) {
  const buffer = Buffer.from(content, "utf8");
  return crypto6.createHash("sha1").update(`blob ${buffer.length}\0`).update(buffer).digest("hex");
}
function publishableFiles(projectId, ownerId) {
  const project = db.prepare("SELECT id FROM projects WHERE id = ? AND owner_id = ?").get(projectId, ownerId);
  if (!project) fail(404, "Project not found", "project_not_found");
  return db.prepare("SELECT path, content, size, is_binary FROM project_files WHERE project_id = ? AND is_binary = 0 ORDER BY path ASC LIMIT 5000").all(projectId);
}
async function remoteBranchHead(token, owner, repo, branch) {
  const refResponse = await fetch(`${API}/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(branch)}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "nova-ai-studio"
    }
  });
  if (refResponse.status === 404) return null;
  if (refResponse.status === 401) fail(401, "GitHub rejected the stored token. Reconnect your GitHub account.", "github_token_invalid");
  if (refResponse.status === 403 || refResponse.status === 429) fail(429, "GitHub denied access or rate limit reached.", "github_rate_limited");
  if (!refResponse.ok) fail(502, `GitHub request failed (${refResponse.status})`, "github_error");
  const ref = await refResponse.json();
  const sha = ref.object?.sha;
  if (!sha) return null;
  const commitResponse = await githubFetch(token, `/repos/${owner}/${repo}/git/commits/${sha}`);
  const commit = await commitResponse.json();
  return { sha, treeSha: commit.tree?.sha ?? null };
}
async function buildPublishPlan(token, owner, repo, branch, files) {
  let targetBranch = branch;
  let repoInfo = null;
  try {
    const repoResponse = await githubFetch(token, `/repos/${owner}/${repo}`);
    repoInfo = await repoResponse.json();
  } catch (err) {
    const status = err.status;
    if (status !== 404) throw err;
  }
  if (!targetBranch) targetBranch = repoInfo?.default_branch || "main";
  const remotePaths = /* @__PURE__ */ new Map();
  const head = repoInfo ? await remoteBranchHead(token, owner, repo, targetBranch) : null;
  if (head?.treeSha) {
    const treeResponse = await githubFetch(token, `/repos/${owner}/${repo}/git/trees/${head.treeSha}?recursive=1`);
    const tree = await treeResponse.json();
    for (const entry of tree.tree) {
      if (entry.type === "blob" && entry.mode !== "120000") remotePaths.set(entry.path, { sha: entry.sha });
    }
  }
  const added = [];
  const modified = [];
  const unchanged = [];
  const localPaths = /* @__PURE__ */ new Set();
  for (const file of files) {
    localPaths.add(file.path);
    const localSha = gitBlobSha(file.content);
    const remote = remotePaths.get(file.path);
    if (!remote) added.push({ path: file.path, size: file.size });
    else if (remote.sha !== localSha) modified.push({ path: file.path, size: file.size });
    else unchanged.push(file.path);
  }
  const deleted = [...remotePaths.keys()].filter((p) => !localPaths.has(p)).map((p) => ({ path: p }));
  return { branch: targetBranch, repoExists: Boolean(repoInfo), head, added, modified, deleted, unchanged, canPush: repoInfo?.permissions?.push !== false };
}
githubRouter.get(
  "/github/repos/:owner/:repo/branches",
  requireAuth,
  asyncRoute(async (req, res) => {
    const connection = connectionFor(req.user.id);
    if (!connection) fail(400, "Connect your GitHub account first", "github_not_connected");
    const token = decryptSecret(connection.access_token_enc);
    if (!token) fail(400, "The stored GitHub token cannot be decrypted. Reconnect your account.", "github_token_invalid");
    const response = await githubFetch(token, `/repos/${req.params.owner}/${req.params.repo}/branches?per_page=100`);
    const branches = await response.json();
    res.json({ branches: branches.map((b) => ({ name: b.name, protected: Boolean(b.protected) })) });
  })
);
githubRouter.post(
  "/github/publish/preview",
  requireAuth,
  asyncRoute(async (req, res) => {
    const connection = connectionFor(req.user.id);
    if (!connection) fail(400, "Connect your GitHub account first", "github_not_connected");
    const token = decryptSecret(connection.access_token_enc);
    if (!token) fail(400, "The stored GitHub token cannot be decrypted. Reconnect your account.", "github_token_invalid");
    const schema = z5.object({
      projectId: z5.string().min(1).max(64),
      owner: z5.string().min(1).max(120),
      repo: z5.string().min(1).max(200),
      branch: z5.string().min(1).max(200).optional()
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "Project, repository owner and name are required", "invalid_input");
    const files = publishableFiles(parsed.data.projectId, req.user.id);
    if (files.length === 0) fail(400, "The project has no text files to publish", "empty_project");
    const plan = await buildPublishPlan(token, parsed.data.owner, parsed.data.repo, parsed.data.branch ?? null, files);
    res.json({ ...plan, total: files.length });
  })
);
githubRouter.post(
  "/github/publish",
  requireAuth,
  asyncRoute(async (req, res) => {
    const connection = connectionFor(req.user.id);
    if (!connection) fail(400, "Connect your GitHub account first", "github_not_connected");
    const token = decryptSecret(connection.access_token_enc);
    if (!token) fail(400, "The stored GitHub token cannot be decrypted. Reconnect your account.", "github_token_invalid");
    const schema = z5.object({
      projectId: z5.string().min(1).max(64),
      owner: z5.string().min(1).max(120),
      repo: z5.string().min(1).max(200),
      branch: z5.string().min(1).max(200).optional(),
      message: z5.string().min(1).max(300).optional(),
      confirm: z5.literal(true),
      createRepo: z5.boolean().optional(),
      private: z5.boolean().optional()
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "Confirm publishing with a project, repository and confirm=true", "invalid_input");
    const { owner, repo, projectId } = parsed.data;
    const files = publishableFiles(projectId, req.user.id);
    if (files.length === 0) fail(400, "The project has no text files to publish", "empty_project");
    if (parsed.data.createRepo) {
      const existing = await fetch(`${API}/repos/${owner}/${repo}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "nova-ai-studio" }
      });
      if (existing.status === 404) {
        const createResponse = await fetch(`${API}/user/repos`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "nova-ai-studio"
          },
          body: JSON.stringify({ name: repo, private: Boolean(parsed.data.private), auto_init: true })
        });
        if (!createResponse.ok) {
          const payload = await createResponse.json().catch(() => ({}));
          fail(createResponse.status === 422 ? 409 : 502, payload.message || `GitHub repository creation failed (${createResponse.status})`, "github_create_failed");
        }
      } else if (!existing.ok) {
        fail(502, `GitHub repository lookup failed (${existing.status})`, "github_error");
      }
    }
    const plan = await buildPublishPlan(token, owner, repo, parsed.data.branch ?? null, files);
    const branch = plan.branch;
    const changes = [...plan.added.map((f) => ({ ...f, kind: "added" })), ...plan.modified.map((f) => ({ ...f, kind: "modified" })), ...plan.deleted.map((f) => ({ path: f.path, size: 0, kind: "deleted" }))];
    if (changes.length === 0) {
      res.json({ ok: true, noChanges: true, branch, commitSha: plan.head?.sha ?? null, htmlUrl: `https://github.com/${owner}/${repo}` });
      return;
    }
    let baseTree = void 0;
    let parentSha = void 0;
    if (plan.head?.treeSha) {
      baseTree = plan.head.treeSha;
      parentSha = plan.head.sha;
    } else if (plan.repoExists) {
      const repoResponse = await githubFetch(token, `/repos/${owner}/${repo}`);
      const info = await repoResponse.json();
      const defaultHead = await remoteBranchHead(token, owner, repo, info.default_branch);
      if (defaultHead?.treeSha) {
        baseTree = defaultHead.treeSha;
        parentSha = defaultHead.sha;
      }
    }
    const treeEntries = [];
    const filesToWrite = files.filter((file) => changes.some((c) => c.path === file.path && c.kind !== "deleted"));
    for (const file of filesToWrite) {
      const blobResponse = await githubFetch(token, `/repos/${owner}/${repo}/git/blobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: file.content, encoding: "utf-8" })
      });
      const blob = await blobResponse.json();
      treeEntries.push({ path: file.path.replace(/^\/+/, ""), mode: "100644", type: "blob", sha: blob.sha });
    }
    for (const del of plan.deleted) {
      treeEntries.push({ path: del.path, mode: "100644", type: "blob", sha: null });
    }
    const treeResponse = await githubFetch(token, `/repos/${owner}/${repo}/git/trees`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ base_tree: baseTree, tree: treeEntries })
    });
    const tree = await treeResponse.json();
    const message = parsed.data.message?.trim() || `Publish project from NOVA (${(/* @__PURE__ */ new Date()).toISOString()})`;
    const commitResponse = await githubFetch(token, `/repos/${owner}/${repo}/git/commits`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message, tree: tree.sha, parents: parentSha ? [parentSha] : [] })
    });
    const commit = await commitResponse.json();
    if (plan.head) {
      await githubFetch(token, `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sha: commit.sha, force: false })
      });
    } else {
      await githubFetch(token, `/repos/${owner}/${repo}/git/refs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit.sha })
      });
    }
    res.json({
      ok: true,
      branch,
      commitSha: commit.sha,
      htmlUrl: `https://github.com/${owner}/${repo}/tree/${encodeURIComponent(branch)}`,
      added: plan.added.length,
      modified: plan.modified.length,
      deleted: plan.deleted.length
    });
  })
);
async function runImport(args) {
  const update = (fields) => {
    db.prepare(
      `UPDATE import_jobs SET status = COALESCE(?, status), progress = COALESCE(?, progress), total = COALESCE(?, total),
       message = COALESCE(?, message), updated_at = ? WHERE id = ?`
    ).run(fields.status ?? null, fields.progress ?? null, fields.total ?? null, fields.message ?? null, nowIso(), args.jobId);
  };
  try {
    update({ status: "running", message: "Reading repository tree" });
    let ref = args.ref;
    if (!ref) {
      const repoResponse = await githubFetch(args.token, `/repos/${args.owner}/${args.repo}`);
      ref = (await repoResponse.json()).default_branch;
    }
    const treeResponse = await githubFetch(args.token, `/repos/${args.owner}/${args.repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
    const tree = await treeResponse.json();
    const selectedPaths = args.paths && args.paths.length > 0 ? new Set(args.paths.map((p) => p.replace(/^\/+/, ""))) : null;
    let candidates = tree.tree.filter((entry) => entry.type === "blob" && !shouldSkip(entry.path));
    if (selectedPaths) candidates = candidates.filter((entry) => selectedPaths.has(entry.path));
    let totalBytes = 0;
    const accepted = [];
    for (const entry of candidates) {
      const size = entry.size ?? 0;
      if (size > LIMITS.maxGithubFileBytes) continue;
      if (totalBytes + size > LIMITS.maxGithubRepoBytes) break;
      if (accepted.length >= LIMITS.maxGithubFiles) break;
      totalBytes += size;
      accepted.push({ path: entry.path, sha: entry.sha, size });
    }
    update({ total: accepted.length, message: `Importing ${accepted.length} files` });
    let imported = 0;
    const concurrency = 5;
    let cursor = 0;
    const worker = async () => {
      while (cursor < accepted.length) {
        const index = cursor;
        cursor += 1;
        const entry = accepted[index];
        try {
          const blobResponse = await githubFetch(args.token, `/repos/${args.owner}/${args.repo}/git/blobs/${entry.sha}`, {
            headers: { Accept: "application/vnd.github.raw" }
          });
          const content = await blobResponse.text();
          upsertProjectFile(args.projectId, sanitizeRelPath(entry.path), content);
        } catch (err) {
          logError("github.import_file", err instanceof Error ? err.message : String(err), { path: entry.path }, args.userId);
        }
        imported += 1;
        if (imported % 5 === 0 || imported === accepted.length) update({ progress: imported });
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, accepted.length || 1) }, worker));
    const files = listProjectFiles(args.projectId);
    const preview = files.find((file) => file.path === "index.html")?.path ?? files.find((file) => file.path.endsWith(".html"))?.path ?? files.find((file) => file.path === "README.md")?.path ?? "index.html";
    db.prepare("UPDATE projects SET preview_path = ?, updated_at = ? WHERE id = ?").run(preview, nowIso(), args.projectId);
    update({
      status: "complete",
      progress: imported,
      total: accepted.length,
      message: `Imported ${imported} of ${accepted.length} files`
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Import failed";
    logError("github.import", message, { owner: args.owner, repo: args.repo }, args.userId);
    update({ status: "error", message });
  }
}

// server/routes/upgrades.ts
init_db();
init_auth();
import crypto7 from "node:crypto";
import fs4 from "node:fs";
import path4 from "node:path";
import Database2 from "better-sqlite3";
import { Router as Router6 } from "express";
import { z as z6 } from "zod";
init_crypto();
init_env();
var adminUpgradeRouter = Router6();
var platformUpgradeRouter = Router6();
var agentRouter = Router6();
adminUpgradeRouter.use(requireAdmin);
function modelRow(ref) {
  return db.prepare("SELECT * FROM ai_models WHERE id = ? OR model_id = ? LIMIT 1").get(ref, ref);
}
function requireModel(ref, field) {
  if (!ref) return null;
  const row = modelRow(ref);
  if (!row) fail(400, `Unknown model for ${field}`, "invalid_model");
  return row.id;
}
function providerModelConfig(row) {
  const apiKey = decryptSecret(row.api_key_enc);
  if (!apiKey && row.provider_kind !== "openai_compatible") {
    fail(400, "This provider has no usable API key", "missing_key");
  }
  return {
    kind: row.provider_kind,
    baseUrl: row.base_url,
    apiKey: apiKey || "local",
    name: row.provider_name,
    viaAgent: row.provider_scope === "local"
  };
}
adminUpgradeRouter.get(
  "/groups",
  asyncRoute(async (_req, res) => {
    const groups = db.prepare("SELECT * FROM model_groups ORDER BY name COLLATE NOCASE").all();
    const members = db.prepare(
      `SELECT gm.group_id, gm.expires_at, u.id, u.email, u.username, u.role
         FROM model_group_members gm JOIN users u ON u.id = gm.user_id`
    ).all();
    const models = db.prepare(
      `SELECT gm.group_id, gm.model_id, gm.effect, gm.expires_at, m.model_id AS model_code, m.display_name
         FROM model_group_models gm JOIN ai_models m ON m.id = gm.model_id`
    ).all();
    res.json({
      groups: groups.map((g) => ({
        id: g.id,
        name: g.name,
        description: g.description,
        enabled: g.enabled === 1,
        fixedModelId: g.fixed_model_id,
        createdAt: g.created_at,
        updatedAt: g.updated_at,
        members: members.filter((m) => m.group_id === g.id).map((m) => ({ userId: m.id, email: m.email, username: m.username, role: m.role, expiresAt: m.expires_at })),
        models: models.filter((m) => m.group_id === g.id).map((m) => ({ modelId: m.model_id, modelCode: m.model_code, displayName: m.display_name, effect: m.effect, expiresAt: m.expires_at }))
      })),
      precedence: ["individual deny", "individual allow", "account fixed/individual/approved mode", "group denies", "group allows", "inherit unrestricted when no group"],
      modes: ["inherit", "fixed", "approved", "individual"]
    });
  })
);
var groupSchema = z6.object({
  name: z6.string().min(1).max(80),
  description: z6.string().max(500).optional(),
  enabled: z6.boolean().optional(),
  fixedModelId: z6.string().nullable().optional()
});
adminUpgradeRouter.post(
  "/groups",
  asyncRoute(async (req, res) => {
    const parsed = groupSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "Group name is required", "invalid_input");
    const dup = db.prepare("SELECT id FROM model_groups WHERE name = ? COLLATE NOCASE").get(parsed.data.name.trim());
    if (dup) fail(409, "A group with this name already exists", "group_exists");
    const id = newId("grp");
    const now = nowIso();
    db.prepare(
      "INSERT INTO model_groups (id, name, description, enabled, fixed_model_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(id, parsed.data.name.trim(), parsed.data.description ?? "", parsed.data.enabled === false ? 0 : 1, requireModel(parsed.data.fixedModelId, "fixedModelId"), now, now);
    res.status(201).json({ group: db.prepare("SELECT * FROM model_groups WHERE id = ?").get(id) });
  })
);
adminUpgradeRouter.patch(
  "/groups/:id",
  asyncRoute(async (req, res) => {
    const existing = db.prepare("SELECT * FROM model_groups WHERE id = ?").get(String(req.params.id));
    if (!existing) fail(404, "Group not found", "group_not_found");
    const parsed = groupSchema.partial().safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "Invalid group update", "invalid_input");
    const fixed = parsed.data.fixedModelId === void 0 ? existing.fixed_model_id : requireModel(parsed.data.fixedModelId, "fixedModelId");
    db.prepare("UPDATE model_groups SET name = ?, description = ?, enabled = ?, fixed_model_id = ?, updated_at = ? WHERE id = ?").run(
      parsed.data.name?.trim() || existing.name,
      parsed.data.description ?? existing.description,
      parsed.data.enabled === void 0 ? existing.enabled : parsed.data.enabled ? 1 : 0,
      fixed,
      nowIso(),
      existing.id
    );
    res.json({ group: db.prepare("SELECT * FROM model_groups WHERE id = ?").get(existing.id) });
  })
);
adminUpgradeRouter.delete(
  "/groups/:id",
  asyncRoute(async (req, res) => {
    const result = db.prepare("DELETE FROM model_groups WHERE id = ?").run(String(req.params.id));
    if (result.changes === 0) fail(404, "Group not found", "group_not_found");
    res.json({ ok: true });
  })
);
adminUpgradeRouter.post(
  "/groups/:id/members",
  asyncRoute(async (req, res) => {
    const parsed = z6.object({ userId: z6.string().min(1), expiresAt: z6.string().datetime().nullable().optional() }).safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "userId is required", "invalid_input");
    const group = db.prepare("SELECT id FROM model_groups WHERE id = ?").get(String(req.params.id));
    if (!group) fail(404, "Group not found", "group_not_found");
    const user = db.prepare("SELECT id FROM users WHERE id = ?").get(parsed.data.userId);
    if (!user) fail(404, "User not found", "user_not_found");
    db.prepare("INSERT OR REPLACE INTO model_group_members (group_id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)").run(
      String(req.params.id),
      parsed.data.userId,
      parsed.data.expiresAt ?? null,
      nowIso()
    );
    res.status(201).json({ ok: true });
  })
);
adminUpgradeRouter.delete(
  "/groups/:id/members/:userId",
  asyncRoute(async (req, res) => {
    db.prepare("DELETE FROM model_group_members WHERE group_id = ? AND user_id = ?").run(String(req.params.id), String(req.params.userId));
    res.json({ ok: true });
  })
);
adminUpgradeRouter.post(
  "/groups/:id/models",
  asyncRoute(async (req, res) => {
    const parsed = z6.object({ modelId: z6.string().min(1), effect: z6.enum(["allow", "deny"]).optional(), expiresAt: z6.string().datetime().nullable().optional() }).safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "modelId is required", "invalid_input");
    const group = db.prepare("SELECT id FROM model_groups WHERE id = ?").get(String(req.params.id));
    if (!group) fail(404, "Group not found", "group_not_found");
    const modelId = requireModel(parsed.data.modelId, "modelId");
    db.prepare("INSERT OR REPLACE INTO model_group_models (group_id, model_id, effect, expires_at) VALUES (?, ?, ?, ?)").run(
      String(req.params.id),
      modelId,
      parsed.data.effect ?? "allow",
      parsed.data.expiresAt ?? null
    );
    res.status(201).json({ ok: true });
  })
);
adminUpgradeRouter.delete(
  "/groups/:id/models/:modelId",
  asyncRoute(async (req, res) => {
    const modelId = requireModel(String(req.params.modelId), "modelId") ?? String(req.params.modelId);
    db.prepare("DELETE FROM model_group_models WHERE group_id = ? AND model_id = ?").run(String(req.params.id), modelId);
    res.json({ ok: true });
  })
);
adminUpgradeRouter.get(
  "/access/users",
  asyncRoute(async (req, res) => {
    const q = String(req.query.q ?? "").trim().toLowerCase();
    const rows = db.prepare("SELECT id, email, username, role, created_at FROM users ORDER BY created_at DESC LIMIT 200").all();
    const filtered = q ? rows.filter((u) => u.email.toLowerCase().includes(q) || u.username.toLowerCase().includes(q)) : rows;
    const groups = db.prepare("SELECT gm.user_id, gm.group_id, g.name FROM model_group_members gm JOIN model_groups g ON g.id = gm.group_id").all();
    const users = filtered.map((u) => {
      const account = db.prepare("SELECT * FROM user_model_access WHERE user_id = ?").get(u.id);
      const perms = db.prepare(
        `SELECT p.model_id, p.effect, p.expires_at, p.note, m.model_id AS model_code, m.display_name
           FROM user_model_permissions p JOIN ai_models m ON m.id = p.model_id WHERE p.user_id = ?`
      ).all(u.id);
      const catalog = catalogFor({ id: u.id, role: u.role });
      return {
        id: u.id,
        email: u.email,
        username: u.username,
        role: u.role,
        account: {
          mode: account?.mode ?? "inherit",
          fixedModelId: account?.fixed_model_id ?? null,
          defaultModelId: account?.default_model_id ?? null,
          enabled: account ? account.enabled === 1 : true,
          expiresAt: account?.expires_at ?? null
        },
        groups: groups.filter((g) => g.user_id === u.id).map((g) => ({ id: g.group_id, name: g.name })),
        permissions: perms.map((p) => ({
          modelId: p.model_id,
          modelCode: p.model_code,
          displayName: p.display_name,
          effect: p.effect,
          expiresAt: p.expires_at,
          note: p.note
        })),
        visibleModels: catalog.filter((m) => m.available).map((m) => ({ id: m.id, modelId: m.modelId, displayName: m.displayName })),
        localAi: localGrantStatus({ id: u.id, role: u.role }) === "granted"
      };
    });
    const models = db.prepare("SELECT id, model_id, display_name, enabled FROM ai_models ORDER BY display_name").all();
    res.json({ users, models, accessContext: loadAccessContext(null) && void 0 });
  })
);
var accountAccessSchema = z6.object({
  mode: z6.enum(["inherit", "fixed", "approved", "individual"]).optional(),
  fixedModelId: z6.string().nullable().optional(),
  defaultModelId: z6.string().nullable().optional(),
  enabled: z6.boolean().optional(),
  expiresAt: z6.string().datetime().nullable().optional()
});
adminUpgradeRouter.put(
  "/access/users/:userId",
  asyncRoute(async (req, res) => {
    const user = db.prepare("SELECT id, role FROM users WHERE id = ?").get(String(req.params.userId));
    if (!user) fail(404, "User not found", "user_not_found");
    const parsed = accountAccessSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "Invalid access configuration", "invalid_input");
    const existing = db.prepare("SELECT * FROM user_model_access WHERE user_id = ?").get(user.id);
    const mode = parsed.data.mode ?? existing?.mode ?? "inherit";
    const fixed = parsed.data.fixedModelId === void 0 ? existing?.fixed_model_id ?? null : requireModel(parsed.data.fixedModelId, "fixedModelId");
    const def = parsed.data.defaultModelId === void 0 ? existing?.default_model_id ?? null : requireModel(parsed.data.defaultModelId, "defaultModelId");
    if (mode === "fixed" && !fixed) fail(400, "Fixed-model mode requires a fixed model", "fixed_model_required");
    db.prepare(
      `INSERT INTO user_model_access (user_id, mode, fixed_model_id, default_model_id, enabled, expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET mode = excluded.mode, fixed_model_id = excluded.fixed_model_id,
         default_model_id = excluded.default_model_id, enabled = excluded.enabled, expires_at = excluded.expires_at, updated_at = excluded.updated_at`
    ).run(
      user.id,
      mode,
      fixed,
      def,
      parsed.data.enabled === void 0 ? existing ? existing.enabled === 1 ? 1 : 0 : 1 : parsed.data.enabled ? 1 : 0,
      parsed.data.expiresAt === void 0 ? existing?.expires_at ?? null : parsed.data.expiresAt,
      nowIso()
    );
    res.json({ ok: true, account: db.prepare("SELECT * FROM user_model_access WHERE user_id = ?").get(user.id) });
  })
);
adminUpgradeRouter.put(
  "/access/users/:userId/models/:modelId",
  asyncRoute(async (req, res) => {
    const user = db.prepare("SELECT id FROM users WHERE id = ?").get(String(req.params.userId));
    if (!user) fail(404, "User not found", "user_not_found");
    const modelId = requireModel(String(req.params.modelId), "modelId");
    const parsed = z6.object({ effect: z6.enum(["allow", "deny"]), expiresAt: z6.string().datetime().nullable().optional(), note: z6.string().max(300).optional() }).safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "effect must be allow or deny", "invalid_input");
    db.prepare(
      `INSERT INTO user_model_permissions (user_id, model_id, effect, expires_at, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, model_id) DO UPDATE SET effect = excluded.effect, expires_at = excluded.expires_at, note = excluded.note`
    ).run(String(req.params.userId), modelId, parsed.data.effect, parsed.data.expiresAt ?? null, parsed.data.note ?? null, nowIso());
    res.json({ ok: true });
  })
);
adminUpgradeRouter.delete(
  "/access/users/:userId/models/:modelId",
  asyncRoute(async (req, res) => {
    const modelId = requireModel(String(req.params.modelId), "modelId") ?? String(req.params.modelId);
    db.prepare("DELETE FROM user_model_permissions WHERE user_id = ? AND model_id = ?").run(String(req.params.userId), modelId);
    res.json({ ok: true });
  })
);
adminUpgradeRouter.get(
  "/local-ai/access",
  asyncRoute(async (req, res) => {
    const q = String(req.query.q ?? "").trim().toLowerCase();
    const users = db.prepare("SELECT id, email, username, role FROM users ORDER BY created_at DESC LIMIT 500").all();
    const access = db.prepare("SELECT * FROM local_ai_access ORDER BY updated_at DESC").all();
    const byUser = new Map(access.map((a) => [a.user_id, a]));
    const items = users.filter((u) => !q || u.email.toLowerCase().includes(q) || u.username.toLowerCase().includes(q)).map((u) => {
      const a = byUser.get(u.id);
      return {
        userId: u.id,
        email: u.email,
        username: u.username,
        role: u.role,
        status: a ? a.expires_at && String(a.expires_at) <= nowIso() ? "expired" : a.status : "none",
        note: a?.note ?? null,
        expiresAt: a?.expires_at ?? null,
        updatedAt: a?.updated_at ?? null
      };
    });
    const localProviders = db.prepare("SELECT id, name, base_url, enabled, audience, last_test_ok, last_test_at, last_test_error FROM ai_providers WHERE scope = 'local'").all();
    res.json({ users: items, authorized: items.filter((i) => i.status === "granted"), invitations: items.filter((i) => i.status === "invited"), localProviders, agent: agentStatus() });
  })
);
adminUpgradeRouter.put(
  "/local-ai/access/:userId",
  asyncRoute(async (req, res) => {
    const user = db.prepare("SELECT id FROM users WHERE id = ?").get(String(req.params.userId));
    if (!user) fail(404, "User not found", "user_not_found");
    const parsed = z6.object({ status: z6.enum(["granted", "invited", "revoked", "none"]), note: z6.string().max(300).optional(), expiresAt: z6.string().datetime().nullable().optional() }).safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "Invalid local AI access update", "invalid_input");
    if (parsed.data.status === "none" || parsed.data.status === "revoked") {
      db.prepare("DELETE FROM local_ai_access WHERE user_id = ?").run(String(req.params.userId));
      res.json({ ok: true, status: "none" });
      return;
    }
    const now = nowIso();
    db.prepare(
      `INSERT INTO local_ai_access (user_id, status, granted_by, note, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET status = excluded.status, granted_by = excluded.granted_by, note = excluded.note,
         updated_at = excluded.updated_at, expires_at = excluded.expires_at`
    ).run(String(req.params.userId), parsed.data.status, req.user.id, parsed.data.note ?? null, now, now, parsed.data.expiresAt ?? null);
    res.json({ ok: true, status: parsed.data.status });
  })
);
adminUpgradeRouter.get(
  "/local-ai/agent/status",
  asyncRoute(async (_req, res) => {
    res.json({ agent: agentStatus() });
  })
);
adminUpgradeRouter.post(
  "/local-ai/agent/token",
  asyncRoute(async (_req, res) => {
    const token = createAgentToken();
    res.status(201).json({ token, agent: agentStatus() });
  })
);
adminUpgradeRouter.delete(
  "/local-ai/agent/token",
  asyncRoute(async (_req, res) => {
    revokeAgentToken();
    res.json({ ok: true, agent: agentStatus() });
  })
);
platformUpgradeRouter.get(
  "/local-ai/me",
  requireAuth,
  asyncRoute(async (req, res) => {
    const caller = req.user;
    const status = localGrantStatus(caller);
    const providers = db.prepare("SELECT id, name, enabled, last_test_ok FROM ai_providers WHERE scope = 'local' AND enabled = 1").all();
    res.json({
      status,
      providersConfigured: providers.length > 0,
      agentOnline: agentStatus().online,
      availability: status === "granted" ? agentStatus().online ? "available" : "agent_offline" : status
    });
  })
);
platformUpgradeRouter.post(
  "/local-ai/me/accept",
  requireAuth,
  asyncRoute(async (req, res) => {
    const row = db.prepare("SELECT status, expires_at FROM local_ai_access WHERE user_id = ? AND status = 'invited'").get(req.user.id);
    if (!row) fail(404, "No Local AI invitation found", "invitation_not_found");
    if (row.expires_at && row.expires_at <= nowIso()) fail(410, "This invitation has expired", "invitation_expired");
    db.prepare("UPDATE local_ai_access SET status = 'granted', updated_at = ? WHERE user_id = ?").run(nowIso(), req.user.id);
    res.json({ ok: true, status: "granted" });
  })
);
agentRouter.use((req, res, next) => {
  const header = String(req.headers.authorization || "");
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token || !verifyAgentToken(token)) {
    res.status(401).json({ error: "Invalid agent token", code: "agent_unauthorized" });
    return;
  }
  next();
});
agentRouter.post(
  "/poll",
  asyncRoute(async (_req, res) => {
    touchAgent();
    const job = nextJobForAgent();
    if (!job) {
      res.json({});
      return;
    }
    consumeAgentJob(job.id);
    res.json(job);
  })
);
agentRouter.post(
  "/result/:id",
  asyncRoute(async (req, res) => {
    touchAgent();
    const parsed = z6.object({ ok: z6.boolean(), result: z6.unknown().optional(), error: z6.string().max(1e3).optional() }).safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "Invalid agent result", "invalid_input");
    const handled = completeJob(String(req.params.id), parsed.data.ok, parsed.data.result, parsed.data.error);
    if (!handled) {
      res.status(404).json({ error: "Job not found or expired", code: "job_not_found" });
      return;
    }
    res.json({ ok: true });
  })
);
var PROTOCOL_CANDIDATES = ["openai_compatible", "openai", "anthropic", "gemini"];
adminUpgradeRouter.post(
  "/providers/:id/detect-protocol",
  asyncRoute(async (req, res) => {
    const existing = db.prepare("SELECT * FROM ai_providers WHERE id = ?").get(String(req.params.id));
    if (!existing) fail(404, "Provider not found", "provider_not_found");
    const apiKey = decryptSecret(existing.api_key_enc);
    if (!apiKey) fail(400, "Add an API key before detecting the protocol", "missing_key");
    const base = { baseUrl: existing.base_url, apiKey, name: existing.name, viaAgent: existing.scope === "local" };
    const attempts = [];
    let detected = null;
    for (const kind of PROTOCOL_CANDIDATES) {
      try {
        await listProviderModels({ ...base, kind });
        detected = kind;
        attempts.push({ kind, ok: true });
        break;
      } catch (err) {
        attempts.push({ kind, ok: false, error: (err instanceof Error ? err.message : "failed").slice(0, 200) });
      }
    }
    const at = nowIso();
    if (detected) {
      db.prepare(
        "UPDATE ai_providers SET detected_kind = ?, detected_at = ?, last_test_at = ?, last_test_ok = 1, last_test_error = NULL, kind = CASE WHEN protocol_auto = 1 THEN ? ELSE kind END WHERE id = ?"
      ).run(detected, at, at, detected, existing.id);
    } else {
      db.prepare("UPDATE ai_providers SET detected_at = ?, last_test_at = ?, last_test_ok = 0, last_test_error = ? WHERE id = ?").run(
        at,
        at,
        "Could not detect a compatible protocol. Check the Base URL and API key, or select the protocol manually.",
        existing.id
      );
    }
    const saved = db.prepare("SELECT * FROM ai_providers WHERE id = ?").get(existing.id);
    res.json({
      detected,
      applied: Boolean(detected && existing.protocol_auto === 1),
      protocolAuto: saved.protocol_auto === 1,
      kind: saved.kind,
      enabled: saved.enabled === 1,
      attempts,
      error: detected ? null : "No supported protocol responded at this endpoint"
    });
  })
);
adminUpgradeRouter.post(
  "/providers/:id/test-model",
  asyncRoute(async (req, res) => {
    const parsed = z6.object({ modelId: z6.string().min(1) }).safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "modelId is required", "invalid_input");
    const row = db.prepare(
      `SELECT m.*, p.kind AS provider_kind, p.base_url, p.api_key_enc, p.name AS provider_name, p.scope AS provider_scope,
                p.enabled AS provider_enabled
         FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id WHERE m.provider_id = ? AND (m.id = ? OR m.model_id = ?) LIMIT 1`
    ).get(String(req.params.id), parsed.data.modelId, parsed.data.modelId);
    if (!row) fail(404, "Model not found on this provider", "model_not_found");
    const started = Date.now();
    let text = "";
    try {
      const provider = providerModelConfig(row);
      for await (const chunk of streamCompletion(provider, {
        model: row.model_id,
        messages: [{ role: "user", content: "Reply with the single word OK." }],
        maxOutput: 16,
        temperature: 0
      })) {
        text += chunk;
        if (text.length > 200) break;
      }
      res.json({
        connectivity: { ok: true, latencyMs: Date.now() - started, sample: text.slice(0, 120) },
        activation: { providerEnabled: row.provider_enabled === 1, modelEnabled: row.enabled === 1, availableForChat: row.provider_enabled === 1 && row.enabled === 1 },
        note: "Testing never changes provider or model activation."
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Model request failed";
      res.status(502).json({
        connectivity: { ok: false, latencyMs: Date.now() - started, error: message.slice(0, 400) },
        activation: { providerEnabled: row.provider_enabled === 1, modelEnabled: row.enabled === 1, availableForChat: row.provider_enabled === 1 && row.enabled === 1 },
        note: "Testing never changes provider or model activation."
      });
    }
  })
);
var BACKUP_DIR = path4.join(DATA_DIR, "backups");
fs4.mkdirSync(BACKUP_DIR, { recursive: true });
var ENV_KEYS = [
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "MICROSOFT_CLIENT_ID",
  "MICROSOFT_CLIENT_SECRET",
  "APPLE_CLIENT_ID",
  "APPLE_CLIENT_SECRET",
  "OWNER_EMAIL",
  "APP_SECRET",
  "DATA_DIR",
  "DB_FILE",
  "PORT",
  "NODE_ENV",
  "MAX_UPLOAD_BYTES"
];
function listBackups() {
  return fs4.readdirSync(BACKUP_DIR).filter((f) => f.endsWith(".db")).map((name) => {
    const stat = fs4.statSync(path4.join(BACKUP_DIR, name));
    return { name, sizeBytes: stat.size, createdAt: stat.mtime.toISOString() };
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
function validateBackupFile(file) {
  let handle = null;
  try {
    handle = new Database2(file, { readonly: true, fileMustExist: true });
    const integrityRows = handle.pragma("integrity_check");
    const integrity = String(integrityRows[0]?.integrity_check ?? "unknown");
    const tables = handle.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").get().n;
    return { ok: integrity === "ok" && tables > 0, integrity, tables };
  } catch (err) {
    return { ok: false, integrity: "error", tables: 0, error: err instanceof Error ? err.message : "Invalid backup" };
  } finally {
    handle?.close();
  }
}
function safeBackupName(name) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.db$/.test(name) || name.includes("..")) fail(400, "Invalid backup name", "invalid_backup_name");
  return path4.join(BACKUP_DIR, name);
}
adminUpgradeRouter.get(
  "/infrastructure",
  asyncRoute(async (_req, res) => {
    const started = process.uptime();
    let dbStatus = { ok: false };
    try {
      const pageCount = db.pragma("page_count", { simple: true }) ?? 0;
      const pageSize = db.pragma("page_size", { simple: true }) ?? 0;
      const journalMode = db.pragma("journal_mode", { simple: true });
      const freePages = db.pragma("freelist_count", { simple: true }) ?? 0;
      const dbStat = fs4.existsSync(DB_FILE) ? fs4.statSync(DB_FILE) : null;
      const walStat = fs4.existsSync(`${DB_FILE}-wal`) ? fs4.statSync(`${DB_FILE}-wal`) : null;
      const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
      const tables = tableRows.map((t) => {
        const count = db.prepare(`SELECT COUNT(*) AS n FROM "${t.name.replace(/"/g, '""')}"`).get().n;
        return { name: t.name, rows: count };
      });
      dbStatus = {
        ok: db.prepare("SELECT 1 AS ok").get().ok === 1,
        engine: "SQLite (better-sqlite3)",
        file: DB_FILE,
        sizeBytes: dbStat?.size ?? 0,
        walSizeBytes: walStat?.size ?? 0,
        pageCount,
        pageSize,
        computedBytes: pageCount * pageSize,
        freePages,
        journalMode,
        schemaVersion: db.pragma("user_version", { simple: true }),
        integrity: String(db.pragma("quick_check")[0]?.quick_check ?? "unknown"),
        tables
      };
    } catch (err) {
      dbStatus = { ok: false, engine: "SQLite", error: err instanceof Error ? err.message : "Database check failed" };
    }
    let uploadBytes = 0;
    let uploadFiles = 0;
    try {
      for (const dir of [UPLOAD_DIR]) {
        if (!fs4.existsSync(dir)) continue;
        for (const entry of fs4.readdirSync(dir)) {
          const p = path4.join(dir, entry);
          const st = fs4.statSync(p);
          if (st.isFile()) {
            uploadFiles += 1;
            uploadBytes += st.size;
          }
        }
      }
    } catch {
    }
    const uploadDbBytes = db.prepare("SELECT COALESCE(SUM(size), 0) AS s, COUNT(*) AS n FROM uploads").get();
    const projectFiles = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM project_files").get();
    const errorCount24h = db.prepare("SELECT COUNT(*) AS n FROM error_logs WHERE created_at >= ?").get(new Date(Date.now() - 24 * 36e5).toISOString()).n;
    const providers = db.prepare("SELECT id, name, kind, scope, enabled, audience, last_test_at, last_test_ok, last_test_error, protocol_auto, detected_kind FROM ai_providers").all();
    const backupData = listBackups();
    const lastBackup = backupData[0]?.createdAt ?? null;
    const backupStale = !lastBackup || Date.now() - Date.parse(lastBackup) > 7 * 24 * 36e5;
    const unhealthyProviders = providers.filter((p) => p.last_test_ok === 0);
    const alerts = [];
    if (!dbStatus.ok) alerts.push({ severity: "critical", message: "Database check failed", action: "Inspect database logs and disk space" });
    if (backupStale) alerts.push({ severity: backupData.length ? "warning" : "info", message: backupData.length ? "No backup in the last 7 days" : "No backups yet", action: "Create a database backup in Database & Backups" });
    if (!agentStatus().online && providers.some((p) => p.scope === "local")) alerts.push({ severity: "warning", message: "Local AI agent is offline", action: "Start the local agent on the administrator computer" });
    if (unhealthyProviders.length) alerts.push({ severity: "warning", message: `${unhealthyProviders.length} provider(s) last connection test failed`, action: "Review provider settings and connectivity" });
    if (errorCount24h > 0) alerts.push({ severity: "info", message: `${errorCount24h} error log entry(ies) in the last 24 hours`, action: "Review logs" });
    res.json({
      generatedAt: nowIso(),
      health: {
        status: !dbStatus.ok ? "critical" : alerts.some((a) => a.severity === "warning") ? "degraded" : "healthy",
        database: dbStatus.ok,
        providerConfigured: providers.filter((p) => p.enabled === 1).length,
        providerEnabled: providers.filter((p) => p.enabled === 1).length,
        providerTestsFailing: unhealthyProviders.length,
        localAgent: agentStatus(),
        backups: { count: backupData.length, lastBackupAt: lastBackup, stale: backupStale },
        recentErrors24h: errorCount24h
      },
      alerts,
      app: {
        version: process.env.npm_package_version || "2.0.0",
        node: process.version,
        platform: process.platform,
        environment: NODE_ENV,
        uptimeSeconds: Math.floor(started),
        pid: process.pid,
        memory: {
          rssBytes: process.memoryUsage().rss,
          heapUsedBytes: process.memoryUsage().heapUsed,
          heapTotalBytes: process.memoryUsage().heapTotal
        },
        cpuCount: 1,
        buildTime: process.env.BUILD_TIME || null,
        commit: process.env.GIT_COMMIT || null
      },
      environment: {
        variables: ENV_KEYS.map((name) => ({
          name,
          configured: Boolean(process.env[name]),
          secret: /SECRET|TOKEN|KEY|PASSWORD|EMAIL/i.test(name),
          value: null
        })),
        note: "Only configuration status is exposed. Secret values are never returned."
      },
      database: dbStatus,
      storage: {
        sqlite: dbStatus,
        dataDir: DATA_DIR,
        uploads: { directory: UPLOAD_DIR, filesOnDisk: uploadFiles, bytesOnDisk: uploadBytes, records: uploadDbBytes.n, recordedBytes: uploadDbBytes.s },
        projectFiles,
        backups: { directory: BACKUP_DIR, count: backupData.length, latest: backupData[0] ?? null },
        persistenceWarning: "NOVA stores data in its SQLite file and DATA_DIR. If that directory is not persistent, data is lost when the container is recreated. Create regular backups."
      },
      network: {
        port: PORT,
        bindHost: "0.0.0.0",
        protocol: "HTTP + Server-Sent Events for chat streaming",
        websocket: { supported: false, note: "NOVA does not currently use WebSocket endpoints." },
        note: "Shows the NOVA application network configuration only; AppJet private platform infrastructure is not exposed."
      },
      logs: {
        recentErrors: db.prepare("SELECT id, level, scope, message, meta, user_id, created_at FROM error_logs ORDER BY created_at DESC LIMIT 20").all()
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
        lastTestError: p.last_test_error
      }))
    });
  })
);
adminUpgradeRouter.get(
  "/infrastructure/logs",
  asyncRoute(async (req, res) => {
    const q = String(req.query.q ?? "").trim();
    const scope = String(req.query.scope ?? "").trim();
    const limit = clamp(Number(req.query.limit ?? 100) || 100, 1, 500);
    const clauses = [];
    const args = [];
    if (q) {
      clauses.push("(message LIKE ? OR scope LIKE ? OR COALESCE(meta, '') LIKE ?)");
      args.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    if (scope) {
      clauses.push("scope = ?");
      args.push(scope);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const logs = db.prepare(`SELECT id, level, scope, message, meta, user_id, created_at FROM error_logs ${where} ORDER BY created_at DESC LIMIT ?`).all(...args, limit);
    const scopes = db.prepare("SELECT DISTINCT scope FROM error_logs ORDER BY scope").all();
    res.json({ logs, scopes });
  })
);
adminUpgradeRouter.get(
  "/backups",
  asyncRoute(async (_req, res) => {
    const backups = listBackups();
    res.json({
      backups,
      directory: BACKUP_DIR,
      persistent: false,
      warning: "Backups are stored inside DATA_DIR. Download or copy them elsewhere if the container storage is temporary."
    });
  })
);
adminUpgradeRouter.post(
  "/backups",
  asyncRoute(async (req, res) => {
    const label = typeof req.body?.label === "string" ? req.body.label.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 30) : "";
    const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
    const name = `nova-${stamp}${label ? `-${label}` : ""}-${crypto7.randomBytes(3).toString("hex")}.db`;
    const dest = path4.join(BACKUP_DIR, name);
    await db.backup(dest);
    const validation = validateBackupFile(dest);
    if (!validation.ok) fail(500, "Backup verification failed", "backup_invalid");
    const stat = fs4.statSync(dest);
    res.status(201).json({ backup: { name, sizeBytes: stat.size, createdAt: stat.mtime.toISOString() }, validation });
  })
);
adminUpgradeRouter.post(
  "/backups/:name/validate",
  asyncRoute(async (req, res) => {
    const file = safeBackupName(String(req.params.name));
    if (!fs4.existsSync(file)) fail(404, "Backup not found", "backup_not_found");
    res.json({ backup: req.params.name, validation: validateBackupFile(file) });
  })
);
adminUpgradeRouter.post(
  "/backups/:name/restore",
  asyncRoute(async (req, res) => {
    const name = String(req.params.name);
    const file = safeBackupName(name);
    if (!fs4.existsSync(file)) fail(404, "Backup not found", "backup_not_found");
    if (req.body?.confirm !== name) fail(400, "Restore confirmation must exactly match the backup filename", "confirmation_required");
    const validation = validateBackupFile(file);
    if (!validation.ok) fail(400, `Backup failed validation: ${validation.error || validation.integrity}`, "backup_invalid");
    const preRestoreName = `pre-restore-${(/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-")}-${crypto7.randomBytes(2).toString("hex")}.db`;
    await db.backup(path4.join(BACKUP_DIR, preRestoreName));
    let backupHandle = null;
    try {
      backupHandle = new Database2(file, { readonly: true, fileMustExist: true });
      const backupTables = backupHandle.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
      const currentTables = new Set(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((t) => t.name)
      );
      db.pragma("foreign_keys = OFF");
      db.prepare("ATTACH DATABASE ? AS bak").run(file);
      try {
        const restoreTx = db.transaction(() => {
          for (const { name: table } of backupTables) {
            const safe = table.replace(/"/g, '""');
            if (!currentTables.has(table)) {
              const createSql = backupHandle.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)?.sql;
              if (createSql) db.exec(createSql);
            }
            const targetCols = db.prepare(`PRAGMA table_info("${safe}")`).all().map((c) => c.name);
            const sourceCols = new Set(
              backupHandle.prepare(`PRAGMA table_info("${safe}")`).all().map((c) => c.name)
            );
            const cols = targetCols.filter((c) => sourceCols.has(c));
            if (!cols.length) continue;
            const colList = cols.map((c) => `"${c.replace(/"/g, '""')}"`).join(", ");
            db.prepare(`DELETE FROM "${safe}"`).run();
            db.prepare(`INSERT INTO "${safe}" (${colList}) SELECT ${colList} FROM bak."${safe}"`).run();
          }
        });
        restoreTx();
      } finally {
        db.exec("DETACH DATABASE bak");
      }
      db.pragma("foreign_keys = ON");
      db.pragma("journal_mode = WAL");
      db.pragma("busy_timeout = 5000");
      const fkViolations = db.pragma("foreign_key_check");
      if (fkViolations.length > 0) throw new Error(`Restored data failed foreign-key check (${fkViolations[0]?.table ?? "unknown table"})`);
      const ok = db.prepare("SELECT 1 AS ok").get().ok === 1;
      if (!ok) throw new Error("Restored database did not respond");
      backupHandle?.close();
      backupHandle = null;
      logError("admin.backup_restore", `Restored database from backup ${name}`, { backup: name, preRestore: preRestoreName }, req.user.id);
      res.json({ ok: true, restored: name, safetyBackup: preRestoreName, validation });
    } catch (err) {
      backupHandle?.close();
      fail(500, `Restore failed: ${err instanceof Error ? err.message : "unknown error"}`, "restore_failed");
    }
  })
);
function readRouting() {
  const raw = getSetting("fallback_config", "");
  if (!raw) {
    return {
      enabled: false,
      primaryModelId: null,
      fallbacks: [],
      triggers: { providerFailure: true, modelUnavailable: true, timeout: true, rateLimited: true }
    };
  }
  try {
    const p = JSON.parse(raw);
    return {
      enabled: Boolean(p.enabled),
      primaryModelId: p.primaryModelId ?? null,
      fallbacks: Array.isArray(p.fallbacks) ? p.fallbacks.map((f, i) => ({ modelRowId: String(f.modelRowId), priority: Number(f.priority ?? i) })) : [],
      triggers: {
        providerFailure: p.triggers?.providerFailure !== false,
        modelUnavailable: p.triggers?.modelUnavailable !== false,
        timeout: p.triggers?.timeout !== false,
        rateLimited: p.triggers?.rateLimited !== false
      }
    };
  } catch {
    return readRoutingFromEmpty();
  }
}
function readRoutingFromEmpty() {
  return { enabled: false, primaryModelId: null, fallbacks: [], triggers: { providerFailure: true, modelUnavailable: true, timeout: true, rateLimited: true } };
}
adminUpgradeRouter.get(
  "/routing",
  asyncRoute(async (_req, res) => {
    const config = readRouting();
    const models = db.prepare("SELECT m.id, m.model_id, m.display_name, m.enabled, p.name AS provider_name, p.enabled AS provider_enabled FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id ORDER BY p.name, m.display_name").all();
    const events = db.prepare("SELECT * FROM fallback_events ORDER BY created_at DESC LIMIT 50").all();
    res.json({ config, models, events });
  })
);
adminUpgradeRouter.put(
  "/routing",
  asyncRoute(async (req, res) => {
    const parsed = z6.object({
      enabled: z6.boolean(),
      primaryModelId: z6.string().nullable().optional(),
      fallbacks: z6.array(z6.object({ modelRowId: z6.string().min(1), priority: z6.number().int().min(0).max(100).optional() })).max(8).optional(),
      triggers: z6.object({ providerFailure: z6.boolean().optional(), modelUnavailable: z6.boolean().optional(), timeout: z6.boolean().optional(), rateLimited: z6.boolean().optional() }).optional()
    }).safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "Invalid routing configuration", "invalid_input");
    const primary = requireModel(parsed.data.primaryModelId ?? null, "primaryModelId");
    const fallbacks = (parsed.data.fallbacks ?? []).map((f, i) => ({ modelRowId: requireModel(f.modelRowId, "fallbacks"), priority: f.priority ?? i })).sort((a, b) => a.priority - b.priority);
    const seen = /* @__PURE__ */ new Set();
    for (const f of fallbacks) {
      if (f.modelRowId === primary) fail(400, "A fallback cannot be the primary model", "invalid_fallback");
      if (seen.has(f.modelRowId)) fail(400, "Duplicate fallback model", "invalid_fallback");
      seen.add(f.modelRowId);
    }
    const config = {
      enabled: parsed.data.enabled,
      primaryModelId: primary,
      fallbacks,
      triggers: {
        providerFailure: parsed.data.triggers?.providerFailure !== false,
        modelUnavailable: parsed.data.triggers?.modelUnavailable !== false,
        timeout: parsed.data.triggers?.timeout !== false,
        rateLimited: parsed.data.triggers?.rateLimited !== false
      }
    };
    setSetting("fallback_config", JSON.stringify(config));
    res.json({ config });
  })
);
adminUpgradeRouter.get(
  "/routing/events",
  asyncRoute(async (_req, res) => {
    const events = db.prepare(
      `SELECT e.*, pm.model_id AS primary_model_code, um.model_id AS used_model_code
         FROM fallback_events e
         LEFT JOIN ai_models pm ON pm.id = e.primary_model_id
         LEFT JOIN ai_models um ON um.id = e.used_model_id
         ORDER BY e.created_at DESC LIMIT 200`
    ).all();
    res.json({ events });
  })
);
adminUpgradeRouter.get(
  "/eval",
  asyncRoute(async (_req, res) => {
    const runs = db.prepare("SELECT * FROM eval_runs ORDER BY created_at DESC LIMIT 20").all().map((r) => ({
      ...r,
      results: JSON.parse(String(r.results || "[]"))
    }));
    const models = db.prepare(
      `SELECT m.id, m.model_id, m.display_name, m.enabled, m.context_window, m.max_output,
                p.id AS provider_id, p.name AS provider_name, p.kind AS provider_kind, p.enabled AS provider_enabled,
                p.scope AS provider_scope, p.audience AS provider_audience, p.last_test_ok
         FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id ORDER BY p.name, m.display_name`
    ).all();
    res.json({ runs, models });
  })
);
adminUpgradeRouter.post(
  "/eval",
  asyncRoute(async (req, res) => {
    const parsed = z6.object({
      prompt: z6.string().min(1).max(4e3),
      modelRefs: z6.array(z6.string().min(1)).min(1).max(6),
      maxTokens: z6.number().int().min(16).max(512).optional()
    }).safeParse(req.body ?? {});
    if (!parsed.success) fail(400, "Provide a prompt and 1-6 models", "invalid_input");
    const maxTokens = parsed.data.maxTokens ?? 256;
    const runId = newId("eval");
    const createdAt = nowIso();
    db.prepare("INSERT INTO eval_runs (id, created_by, prompt, max_tokens, status, results, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      runId,
      req.user.id,
      parsed.data.prompt,
      maxTokens,
      "running",
      "[]",
      createdAt
    );
    const results = [];
    for (const ref of parsed.data.modelRefs) {
      const row = db.prepare(
        `SELECT m.id, m.model_id, m.display_name, m.enabled, m.max_output, p.name AS provider_name, p.kind AS provider_kind,
                  p.base_url, p.api_key_enc, p.enabled AS provider_enabled, p.scope AS provider_scope
           FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id WHERE m.id = ? OR m.model_id = ? LIMIT 1`
      ).get(ref, ref);
      if (!row) {
        results.push({ modelRef: ref, modelRowId: null, displayName: ref, error: "Model not found", ok: false });
        continue;
      }
      const base = {
        modelRef: row.model_id,
        modelRowId: row.id,
        displayName: row.display_name,
        providerName: row.provider_name,
        providerEnabled: row.provider_enabled === 1,
        modelEnabled: row.enabled === 1
      };
      const started = Date.now();
      let output = "";
      let tokensOut = 0;
      try {
        const config = providerModelConfig(row);
        for await (const chunk of streamCompletion(config, {
          model: row.model_id,
          messages: [{ role: "user", content: parsed.data.prompt }],
          maxOutput: Math.min(maxTokens, row.max_output || maxTokens),
          temperature: 0.2
        })) {
          output += chunk;
          if (output.length > 12e3) break;
        }
        tokensOut = estimateTokens(output);
        results.push({ ...base, ok: true, output, latencyMs: Date.now() - started, tokensOut, completedAt: nowIso() });
      } catch (err) {
        results.push({
          ...base,
          ok: false,
          error: err instanceof Error ? err.message.slice(0, 500) : "Evaluation failed",
          output: "",
          latencyMs: Date.now() - started,
          completedAt: nowIso()
        });
      }
    }
    const completedAt = nowIso();
    db.prepare("UPDATE eval_runs SET status = ?, results = ?, completed_at = ? WHERE id = ?").run("complete", JSON.stringify(results), completedAt, runId);
    res.status(201).json({ run: { id: runId, prompt: parsed.data.prompt, maxTokens, createdAt, completedAt, results } });
  })
);
adminUpgradeRouter.get(
  "/usage",
  asyncRoute(async (req, res) => {
    const from = typeof req.query.from === "string" && !Number.isNaN(Date.parse(req.query.from)) ? new Date(req.query.from).toISOString() : new Date(Date.now() - 30 * 24 * 36e5).toISOString();
    const to = typeof req.query.to === "string" && !Number.isNaN(Date.parse(req.query.to)) ? new Date(req.query.to).toISOString() : new Date(Date.now() + 6e4).toISOString();
    const userId = typeof req.query.userId === "string" ? req.query.userId : "";
    const providerId = typeof req.query.providerId === "string" ? req.query.providerId : "";
    const modelId = typeof req.query.modelId === "string" ? req.query.modelId : "";
    const clauses = ["e.created_at >= ?", "e.created_at <= ?"];
    const args = [from, to];
    if (userId) {
      clauses.push("e.user_id = ?");
      args.push(userId);
    }
    if (providerId) {
      clauses.push("e.provider_id = ?");
      args.push(providerId);
    }
    if (modelId) {
      clauses.push("(e.model_id = ? OR e.model_ref = ?)");
      args.push(modelId, modelId);
    }
    const where = clauses.join(" AND ");
    const baseSql = `FROM usage_events e
      LEFT JOIN users u ON u.id = e.user_id
      LEFT JOIN ai_providers p ON p.id = e.provider_id
      LEFT JOIN ai_models m ON m.id = COALESCE(e.model_id, (SELECT mm.id FROM ai_models mm WHERE mm.model_id = e.model_ref LIMIT 1))`;
    const rows = db.prepare(
      `SELECT e.id, e.user_id, u.email, e.provider_id, p.name AS provider_name, e.model_ref, e.model_id, m.model_id AS model_code,
                m.display_name AS model_name, m.input_price_per_million, m.output_price_per_million,
                e.conversation_id, e.kind, e.engine, e.tokens_in, e.tokens_out, e.ok, e.error,
                e.token_source, e.cost_micros, e.cost_source, e.created_at
         ${baseSql} WHERE ${where} ORDER BY e.created_at DESC LIMIT 5000`
    ).all(...args);
    const summary = { requests: 0, success: 0, failed: 0, tokensIn: 0, tokensOut: 0, costMicros: 0, pricedRequests: 0, unpricedRequests: 0, estimatedTokenRequests: 0, providerTokenRequests: 0 };
    const users = /* @__PURE__ */ new Map();
    const providers = /* @__PURE__ */ new Map();
    const models = /* @__PURE__ */ new Map();
    const days = /* @__PURE__ */ new Map();
    const bump = (map, key, base, row) => {
      let item = map.get(key);
      if (!item) {
        item = { ...base, requests: 0, success: 0, failed: 0, tokensIn: 0, tokensOut: 0, tokensTotal: 0, costMicros: 0, pricedRequests: 0, unpricedRequests: 0 };
        map.set(key, item);
      }
      addToBucket(item, row);
    };
    const addToBucket = (b, row) => {
      b.requests += 1;
      if (row.ok === 1) b.success += 1;
      else b.failed += 1;
      b.tokensIn += row.tokens_in || 0;
      b.tokensOut += row.tokens_out || 0;
      b.tokensTotal = (b.tokensTotal || 0) + (row.tokens_in || 0) + (row.tokens_out || 0);
      if (row.cost_source === "pricing" && row.cost_micros > 0) {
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
      if (row.cost_source === "pricing") {
        summary.pricedRequests += 1;
        summary.costMicros += row.cost_micros || 0;
      } else summary.unpricedRequests += 1;
      if (row.token_source === "provider") summary.providerTokenRequests += 1;
      else summary.estimatedTokenRequests += 1;
      bump(users, row.user_id || "unknown", { userId: row.user_id || null, email: row.email || "Deleted / unknown user" }, row);
      bump(providers, row.provider_id || "unknown", { providerId: row.provider_id || null, providerName: row.provider_name || "Unknown provider" }, row);
      const mkey = row.model_id || row.model_ref || "unknown";
      bump(models, mkey, { modelId: mkey, modelCode: row.model_code || row.model_ref || mkey, displayName: row.model_name || row.model_ref || "Unknown model", pricingConfigured: row.input_price_per_million !== null || row.output_price_per_million !== null }, row);
      bump(days, String(row.created_at).slice(0, 10), { day: String(row.created_at).slice(0, 10) }, row);
    }
    const toArr = (map) => [...map.values()].sort((a, b) => b.requests - a.requests);
    const filtered = Boolean(userId || providerId || modelId);
    res.json({
      range: { from, to },
      filters: { userId, providerId, modelId },
      truncated: rows.length === 5e3,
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
        avgCostMicrosPerRequest: m.pricedRequests ? Math.round(m.costMicros / m.pricedRequests) : null
      })),
      creditsReadiness: {
        trackingEnabled: true,
        paymentsEnabled: false,
        deductionsEnabled: false,
        note: filtered ? "Filtered view" : "Usage is recorded per user, provider, model and request. No payments or credit deductions are active.",
        accounts: db.prepare("SELECT COUNT(*) AS n FROM credit_accounts").get().n
      }
    });
  })
);

// server/routes/uploads.ts
init_db();
init_auth();
import { Router as Router7 } from "express";
import multer from "multer";
import fs5 from "node:fs";
import path5 from "node:path";
init_crypto();
init_env();
var uploadsRouter = Router7();
uploadsRouter.use(requireAuth);
var storage = multer.diskStorage({
  destination: (_req, _file, callback) => {
    fs5.mkdir(UPLOAD_DIR, { recursive: true }, (err) => callback(err, UPLOAD_DIR));
  },
  filename: (_req, file, callback) => {
    const ext = path5.extname(file.originalname).toLowerCase().replace(/[^.a-z0-9]/g, "").slice(0, 10);
    callback(null, `${Date.now().toString(36)}-${randomToken(8)}${ext}`);
  }
});
var upload = multer({
  storage,
  limits: { fileSize: LIMITS.maxUploadBytes, files: 8 },
  fileFilter: (_req, file, callback) => {
    const blocked = /\.(exe|dll|bat|cmd|sh|msi|com|scr)$/i.test(file.originalname);
    if (blocked) {
      callback(new Error("Executable files are not allowed"));
      return;
    }
    callback(null, true);
  }
});
function classify(mime, filename) {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (/zip|x-tar|gzip|compressed/.test(mime)) return "archive";
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  if (["ts", "tsx", "js", "jsx", "json", "css", "scss", "html", "py", "rb", "go", "rs", "java", "php", "sql", "sh", "yml", "yaml", "toml"].includes(ext)) return "code";
  if (["pdf", "doc", "docx", "txt", "md", "csv", "rtf", "ppt", "pptx", "xls", "xlsx"].includes(ext) || mime.startsWith("text/")) return "document";
  return "other";
}
uploadsRouter.post(
  "/uploads",
  (req, res, next) => {
    upload.array("files", 8)(req, res, (err) => {
      if (err) {
        const message = err instanceof Error ? err.message : "Upload failed";
        const tooLarge = /File too large/i.test(message);
        fail(tooLarge ? 413 : 400, tooLarge ? `Files must be ${humanBytes(LIMITS.maxUploadBytes)} or smaller` : message, "upload_rejected");
      }
      next();
    });
  },
  asyncRoute(async (req, res) => {
    const files = req.files ?? [];
    if (files.length === 0) fail(400, "No files were uploaded", "no_files");
    const projectId = typeof req.body?.projectId === "string" && req.body.projectId ? req.body.projectId : null;
    const conversationId = typeof req.body?.conversationId === "string" && req.body.conversationId ? req.body.conversationId : null;
    if (projectId) {
      const project = db.prepare("SELECT id FROM projects WHERE id = ? AND owner_id = ?").get(projectId, req.user.id);
      if (!project) fail(404, "Project not found", "project_not_found");
    }
    if (conversationId) {
      const conversation = db.prepare("SELECT id FROM conversations WHERE id = ? AND owner_id = ?").get(conversationId, req.user.id);
      if (!conversation) fail(404, "Conversation not found", "conversation_not_found");
    }
    const stored = files.map((file) => {
      const id = newId("upl");
      const kind = classify(file.mimetype || "application/octet-stream", file.originalname);
      db.prepare(
        `INSERT INTO uploads (id, owner_id, project_id, conversation_id, filename, stored_name, mime, size, kind, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        req.user.id,
        projectId,
        conversationId,
        path5.basename(file.originalname).slice(0, 200),
        file.filename,
        file.mimetype || "application/octet-stream",
        file.size,
        kind,
        nowIso()
      );
      return {
        id,
        filename: path5.basename(file.originalname),
        mime: file.mimetype,
        size: file.size,
        kind,
        url: `/api/media/${id}`
      };
    });
    res.status(201).json({ uploads: stored, limitBytes: LIMITS.maxUploadBytes });
  })
);
uploadsRouter.get(
  "/uploads",
  asyncRoute(async (req, res) => {
    const limit = clamp(Number(req.query.limit ?? 30), 1, 100);
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
    const rows = db.prepare("SELECT id, filename, mime, size, kind, project_id, conversation_id, created_at FROM uploads WHERE owner_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?").all(req.user.id, limit, offset);
    const total = db.prepare("SELECT COUNT(*) AS n FROM uploads WHERE owner_id = ?").get(req.user.id).n;
    res.json({ uploads: rows, total, limitBytes: LIMITS.maxUploadBytes });
  })
);
uploadsRouter.delete(
  "/uploads/:id",
  asyncRoute(async (req, res) => {
    const row = db.prepare("SELECT * FROM uploads WHERE id = ? AND owner_id = ?").get(String(req.params.id), req.user.id);
    if (!row) fail(404, "File not found", "upload_not_found");
    db.prepare("DELETE FROM uploads WHERE id = ?").run(row.id);
    try {
      fs5.unlinkSync(path5.join(UPLOAD_DIR, row.stored_name));
    } catch {
    }
    res.json({ ok: true });
  })
);
uploadsRouter.post(
  "/uploads/:id/import-to-project",
  asyncRoute(async (req, res) => {
    const row = db.prepare("SELECT * FROM uploads WHERE id = ? AND owner_id = ?").get(String(req.params.id), req.user.id);
    if (!row) fail(404, "File not found", "upload_not_found");
    const projectId = typeof req.body?.projectId === "string" ? req.body.projectId : row.project_id;
    if (!projectId) fail(400, "A target project is required", "project_required");
    const project = db.prepare("SELECT id, owner_id FROM projects WHERE id = ?").get(projectId);
    if (!project || project.owner_id !== req.user.id && req.user.role === "user") fail(404, "Project not found", "project_not_found");
    if (row.kind !== "code" && row.kind !== "document") fail(400, "Only text-based files can be added to a project", "unsupported_file");
    const content = fs5.readFileSync(path5.join(UPLOAD_DIR, row.stored_name), "utf8");
    const targetPath = sanitizeRelPath(String(req.body?.path ?? row.filename));
    const result = upsertProjectFile(project.id, targetPath, content);
    db.prepare("UPDATE uploads SET project_id = ? WHERE id = ?").run(project.id, row.id);
    res.json({ file: result });
  })
);

// server/index.ts
fs6.mkdirSync(DATA_DIR, { recursive: true });
fs6.mkdirSync(UPLOAD_DIR, { recursive: true });
migrate();
seedSettings();
var app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" }
  })
);
app.use(compression());
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: false, limit: "256kb" }));
app.use(attachUser);
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, time: (/* @__PURE__ */ new Date()).toISOString() });
});
app.get("/api/bootstrap", (req, res) => {
  const settings = publicSettings();
  res.json({
    settings,
    platform: {
      name: settings.platformName,
      logoUrl: settings.logoUrl,
      defaultTheme: settings.defaultTheme,
      registrationEnabled: settings.registrationEnabled,
      maxUploadMb: settings.maxUploadMb
    },
    oauth: oauthAvailability(),
    user: req.user ?? null
  });
});
app.use("/api/preview", previewRouter);
app.use("/api/auth", authRouter);
app.use("/api", oauthRouter);
app.use("/api", chatRouter);
app.use("/api", projectsRouter);
app.use("/api/local-agent", agentRouter);
app.use("/api/admin", adminRouter);
app.use("/api/admin", adminUpgradeRouter);
app.use("/api", platformUpgradeRouter);
app.use("/api", githubRouter);
app.use("/api", uploadsRouter);
app.use("/api", (_req, res) => {
  res.status(404).json({ error: "Endpoint not found", code: "not_found" });
});
if (fs6.existsSync(CLIENT_DIR)) {
  app.use(
    "/assets",
    express.static(path6.join(CLIENT_DIR, "assets"), { immutable: true, maxAge: "1y", fallthrough: true })
  );
  app.use(express.static(CLIENT_DIR, { index: false, maxAge: "1h" }));
  app.get("/{*splat}", (req, res, next) => {
    if (req.path.startsWith("/api/")) {
      next();
      return;
    }
    res.sendFile(path6.join(CLIENT_DIR, "index.html"));
  });
} else {
  app.get("/", (_req, res) => {
    res.status(200).type("text/plain").send("NOVA AI STUDIO API is running. Build the client with `npm run build` to serve the web interface.");
  });
}
app.use((err, req, res, _next) => {
  if (err instanceof ApiError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }
  const message = err instanceof Error ? err.message : "Unexpected server error";
  const status = typeof err?.status === "number" ? err.status : 500;
  if (status >= 500) logError("server.error", message, { path: req.path }, req.user?.id ?? null);
  res.status(status >= 400 && status < 600 ? status : 500).json({ error: status >= 500 ? "Unexpected server error" : message, code: "server_error" });
});
var server = app.listen(PORT, "0.0.0.0", () => {
  const enabledModels = availability(null).counts.availableModels;
  console.log(
    `[nova] listening on 0.0.0.0:${PORT} (${IS_PROD ? "production" : "development"}) \xB7 platform="${getSetting("platform_name", "NOVA AI STUDIO 2.0")}" \xB7 enabled models=${enabledModels}`
  );
});
function shutdown(signal) {
  console.log(`[nova] ${signal} received, closing server`);
  server.close(() => {
    try {
      db.close();
    } catch {
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 8e3).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
