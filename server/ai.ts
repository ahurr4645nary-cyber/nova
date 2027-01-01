import { agentRequest } from './localAgent.js';

/**
 * Unified AI provider layer.
 *
 * Adding a provider means adding one entry here: the chat pipeline only knows about
 * `streamCompletion` and `listProviderModels`, never about provider-specific payloads.
 */
export type ProviderKind = 'openai' | 'openai_compatible' | 'anthropic' | 'gemini';

export interface ProviderConfig {
  kind: ProviderKind;
  baseUrl?: string | null;
  apiKey: string;
  name?: string;
  /** Route inference through the authenticated local AI agent instead of direct HTTP. */
  viaAgent?: boolean;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface CompletionOptions {
  model: string;
  messages: ChatMessage[];
  maxOutput: number;
  temperature?: number;
  signal?: AbortSignal;
}

export class ProviderError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
  }
}

async function* parseSse(response: Response): AsyncGenerator<string> {
  if (!response.body) throw new ProviderError('Provider returned an empty response body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index = buffer.indexOf('\n\n');
    while (index !== -1) {
      const rawEvent = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      for (const line of rawEvent.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const data = trimmed.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        yield data;
      }
      index = buffer.indexOf('\n\n');
    }
  }
  const tail = buffer.trim();
  if (tail.startsWith('data:')) {
    const data = tail.slice(5).trim();
    if (data && data !== '[DONE]') yield data;
  }
}

async function readError(response: Response): Promise<string> {
  try {
    const text = await response.text();
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      if (typeof parsed.error === 'string') return parsed.error;
      if (parsed.error?.message) return parsed.error.message;
      if (parsed.message) return parsed.message;
    } catch {
      /* plain text */
    }
    return text.slice(0, 500) || `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}

/**
 * Chat completions must come back as JSON/SSE. A misrouted or misconfigured base URL often
 * returns an HTML error/login page; streaming that markup into the assistant bubble would
 * present unrelated page HTML as an AI answer.
 */
function assertNotHtmlResponse(response: Response): void {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) {
    throw new ProviderError(
      'The provider endpoint returned an HTML page instead of an AI API response. Check the provider Base URL (it should be the API root, for example https://api.openai.com/v1 or https://ollama.com/v1).',
      502,
    );
  }
}

function trimBaseUrl(baseUrl: string | null | undefined, fallback: string): string {
  const value = (baseUrl || fallback).trim();
  return value.replace(/\/+$/, '');
}

export async function* streamCompletion(provider: ProviderConfig, options: CompletionOptions): AsyncGenerator<string> {
  if (provider.viaAgent) {
    let result: unknown;
    try {
      result = await agentRequest('chat', {
        path: '/v1/chat/completions',
        body: {
          model: options.model,
          messages: options.messages,
          stream: false,
          max_tokens: options.maxOutput,
          temperature: options.temperature ?? 0.4,
        },
      });
    } catch (err) {
      throw new ProviderError(err instanceof Error ? err.message : 'Local AI agent request failed', 503);
    }
    const parsed = result as {
      choices?: Array<{ message?: { content?: string | null }; text?: string }>;
      error?: { message?: string } | string;
    };
    if (typeof parsed?.error === 'string') throw new ProviderError(parsed.error, 502);
    if (parsed?.error?.message) throw new ProviderError(parsed.error.message, 502);
    const text = parsed?.choices?.[0]?.message?.content ?? parsed?.choices?.[0]?.text ?? '';
    if (text) yield text;
    return;
  }
  switch (provider.kind) {
    case 'openai':
    case 'openai_compatible': {
      const base = trimBaseUrl(provider.baseUrl, 'https://api.openai.com/v1');
      const response = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${provider.apiKey}`,
        },
        body: JSON.stringify({
          model: options.model,
          messages: options.messages,
          stream: true,
          max_tokens: options.maxOutput,
          temperature: options.temperature ?? 0.4,
        }),
        signal: options.signal,
      });
      if (!response.ok) throw new ProviderError(await readError(response), response.status);
      assertNotHtmlResponse(response);
      for await (const data of parseSse(response)) {
        try {
          const parsed = JSON.parse(data) as {
            choices?: Array<{ delta?: { content?: string | null } }>;
            error?: { message?: string };
          };
          if (parsed.error?.message) throw new ProviderError(parsed.error.message);
          const text = parsed.choices?.[0]?.delta?.content;
          if (text) yield text;
        } catch (err) {
          if (err instanceof ProviderError) throw err;
        }
      }
      return;
    }
    case 'anthropic': {
      const base = trimBaseUrl(provider.baseUrl, 'https://api.anthropic.com/v1');
      const system = options.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
      const messages = options.messages.filter((m) => m.role !== 'system');
      const response = await fetch(`${base}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': provider.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: options.model,
          max_tokens: options.maxOutput,
          temperature: options.temperature ?? 0.4,
          system: system || undefined,
          messages: messages.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })),
          stream: true,
        }),
        signal: options.signal,
      });
      if (!response.ok) throw new ProviderError(await readError(response), response.status);
      assertNotHtmlResponse(response);
      for await (const data of parseSse(response)) {
        try {
          const parsed = JSON.parse(data) as {
            type?: string;
            delta?: { type?: string; text?: string };
            error?: { message?: string };
          };
          if (parsed.type === 'error' && parsed.error?.message) throw new ProviderError(parsed.error.message);
          if (parsed.type === 'content_block_delta' && parsed.delta?.text) yield parsed.delta.text;
        } catch (err) {
          if (err instanceof ProviderError) throw err;
        }
      }
      return;
    }
    case 'gemini': {
      const base = trimBaseUrl(provider.baseUrl, 'https://generativelanguage.googleapis.com/v1beta');
      const system = options.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
      const contents = options.messages
        .filter((m) => m.role !== 'system')
        .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
      const response = await fetch(`${base}/models/${encodeURIComponent(options.model)}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': provider.apiKey,
        },
        body: JSON.stringify({
          contents,
          systemInstruction: system ? { parts: [{ text: system }] } : undefined,
          generationConfig: { maxOutputTokens: options.maxOutput, temperature: options.temperature ?? 0.4 },
        }),
        signal: options.signal,
      });
      if (!response.ok) throw new ProviderError(await readError(response), response.status);
      assertNotHtmlResponse(response);
      for await (const data of parseSse(response)) {
        try {
          const parsed = JSON.parse(data) as {
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
            error?: { message?: string };
          };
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
      throw new ProviderError(`Unsupported provider kind: ${provider.kind as string}`);
  }
}

/** Verifies credentials against the provider and returns the models it advertises. */
export async function listProviderModels(provider: ProviderConfig): Promise<string[]> {
  if (provider.viaAgent) {
    let result: unknown;
    try {
      result = await agentRequest('models', { path: '/v1/models' });
    } catch (err) {
      throw new ProviderError(err instanceof Error ? err.message : 'Local AI agent request failed', 503);
    }
    const parsed = result as { data?: Array<{ id?: string }>; models?: Array<{ name?: string }> };
    const list = Array.isArray(parsed?.data)
      ? parsed.data.map((m) => m.id)
      : Array.isArray(parsed?.models)
        ? parsed.models.map((m) => m.name)
        : [];
    return list.filter((id): id is string => Boolean(id)).sort();
  }
  if (provider.kind === 'openai' || provider.kind === 'openai_compatible') {
    const base = trimBaseUrl(provider.baseUrl, 'https://api.openai.com/v1');
    const response = await fetch(`${base}/models`, { headers: { Authorization: `Bearer ${provider.apiKey}` } });
    if (!response.ok) throw new ProviderError(await readError(response), response.status);
    assertNotHtmlResponse(response);
    const parsed = (await response.json()) as { data?: Array<{ id?: string }> };
    return (parsed.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id)).sort();
  }
  if (provider.kind === 'anthropic') {
    const base = trimBaseUrl(provider.baseUrl, 'https://api.anthropic.com/v1');
    const response = await fetch(`${base}/models`, {
      headers: { 'x-api-key': provider.apiKey, 'anthropic-version': '2023-06-01' },
    });
    if (!response.ok) throw new ProviderError(await readError(response), response.status);
    const parsed = (await response.json()) as { data?: Array<{ id?: string }> };
    return (parsed.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id));
  }
  const base = trimBaseUrl(provider.baseUrl, 'https://generativelanguage.googleapis.com/v1beta');
  const response = await fetch(`${base}/models`, { headers: { 'x-goog-api-key': provider.apiKey } });
  if (!response.ok) throw new ProviderError(await readError(response), response.status);
  const parsed = (await response.json()) as { models?: Array<{ name?: string; supportedGenerationMethods?: string[] }> };
  return (parsed.models ?? [])
    .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => (m.name ?? '').replace(/^models\//, ''))
    .filter(Boolean);
}
