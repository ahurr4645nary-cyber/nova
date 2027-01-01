import { db, getSetting } from './db.js';
import { decryptSecret } from './crypto.js';
import { estimateTokens } from './util.js';
import { availability, publicModels, resolveCatalogModel, type BlockReason, type CatalogModel, type ListReason } from './aiState.js';
import type { ChatMessage, ProviderConfig, ProviderKind } from './ai.js';

export interface ResolvedModel {
  modelRowId: string;
  modelId: string;
  displayName: string;
  providerId: string;
  providerName: string;
  providerKind: ProviderKind;
  providerScope: 'shared' | 'local' | 'cloud';
  contextWindow: number;
  maxOutput: number;
  ref: string;
  provider: ProviderConfig;
}

export interface Caller {
  id: string;
  role: string;
}

/**
 * Models the caller may actually chat with.
 * Delegates to aiState so the selector, the admin view and the send path share
 * exactly one activation rule.
 */
export function listEnabledModels(caller: Caller | null = null) {
  return publicModels(caller).models;
}

const REASON_CODES: Record<ListReason, { status: number; code: string }> = {
  ok: { status: 409, code: 'no_model_configured' },
  no_providers: { status: 409, code: 'no_providers' },
  no_enabled_providers: { status: 409, code: 'no_enabled_providers' },
  no_models: { status: 409, code: 'no_models' },
  no_enabled_models: { status: 409, code: 'no_enabled_models' },
  no_usable_key: { status: 409, code: 'missing_api_key' },
  access_denied: { status: 403, code: 'access_denied' },
  db_error: { status: 503, code: 'db_error' },
};

const BLOCK_CODES: Record<BlockReason, { status: number; code: string; message: string }> = {
  provider_disabled: {
    status: 409,
    code: 'provider_disabled',
    message: 'The selected model belongs to a provider the administrator has disabled. Enable the provider in Administration → AI Providers.',
  },
  model_disabled: {
    status: 409,
    code: 'model_disabled',
    message: 'The selected AI model is currently disabled by the administrator.',
  },
  missing_key: {
    status: 409,
    code: 'missing_api_key',
    message: 'The selected provider has no usable API key. An administrator must save the key again.',
  },
  access_denied: {
    status: 403,
    code: 'access_denied',
    message: 'Your account is not authorized to use this AI engine. Ask an administrator for access.',
  },
};

function httpError(message: string, status: number, code: string) {
  return Object.assign(new Error(message), { status, code });
}

/**
 * Resolves a concrete model for a chat request using the shared catalog.
 * A model hidden from the selector can never be used by a crafted request,
 * because availability is re-evaluated here for this specific caller.
 */
export function resolveModel(ref: string | null | undefined, caller: Caller): ResolvedModel {
  const { model, state } = resolveCatalogModel(ref ?? null, caller);
  if (!model) {
    const mapped = REASON_CODES[state.reason] ?? REASON_CODES.no_providers;
    throw httpError(state.detail, mapped.status, mapped.code);
  }
  if (!model.available) {
    const blocked = BLOCK_CODES[model.blockedBy ?? 'model_disabled'];
    throw httpError(blocked.message, blocked.status, blocked.code);
  }
  const provider = db.prepare('SELECT base_url, api_key_enc, name FROM ai_providers WHERE id = ?').get(model.providerId) as
    | { base_url: string | null; api_key_enc: string | null; name: string }
    | undefined;
  if (!provider) throw httpError('The selected provider no longer exists.', 409, 'provider_not_found');
  const apiKey = decryptSecret(provider.api_key_enc);
  if (!apiKey && model.providerScope !== 'local') throw httpError(BLOCK_CODES.missing_key.message, 409, 'missing_api_key');
  // Local providers are reached through the authenticated local-agent bridge, never direct HTTP.
  if (model.providerScope === 'local') {
    return {
      modelRowId: model.id,
      modelId: model.modelId,
      displayName: model.displayName,
      providerId: model.providerId,
      providerName: model.providerName,
      providerKind: 'openai_compatible',
      providerScope: 'local',
      contextWindow: model.contextWindow,
      maxOutput: model.maxOutput,
      ref: model.id,
      provider: { kind: 'openai_compatible', baseUrl: model.providerBaseUrl, apiKey: apiKey ?? '', name: model.providerName, viaAgent: true },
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
    provider: { kind: model.providerKind, baseUrl: model.providerBaseUrl, apiKey: apiKey ?? '', name: model.providerName, viaAgent: false },
  };
}

/** Availability summary for the boot payload and status endpoints. */
export function availabilitySummary(caller: Caller | null) {
  const state = availability(caller);
  return { reason: state.reason, detail: state.detail, counts: state.counts };
}

export type { CatalogModel };

interface StoredMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  status: string;
}

const MAX_PROJECT_CONTEXT_CHARS = 24000;

function projectContext(projectId: string, userPrompt: string): string {
  const project = db.prepare('SELECT name, description, preview_path FROM projects WHERE id = ?').get(projectId) as
    | { name: string; description: string; preview_path: string }
    | undefined;
  if (!project) return '';
  const files = db
    .prepare('SELECT path, content, size FROM project_files WHERE project_id = ? ORDER BY path ASC LIMIT 400')
    .all(projectId) as Array<{ path: string; content: string; size: number }>;
  if (files.length === 0) {
    return `\n\n## Project context\nThe linked project "${project.name}" has no files yet. Create the files the user asks for.`;
  }
  const manifest = files.map((f) => `- ${f.path} (${f.size} bytes)`).join('\n');
  const lowerPrompt = userPrompt.toLowerCase();
  const prioritized = [...files].sort((a, b) => {
    const score = (path: string): number => {
      let value = 0;
      if (path === project.preview_path) value += 3;
      if (lowerPrompt.includes(path.toLowerCase())) value += 5;
      if (path.split('/').length === 1) value += 1;
      return value;
    };
    return score(b.path) - score(a.path);
  });
  let budget = MAX_PROJECT_CONTEXT_CHARS;
  const chunks: string[] = [];
  for (const file of prioritized) {
    if (file.size > 200_000) continue;
    const body = file.content.slice(0, budget);
    if (budget - body.length < 0) break;
    budget -= body.length;
    chunks.push(`### ${file.path}\n\`\`\`\n${body}\n\`\`\``);
    if (budget < 2000) break;
  }
  return `\n\n## Project context\nProject: "${project.name}"${project.description ? ` — ${project.description}` : ''}\nEntry file: ${project.preview_path}\n\nFiles:\n${manifest}\n\n${chunks.join('\n\n')}`;
}

/**
 * Builds a bounded prompt: system instructions plus the most recent messages that fit the
 * model's context window. Older history is dropped rather than sent unbounded.
 */
export function buildPrompt(conversationId: string, model: ResolvedModel, userPrompt: string): ChatMessage[] {
  const systemPrompt = getSetting('system_prompt', 'You are NOVA, an expert full-stack engineer.');
  const conversation = db.prepare('SELECT project_id FROM conversations WHERE id = ?').get(conversationId) as
    | { project_id: string | null }
    | undefined;
  const projectSection = conversation?.project_id ? projectContext(conversation.project_id, userPrompt) : '';
  const fileProtocol =
    '\n\n## Workspace file protocol\n' +
    'When you create, modify or fix application files for the user, write every complete file inside a fenced block exactly like:\n' +
    '```file path=index.html\n<full file content>\n```\n' +
    'Output complete file contents (never ellipses or partial snippets) and keep paths relative to the project root (index.html, styles.css, app.js). Use index.html as the entry page for any web application. Brief explanations may surround the blocks, but never paste an entire generated HTML document outside a ```file block.\n';
  const system: ChatMessage = { role: 'system', content: `${systemPrompt}${fileProtocol}${projectSection}` };

  const history = db
    .prepare(
      `SELECT role, content, status FROM messages WHERE conversation_id = ? AND status = 'complete' AND role IN ('user','assistant')
       ORDER BY created_at DESC, rowid DESC LIMIT 60`,
    )
    .all(conversationId) as StoredMessage[];

  const budget = Math.max(2000, model.contextWindow - model.maxOutput - 600);
  let used = estimateTokens(system.content);
  const selected: ChatMessage[] = [];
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
