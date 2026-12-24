import { db } from './db.js';
import { decryptSecret } from './crypto.js';
import type { ProviderKind } from './ai.js';
import { decideModelAccess, loadAccessContext, preferredModelForUser, type AccessContext } from './access.js';

/**
 * SINGLE SOURCE OF TRUTH for AI provider/model activation.
 *
 * Before this module, activation was computed in five places with three different
 * rules: the chat list required `m.enabled = 1 AND p.enabled = 1`, the admin
 * overview selected every model with no filter and without exposing the parent
 * provider's state, and the boot/status counters repeated the chat predicate.
 * That is what let the dashboard report an "enabled model" while chat reported
 * "No AI models are enabled yet." Every consumer now derives availability from
 * `readCatalog()` / `availability()` so the two views cannot disagree.
 */

export type ProviderScope = 'shared' | 'local' | 'cloud';
export type ProviderAudience = 'all' | 'admins' | 'invited';

/** Why one individual model is not usable for chat. */
export type BlockReason = 'provider_disabled' | 'model_disabled' | 'missing_key' | 'access_denied';

/** Why the platform as a whole has no usable model. */
export type ListReason =
  | 'ok'
  | 'no_providers'
  | 'no_enabled_providers'
  | 'no_models'
  | 'no_enabled_models'
  | 'no_usable_key'
  | 'access_denied'
  | 'db_error';

export interface CatalogModel {
  id: string;
  providerId: string;
  providerName: string;
  providerKind: ProviderKind;
  providerScope: ProviderScope;
  providerAudience: ProviderAudience;
  providerBaseUrl: string | null;
  providerEnabled: boolean;
  providerHasKey: boolean;
  modelId: string;
  displayName: string;
  modelEnabled: boolean;
  contextWindow: number;
  maxOutput: number;
  isDefault: boolean;
  /** True only when every gate passes for this caller. */
  available: boolean;
  blockedBy: BlockReason | null;
  /** False when the provider is restricted and this caller has no grant. */
  accessGranted: boolean;
}

export interface AvailabilityCounts {
  providers: number;
  enabledProviders: number;
  models: number;
  enabledModels: number;
  usableKeys: number;
  availableModels: number;
  accessDenied: number;
}

export interface Availability {
  reason: ListReason;
  detail: string;
  counts: AvailabilityCounts;
  /** Only models the caller may actually chat with. */
  models: CatalogModel[];
}

interface Caller {
  id: string;
  role: string;
}

interface RawRow {
  id: string;
  provider_id: string;
  model_id: string;
  display_name: string;
  model_enabled: number;
  context_window: number;
  max_output: number;
  is_default: number;
  provider_name: string;
  provider_kind: ProviderKind;
  provider_enabled: number;
  provider_scope: ProviderScope;
  provider_audience: ProviderAudience;
  base_url: string | null;
  api_key_enc: string | null;
}

export function isAdminRole(role: string | undefined | null): boolean {
  return role === 'owner' || role === 'admin';
}

function hasLocalGrant(userId: string): boolean {
  const row = db
    .prepare("SELECT expires_at FROM local_ai_access WHERE user_id = ? AND status = 'granted'")
    .get(userId) as { expires_at: string | null } | undefined;
  if (!row) return false;
  return !row.expires_at || row.expires_at > new Date().toISOString();
}

/**
 * Reads every model with its parent provider state, in one query.
 * Includes unusable rows on purpose: the admin view needs to explain them.
 */
export function readCatalog(): RawRow[] {
  return db
    .prepare(
      `SELECT m.id, m.provider_id, m.model_id, m.display_name, m.enabled AS model_enabled,
              m.context_window, m.max_output, m.is_default,
              p.name AS provider_name, p.kind AS provider_kind, p.enabled AS provider_enabled,
              p.scope AS provider_scope, p.audience AS provider_audience,
              p.base_url, p.api_key_enc
       FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id
       ORDER BY m.is_default DESC, p.name ASC, m.display_name ASC`,
    )
    .all() as RawRow[];
}

/**
 * Evaluates one catalog row for one caller.
 * Order matters: an explicit administrator switch always wins, then the model's
 * own switch, then credential usability, then per-user engine access.
 */
export function evaluateRow(row: RawRow, caller: Caller | null, granted = false, accessCtx?: AccessContext): CatalogModel {
  const providerEnabled = row.provider_enabled === 1;
  const modelEnabled = row.model_enabled === 1;
  const hasKey = Boolean(row.api_key_enc);
  // The administrator's local engine (Ollama through the secure local agent) may run
  // without an API key; cloud and shared providers still require a usable credential.
  const keyUsable = row.provider_scope === 'local' ? true : hasKey ? decryptSecret(row.api_key_enc) !== null : false;

  let accessGranted = true;
  if (row.provider_audience === 'admins') accessGranted = Boolean(caller && isAdminRole(caller.role));
  else if (row.provider_audience === 'invited') accessGranted = Boolean(caller && (isAdminRole(caller.role) || granted));
  // Model access control (groups, account mode, individual overrides) is evaluated
  // for every caller so the selector and direct send requests share one rule.
  if (caller && !isAdminRole(caller.role)) {
    const ctx = accessCtx ?? loadAccessContext(caller);
    if (!decideModelAccess(ctx, row.id).allowed) accessGranted = false;
  }

  let blockedBy: BlockReason | null = null;
  if (!providerEnabled) blockedBy = 'provider_disabled';
  else if (!modelEnabled) blockedBy = 'model_disabled';
  else if (!keyUsable) blockedBy = 'missing_key';
  else if (!accessGranted) blockedBy = 'access_denied';

  return {
    id: row.id,
    providerId: row.provider_id,
    providerName: row.provider_name,
    providerKind: row.provider_kind,
    providerScope: row.provider_scope ?? 'shared',
    providerAudience: row.provider_audience ?? 'all',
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
    accessGranted,
  };
}

/** Full catalog with per-model availability, for the caller. */
export function catalogFor(caller: Caller | null): CatalogModel[] {
  const granted = caller ? hasLocalGrant(caller.id) : false;
  const ctx = loadAccessContext(caller);
  return readCatalog().map((row) => evaluateRow(row, caller, granted, ctx));
}

function countsFor(catalog: CatalogModel[], providers: Array<{ enabled: number }>): AvailabilityCounts {
  const providerIds = new Set(catalog.map((model) => model.providerId));
  const enabledProviderIds = new Set(catalog.filter((model) => model.providerEnabled).map((model) => model.providerId));
  return {
    providers: Math.max(providers.length, providerIds.size),
    enabledProviders: providers.length > 0 ? providers.filter((p) => p.enabled === 1).length : enabledProviderIds.size,
    models: catalog.length,
    enabledModels: catalog.filter((model) => model.modelEnabled).length,
    usableKeys: new Set(catalog.filter((model) => model.providerHasKey).map((model) => model.providerId)).size,
    availableModels: catalog.filter((model) => model.available).length,
    accessDenied: catalog.filter((model) => model.blockedBy === 'access_denied').length,
  };
}

function reasonFor(counts: AvailabilityCounts, catalog: CatalogModel[]): ListReason {
  if (counts.providers === 0) return 'no_providers';
  if (counts.enabledProviders === 0) return 'no_enabled_providers';
  if (counts.models === 0) return 'no_models';
  if (counts.enabledModels === 0) return 'no_enabled_models';
  if (counts.availableModels > 0) return 'ok';
  const blocked = catalog.filter((model) => model.blockedBy !== null);
  if (blocked.length > 0 && blocked.every((model) => model.blockedBy === 'access_denied')) return 'access_denied';
  return 'no_usable_key';
}

function detailFor(reason: ListReason, counts: AvailabilityCounts, catalog: CatalogModel[]): string {
  switch (reason) {
    case 'ok':
      return `${counts.availableModels} model(s) available.`;
    case 'no_providers':
      return 'No AI provider is configured yet. Add one in Administration → AI Providers.';
    case 'no_enabled_providers':
      return `All ${counts.providers} configured provider(s) are disabled. Enable a provider in Administration → AI Providers.`;
    case 'no_models':
      return `${counts.providers} provider(s) configured but no models were added. Add a model to a provider.`;
    case 'no_enabled_models':
      return `All ${counts.models} model(s) are switched off. Enable at least one model in Administration → Models.`;
    case 'access_denied':
      return 'The only enabled models are restricted engines your account has no access to. Ask an administrator for local AI access.';
    case 'no_usable_key':
    default: {
      const withoutKey = new Set(
        catalog.filter((model) => model.blockedBy === 'missing_key').map((model) => model.providerName),
      );
      if (withoutKey.size > 0) {
        return `These providers have no usable API key: ${[...withoutKey].join(', ')}. Save the key in Administration → AI Providers.`;
      }
      return 'No enabled model is usable. Check provider and model activation in Administration.';
    }
  }
}

/** Availability for one caller, derived from the same catalog the admin sees. */
export function availability(caller: Caller | null): Availability {
  const providers = db.prepare('SELECT enabled FROM ai_providers').all() as Array<{ enabled: number }>;
  const catalog = catalogFor(caller);
  const counts = countsFor(catalog, providers);
  const reason = reasonFor(counts, catalog);
  return {
    reason,
    detail: detailFor(reason, counts, catalog),
    counts,
    models: catalog.filter((model) => model.available),
  };
}

/** Public shape consumed by the chat client. */
export function publicModels(caller: Caller | null) {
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
      isDefault: model.isDefault,
    })),
    state: { reason: state.reason, detail: state.detail, counts: state.counts },
  };
}

/**
 * Resolves a concrete model for a chat request.
 * Uses the same catalog as the selector, so a model that is hidden in the UI can
 * never be used by a crafted request.
 */
export function resolveCatalogModel(ref: string | null | undefined, caller: Caller) {
  const granted = hasLocalGrant(caller.id);
  const ctx = loadAccessContext(caller);
  const rows = readCatalog();
  let raw: RawRow | undefined;
  if (ref) {
    raw = rows.find((row) => row.id === ref) ?? rows.find((row) => row.model_id === ref);
  }
  if (!raw) {
    const state = availability(caller);
    const preferredId = preferredModelForUser(ctx);
    const preferred =
      (preferredId ? state.models.find((model) => model.id === preferredId) : undefined) ??
      state.models.find((model) => model.isDefault) ??
      state.models[0];
    if (preferred) {
      raw = rows.find((row) => row.id === preferred.id);
    }
  }
  if (!raw) return { model: null, state: availability(caller) };
  const state = availability(caller);
  return { model: evaluateRow(raw, caller, granted, ctx), state };
}
