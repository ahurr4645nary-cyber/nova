import { db } from './db.js';

/**
 * Model access control (administrator-controlled permissions).
 *
 * Precedence is deterministic and documented in the admin API response:
 *   admins            -> unrestricted
 *   explicit deny     -> denied (always wins)
 *   explicit allow    -> granted (individual exception to groups / fixed mode)
 *   user mode fixed   -> only the configured fixed model
 *   user mode individual -> only explicit allows
 *   user mode approved -> group allows union explicit allows
 *   inherit / no user row:
 *     - member of >=1 enabled group -> union of that group's allowed models
 *     - no group membership -> unrestricted (preserves pre-upgrade behaviour)
 * Expired rows (expires_at <= now) are ignored.
 */

export type AccessMode = 'inherit' | 'fixed' | 'approved' | 'individual';

export interface AccessCaller {
  id: string;
  role: string;
}

export interface AccessContext {
  admin: boolean;
  unrestricted: boolean;
  userId: string | null;
  mode: AccessMode;
  fixedModelId: string | null;
  defaultModelId: string | null;
  groupIds: string[];
  groupAllows: Set<string>;
  groupDenies: Set<string>;
  individualAllows: Set<string>;
  individualDenies: Set<string>;
}

export interface AccessDecision {
  allowed: boolean;
  reason: string;
}

function active(expiresAt: string | null | undefined, now: string): boolean {
  return !expiresAt || expiresAt > now;
}

export function isAdminCaller(caller: AccessCaller | null | undefined): boolean {
  return Boolean(caller && (caller.role === 'owner' || caller.role === 'admin'));
}

export function loadAccessContext(caller: AccessCaller | null, now = new Date().toISOString()): AccessContext {
  const empty: AccessContext = {
    admin: false,
    unrestricted: true,
    userId: caller?.id ?? null,
    mode: 'inherit',
    fixedModelId: null,
    defaultModelId: null,
    groupIds: [],
    groupAllows: new Set<string>(),
    groupDenies: new Set<string>(),
    individualAllows: new Set<string>(),
    individualDenies: new Set<string>(),
  };
  if (!caller) return empty;
  if (isAdminCaller(caller)) return { ...empty, admin: true, unrestricted: true };

  const account = db
    .prepare('SELECT * FROM user_model_access WHERE user_id = ?')
    .get(caller.id) as
    | {
        mode: AccessMode;
        fixed_model_id: string | null;
        default_model_id: string | null;
        enabled: number;
        expires_at: string | null;
      }
    | undefined;
  const accountActive = Boolean(account && account.enabled === 1 && active(account.expires_at, now));

  const groups = db
    .prepare(
      `SELECT gm.group_id, g.fixed_model_id
       FROM model_group_members gm JOIN model_groups g ON g.id = gm.group_id
       WHERE gm.user_id = ? AND g.enabled = 1`,
    )
    .all(caller.id) as Array<{ group_id: string; fixed_model_id: string | null }>;
  const activeGroupRows = db
    .prepare('SELECT group_id, expires_at FROM model_group_members WHERE user_id = ?')
    .all(caller.id) as Array<{ group_id: string; expires_at: string | null }>;
  const activeGroups = new Set(
    activeGroupRows.filter((row) => active(row.expires_at, now)).map((row) => row.group_id),
  );
  const memberGroups = groups.filter((row) => activeGroups.has(row.group_id));

  const groupAllows = new Set<string>();
  const groupDenies = new Set<string>();
  for (const group of memberGroups) {
    if (group.fixed_model_id) groupAllows.add(group.fixed_model_id);
    const perms = db
      .prepare('SELECT model_id, effect, expires_at FROM model_group_models WHERE group_id = ?')
      .all(group.group_id) as Array<{ model_id: string; effect: 'allow' | 'deny'; expires_at: string | null }>;
    for (const perm of perms) {
      if (!active(perm.expires_at, now)) continue;
      if (perm.effect === 'allow') groupAllows.add(perm.model_id);
      else groupDenies.add(perm.model_id);
    }
  }

  const individualAllows = new Set<string>();
  const individualDenies = new Set<string>();
  const personal = db
    .prepare('SELECT model_id, effect, expires_at FROM user_model_permissions WHERE user_id = ?')
    .all(caller.id) as Array<{ model_id: string; effect: 'allow' | 'deny'; expires_at: string | null }>;
  for (const perm of personal) {
    if (!active(perm.expires_at, now)) continue;
    if (perm.effect === 'allow') individualAllows.add(perm.model_id);
    else individualDenies.add(perm.model_id);
  }

  return {
    admin: false,
    unrestricted: false,
    userId: caller.id,
    mode: accountActive ? account!.mode : 'inherit',
    fixedModelId: accountActive ? account!.fixed_model_id : null,
    defaultModelId: accountActive ? account!.default_model_id : null,
    groupIds: [...activeGroups],
    groupAllows,
    groupDenies,
    individualAllows,
    individualDenies,
  };
}

export function decideModelAccess(ctx: AccessContext, modelRowId: string): AccessDecision {
  if (ctx.admin || ctx.unrestricted) return { allowed: true, reason: 'unrestricted' };
  if (ctx.individualDenies.has(modelRowId)) return { allowed: false, reason: 'individual_deny' };
  if (ctx.individualAllows.has(modelRowId)) return { allowed: true, reason: 'individual_allow' };
  if (ctx.mode === 'fixed') {
    return ctx.fixedModelId === modelRowId
      ? { allowed: true, reason: 'account_fixed' }
      : { allowed: false, reason: 'fixed_model_only' };
  }
  if (ctx.mode === 'individual') return { allowed: false, reason: 'individual_mode_not_granted' };
  if (ctx.mode === 'approved') {
    if (ctx.groupAllows.has(modelRowId) && !ctx.groupDenies.has(modelRowId)) {
      return { allowed: true, reason: 'group_approved' };
    }
    return { allowed: false, reason: 'not_approved' };
  }
  // inherit
  if (ctx.groupIds.length === 0) return { allowed: true, reason: 'unrestricted' };
  if (ctx.groupDenies.has(modelRowId)) return { allowed: false, reason: 'group_deny' };
  if (ctx.groupAllows.has(modelRowId)) return { allowed: true, reason: 'group_allow' };
  return { allowed: false, reason: 'not_in_group_models' };
}

export function preferredModelForUser(ctx: AccessContext): string | null {
  if (ctx.fixedModelId) return ctx.fixedModelId;
  return ctx.defaultModelId;
}

export function localGrantStatus(caller: AccessCaller | null): 'granted' | 'invited' | 'none' {
  if (!caller) return 'none';
  if (isAdminCaller(caller)) return 'granted';
  const row = db
    .prepare('SELECT status, expires_at FROM local_ai_access WHERE user_id = ?')
    .get(caller.id) as { status: string; expires_at: string | null } | undefined;
  if (!row) return 'none';
  if (row.expires_at && row.expires_at <= new Date().toISOString()) return 'none';
  if (row.status === 'granted') return 'granted';
  if (row.status === 'invited') return 'invited';
  return 'none';
}
