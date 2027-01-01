export class ApiError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status = 0, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

const BASE = '/api';

/** Tells the app shell that the session is gone (expired, signed out elsewhere or storage reset). */
function notifyUnauthorized(): void {
  try {
    window.dispatchEvent(new CustomEvent('nova:unauthorized'));
  } catch {
    /* non-browser environment */
  }
}

async function parseError(response: Response): Promise<ApiError> {
  let message = `Request failed (${response.status})`;
  let code: string | undefined;
  try {
    const data = (await response.json()) as { error?: string; message?: string; code?: string };
    message = data.error ?? data.message ?? message;
    code = data.code;
  } catch {
    /* non-JSON error body */
  }
  return new ApiError(message, response.status, code);
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, { credentials: 'same-origin', ...init, headers });
  } catch {
    throw new ApiError('Network error — check your connection and try again.', 0, 'network_error');
  }
  if (!response.ok) {
    const error = await parseError(response);
    if (response.status === 401 && !path.startsWith('/auth/')) notifyUnauthorized();
    throw error;
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) }),
  patch: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'PATCH', body: body === undefined ? undefined : JSON.stringify(body) }),
  put: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'PUT', body: body === undefined ? undefined : JSON.stringify(body) }),
  del: <T>(path: string) => request<T>(path, { method: 'DELETE' }),
  upload: <T>(path: string, form: FormData) => request<T>(path, { method: 'POST', body: form }),
};

export interface ChatSendPayload {
  conversationId?: string | null;
  projectId?: string | null;
  modelRef?: string | null;
  content: string;
  clientRequestId: string;
  retry?: boolean;
  attachments?: Array<{ uploadId: string }>;
}

export interface ChatStreamHandlers {
  onStart?: (data: {
    conversationId: string;
    userMessageId: string;
    projectId?: string | null;
    model: { ref: string; id: string; name: string; provider: string };
  }) => void;
  onDelta?: (text: string) => void;
  onFiles?: (applied: string[], projectId?: string | null) => void;
  onError?: (data: { message: string; code?: string; retryable?: boolean }) => void;
  onDone?: (data: {
    conversationId: string;
    messageId: string | null;
    projectId?: string | null;
    stopped: boolean;
    appliedFiles: string[];
  }) => void;
}

/**
 * Streams an assistant reply. Parses the server's Server-Sent Events frame by frame so
 * partial text renders immediately and an aborted request keeps whatever arrived.
 */
export async function sendChatMessage(
  payload: ChatSendPayload,
  handlers: ChatStreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`${BASE}/chat/send`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (err) {
    if ((err as Error).name === 'AbortError') return;
    throw new ApiError('Network error — the message was not delivered.', 0, 'network_error');
  }

  if (!response.ok) {
    const error = await parseError(response);
    if (response.status === 401) notifyUnauthorized();
    throw error;
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('text/event-stream')) {
    // Idempotent duplicate submission: the server replies with JSON instead of a stream.
    const data = (await response.json()) as { duplicate?: boolean; conversationId?: string; userMessage?: { id: string } };
    if (data.duplicate) {
      handlers.onStart?.({ conversationId: data.conversationId ?? '', userMessageId: data.userMessage?.id ?? '', projectId: null, model: { ref: '', id: '', name: '', provider: '' } });
      handlers.onDone?.({ conversationId: data.conversationId ?? '', messageId: null, stopped: false, appliedFiles: [] });
      return;
    }
    throw new ApiError('Unexpected response from the chat service.', 500, 'bad_stream');
  }

  const reader = response.body?.getReader();
  if (!reader) throw new ApiError('Streaming is not supported by this browser.', 0, 'no_stream');

  const decoder = new TextDecoder();
  let buffer = '';

  const dispatch = (frame: string) => {
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;
    let data: unknown;
    try {
      data = JSON.parse(dataLines.join('\n'));
    } catch {
      return;
    }
    switch (event) {
      case 'start':
        handlers.onStart?.(data as Parameters<NonNullable<ChatStreamHandlers['onStart']>>[0]);
        break;
      case 'delta':
        handlers.onDelta?.((data as { text?: string }).text ?? '');
        break;
      case 'files': {
        const fileData = data as { applied?: string[]; projectId?: string | null };
        handlers.onFiles?.(fileData.applied ?? [], fileData.projectId ?? null);
        break;
      }
      case 'error':
        handlers.onError?.(data as { message: string; code?: string; retryable?: boolean });
        break;
      case 'done':
        handlers.onDone?.(
          data as {
            conversationId: string;
            messageId: string | null;
            projectId?: string | null;
            stopped: boolean;
            appliedFiles: string[];
          },
        );
        break;
      default:
        break;
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index = buffer.indexOf('\n\n');
    while (index !== -1) {
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (frame.trim()) dispatch(frame);
      index = buffer.indexOf('\n\n');
    }
  }
  if (buffer.trim()) dispatch(buffer);
}

export function previewUrl(projectId: string, filePath?: string, token?: string): string {
  const clean = (filePath ?? '').replace(/^\/+/, '');
  if (!token) return `${BASE}/preview/${projectId}/${clean}`;
  return `${BASE}/preview/${encodeURIComponent(token)}/${projectId}/${clean}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

export function newRequestId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && 'randomUUID' in cryptoObj) return cryptoObj.randomUUID();
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}
