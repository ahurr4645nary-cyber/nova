import { db, getSetting } from './db.js';
import { decryptSecret } from './crypto.js';
import { estimateTokens } from './util.js';
import type { ChatMessage, ProviderConfig, ProviderKind } from './ai.js';

export interface ResolvedModel {
  modelRowId: string;
  modelId: string;
  displayName: string;
  providerId: string;
  providerName: string;
  providerKind: ProviderKind;
  contextWindow: number;
  maxOutput: number;
  ref: string;
  provider: ProviderConfig;
}

interface ModelRow {
  id: string;
  provider_id: string;
  model_id: string;
  display_name: string;
  context_window: number;
  max_output: number;
  provider_kind: ProviderKind;
  provider_name: string;
  base_url: string | null;
  api_key_enc: string | null;
  provider_enabled: number;
  model_enabled: number;
}

export function listEnabledModels(): Array<{
  ref: string;
  modelId: string;
  displayName: string;
  provider: string;
  providerKind: ProviderKind;
  contextWindow: number;
  isDefault: boolean;
}> {
  const rows = db
    .prepare(
      `SELECT m.id, m.model_id, m.display_name, m.context_window, m.is_default, p.name AS provider, p.kind AS provider_kind
       FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id
       WHERE m.enabled = 1 AND p.enabled = 1
       ORDER BY m.is_default DESC, p.name ASC, m.display_name ASC`,
    )
    .all() as Array<{
    id: string;
    model_id: string;
    display_name: string;
    context_window: number;
    is_default: number;
    provider: string;
    provider_kind: ProviderKind;
  }>;
  return rows.map((row) => ({
    ref: row.id,
    modelId: row.model_id,
    displayName: row.display_name,
    provider: row.provider,
    providerKind: row.provider_kind,
    contextWindow: row.context_window,
    isDefault: row.is_default === 1,
  }));
}

export function resolveModel(ref?: string | null): ResolvedModel {
  const baseQuery = `SELECT m.id, m.provider_id, m.model_id, m.display_name, m.context_window, m.max_output,
      m.enabled AS model_enabled, p.kind AS provider_kind, p.name AS provider_name, p.base_url, p.api_key_enc,
      p.enabled AS provider_enabled
    FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id`;
  let row: ModelRow | undefined;
  if (ref) {
    row = db.prepare(`${baseQuery} WHERE m.id = ?`).get(ref) as ModelRow | undefined;
    if (!row) row = db.prepare(`${baseQuery} WHERE m.model_id = ? ORDER BY m.is_default DESC LIMIT 1`).get(ref) as ModelRow | undefined;
  }
  if (!row) {
    row = db.prepare(`${baseQuery} WHERE m.enabled = 1 AND p.enabled = 1 ORDER BY m.is_default DESC, m.created_at ASC LIMIT 1`).get() as
      | ModelRow
      | undefined;
  }
  if (!row) {
    throw Object.assign(new Error('No AI model is available. An administrator must configure a provider and enable a model.'), {
      status: 409,
      code: 'no_model_configured',
    });
  }
  if (!row.model_enabled || !row.provider_enabled) {
    throw Object.assign(new Error('The selected AI model is currently disabled by the administrator.'), {
      status: 409,
      code: 'model_disabled',
    });
  }
  const apiKey = decryptSecret(row.api_key_enc);
  if (!apiKey) {
    throw Object.assign(new Error('The selected provider has no usable API key. An administrator must update it.'), {
      status: 409,
      code: 'provider_not_configured',
    });
  }
  return {
    modelRowId: row.id,
    modelId: row.model_id,
    displayName: row.display_name,
    providerId: row.provider_id,
    providerName: row.provider_name,
    providerKind: row.provider_kind,
    contextWindow: row.context_window,
    maxOutput: row.max_output,
    ref: row.id,
    provider: { kind: row.provider_kind, baseUrl: row.base_url, apiKey, name: row.provider_name },
  };
}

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
  const system: ChatMessage = { role: 'system', content: `${systemPrompt}${projectSection}` };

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
