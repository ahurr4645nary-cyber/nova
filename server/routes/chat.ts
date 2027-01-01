import { Router } from 'express';
import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import { db, logError, getSetting } from '../db.js';
import { requireAuth } from '../auth.js';
import { asyncRoute, fail, nowIso, rateLimit, estimateTokens, clamp } from '../util.js';
import { buildPrompt, resolveModel } from '../context.js';
import { publicModels } from '../aiState.js';
import { streamCompletion, ProviderError } from '../ai.js';
import { applyFileBlocks, extractFileBlocks, requireProject, createProject } from '../projectFiles.js';
import { UPLOAD_DIR, LIMITS } from '../env.js';
import { newId } from '../crypto.js';

export const chatRouter = Router();

chatRouter.use(requireAuth);

interface ConversationRow {
  id: string;
  owner_id: string;
  project_id: string | null;
  title: string;
  model_ref: string | null;
  created_at: string;
  updated_at: string;
  last_message_at: string | null;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  model_ref: string | null;
  status: string;
  error: string | null;
  client_request_id: string | null;
  created_at: string;
}

function ownedConversation(id: string, userId: string): ConversationRow {
  const row = db.prepare('SELECT * FROM conversations WHERE id = ? AND owner_id = ?').get(id, userId) as ConversationRow | undefined;
  if (!row) fail(404, 'Conversation not found', 'conversation_not_found');
  return row;
}

function messageList(conversationId: string, limit: number, before?: string): MessageRow[] {
  const rows = before
    ? (db
        .prepare(
          `SELECT * FROM messages WHERE conversation_id = ? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(conversationId, before, limit) as MessageRow[])
    : (db
        .prepare(`SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
        .all(conversationId, limit) as MessageRow[]);
  return rows.reverse();
}

chatRouter.get(
  '/conversations',
  asyncRoute(async (req, res) => {
    const limit = clamp(Number(req.query.limit ?? 30), 1, 100);
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
    const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const rows = search
      ? db
          .prepare(
            `SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
             FROM conversations c WHERE c.owner_id = ? AND c.title LIKE ?
             ORDER BY COALESCE(c.last_message_at, c.updated_at) DESC LIMIT ? OFFSET ?`,
          )
          .all(req.user!.id, `%${search}%`, limit, offset)
      : db
          .prepare(
            `SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
             FROM conversations c WHERE c.owner_id = ?
             ORDER BY COALESCE(c.last_message_at, c.updated_at) DESC LIMIT ? OFFSET ?`,
          )
          .all(req.user!.id, limit, offset);
    const total = (
      db.prepare('SELECT COUNT(*) AS n FROM conversations WHERE owner_id = ?').get(req.user!.id) as { n: number }
    ).n;
    res.json({ conversations: rows, total, limit, offset });
  }),
);

const createConversationSchema = z.object({
  title: z.string().max(200).optional(),
  projectId: z.string().max(64).nullable().optional(),
  modelRef: z.string().max(64).nullable().optional(),
});

chatRouter.post(
  '/conversations',
  asyncRoute(async (req, res) => {
    const parsed = createConversationSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'Invalid conversation payload', 'invalid_input');
    if (parsed.data.projectId) requireProject(parsed.data.projectId, req.user!.id);
    const id = newId('cnv');
    const now = nowIso();
    db.prepare(
      `INSERT INTO conversations (id, owner_id, project_id, title, model_ref, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, req.user!.id, parsed.data.projectId ?? null, parsed.data.title?.trim() || 'New conversation', parsed.data.modelRef ?? null, now, now);
    res.status(201).json({ conversation: ownedConversation(id, req.user!.id) });
  }),
);

chatRouter.get(
  '/conversations/:id',
  asyncRoute(async (req, res) => {
    const conversation = ownedConversation(String(req.params.id), req.user!.id);
    const limit = clamp(Number(req.query.limit ?? 200), 1, 500);
    const before = typeof req.query.before === 'string' ? req.query.before : undefined;
    const messages = messageList(conversation.id, limit, before);
    const project = conversation.project_id ? requireProject(conversation.project_id, req.user!.id) : null;
    res.json({ conversation, messages, project, hasMore: messages.length === limit });
  }),
);

chatRouter.patch(
  '/conversations/:id',
  asyncRoute(async (req, res) => {
    const conversation = ownedConversation(String(req.params.id), req.user!.id);
    const schema = z.object({
      title: z.string().min(1).max(200).optional(),
      projectId: z.string().max(64).nullable().optional(),
      modelRef: z.string().max(64).nullable().optional(),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'Invalid conversation update', 'invalid_input');
    if (parsed.data.projectId) requireProject(parsed.data.projectId, req.user!.id);
    db.prepare(
      `UPDATE conversations SET title = ?, project_id = ?, model_ref = ?, updated_at = ? WHERE id = ? AND owner_id = ?`,
    ).run(
      parsed.data.title?.trim() || conversation.title,
      parsed.data.projectId === undefined ? conversation.project_id : parsed.data.projectId,
      parsed.data.modelRef === undefined ? conversation.model_ref : parsed.data.modelRef,
      nowIso(),
      conversation.id,
      req.user!.id,
    );
    res.json({ conversation: ownedConversation(conversation.id, req.user!.id) });
  }),
);

chatRouter.delete(
  '/conversations/:id',
  asyncRoute(async (req, res) => {
    const conversation = ownedConversation(String(req.params.id), req.user!.id);
    db.prepare('DELETE FROM conversations WHERE id = ? AND owner_id = ?').run(conversation.id, req.user!.id);
    res.json({ ok: true });
  }),
);

chatRouter.get(
  '/models',
  asyncRoute(async (req, res) => {
    // Returns the models this caller may use plus a machine-readable reason when
    // the list is empty, so the client can explain WHY instead of guessing.
    res.json(publicModels(req.user!));
  }),
);

const attachmentSchema = z.object({ uploadId: z.string().min(3).max(64) });

const sendSchema = z.object({
  conversationId: z.string().min(3).max(64).optional().nullable(),
  projectId: z.string().max(64).optional().nullable(),
  modelRef: z.string().max(64).optional().nullable(),
  content: z.string().max(60_000).default(''),
  clientRequestId: z.string().min(8).max(120),
  retry: z.boolean().optional(),
  attachments: z.array(attachmentSchema).max(8).optional(),
});

interface Attachment {
  id: string;
  filename: string;
  mime: string;
  size: number;
  kind: string;
  stored_name: string;
}

const TEXT_KINDS = new Set(['code', 'document']);

const BUILD_INTENT = /\b(create|build|make|generate|develop|design|scaffold|code)\b|اعمل|اصنع|ابن|انشئ|أنشئ|صمم/i;
const BUILD_TARGET = /\b(app|application|website|web app|site|landing|page|calculator|dashboard|todo|game|portfolio|form|component|clone|ui|html|css|js|react)\b|تطبيق|موقع|صفحة|لعبة|حاسبة/i;

/** True when the user is asking NOVA to build or change an application (not just chatting). */
function isBuildRequest(text: string): boolean {
  return BUILD_INTENT.test(text) && BUILD_TARGET.test(text);
}

/**
 * Rejects generated files that are actually NOVA's own admin/app shell or calls to NOVA's
 * internal authenticated APIs. Those are infrastructure documents, not generated project code.
 */
function isNovaInfrastructureDocument(content: string): boolean {
  return (
    /src=["']\/assets\/index-[^"']+\.js["']/.test(content) ||
    /\/api\/(auth|chat|admin|local-agent)\b/.test(content) ||
    /id=["']root["'][^>]*>\s*<\/?div[^>]*>\s*<script[^>]+\/assets\//.test(content)
  );
}

/**
 * Fallback for models that ignore the file protocol and paste one HTML document in chat:
 * keeps the preview workflow working by treating a complete HTML document as index.html.
 */
function fallbackHtmlDocument(text: string): { path: string; content: string } | null {
  const fenced = text.match(/```(?:html)?[ \t]*\n([\s\S]*?)```/i);
  if (fenced && /<!doctype html|<html[\s>]/i.test(fenced[1])) {
    return { path: 'index.html', content: fenced[1].trim() };
  }
  const start = text.search(/<!doctype html|<html[\s>]/i);
  if (start === -1) return null;
  const endMatch = /<\/html>/i.exec(text.slice(start));
  if (!endMatch) return null;
  return { path: 'index.html', content: text.slice(start, start + endMatch.index + endMatch[0].length).trim() };
}

function attachmentContext(ownerId: string, ids: string[]): { text: string; ids: string[] } {
  if (ids.length === 0) return { text: '', ids: [] };
  const placeholders = ids.map(() => '?').join(',');
  const rows = db
    .prepare(`SELECT * FROM uploads WHERE owner_id = ? AND id IN (${placeholders})`)
    .all(ownerId, ...ids) as Attachment[];
  const parts: string[] = [];
  let budget = 16_000;
  for (const row of rows) {
    if (TEXT_KINDS.has(row.kind) && budget > 0) {
      try {
        const raw = fs.readFileSync(path.join(UPLOAD_DIR, row.stored_name), 'utf8');
        const body = raw.slice(0, budget);
        budget -= body.length;
        parts.push(`Attached file ${row.filename}:\n\`\`\`\n${body}\n\`\`\``);
      } catch {
        parts.push(`Attached file ${row.filename} (could not be read).`);
      }
    } else {
      parts.push(`Attached ${row.kind} file: ${row.filename} (${row.mime}, ${row.size} bytes).`);
    }
  }
  return { text: parts.join('\n\n'), ids: rows.map((row) => row.id) };
}

/**
 * Sends a message and streams the assistant reply as Server-Sent Events.
 *
 * Guarantees:
 *  - the conversation always exists and belongs to the caller before any message is stored;
 *  - the user message is persisted in a single transaction with the conversation touch;
 *  - a repeated clientRequestId never stores the user message twice (idempotency index);
 *  - provider failures keep the user message and record an error row that can be retried.
 */
chatRouter.post(
  '/chat/send',
  asyncRoute(async (req, res) => {
    const user = req.user!;
    rateLimit(`chat:${user.id}`, 40, 60_000);
    const parsed = sendSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, parsed.error.issues[0]?.message ?? 'Invalid message payload', 'invalid_input');
    const body = parsed.data;
    if (!body.content.trim() && (body.attachments?.length ?? 0) === 0) fail(400, 'Message content is required', 'empty_message');

    let conversation: ConversationRow;
    if (body.conversationId) {
      conversation = ownedConversation(body.conversationId, user.id);
    } else {
      if (body.projectId) requireProject(body.projectId, user.id);
      const id = newId('cnv');
      const now = nowIso();
      db.prepare(
        `INSERT INTO conversations (id, owner_id, project_id, title, model_ref, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, user.id, body.projectId ?? null, 'New conversation', body.modelRef ?? null, now, now);
      conversation = ownedConversation(id, user.id);
    }

    let model;
    try {
      model = resolveModel(body.modelRef ?? conversation.model_ref, user);
    } catch (err) {
      const status = (err as { status?: number }).status ?? 409;
      const code = (err as { code?: string }).code ?? 'model_unavailable';
      fail(status, (err as Error).message, code);
    }

    const attachments = attachmentContext(user.id, (body.attachments ?? []).map((a) => a.uploadId));
    const promptText = attachments.text ? `${body.content}\n\n${attachments.text}`.trim() : body.content.trim();

    const existing = db
      .prepare('SELECT * FROM messages WHERE conversation_id = ? AND client_request_id = ?')
      .get(conversation.id, body.clientRequestId) as MessageRow | undefined;
    if (existing && !body.retry) {
      res.json({ duplicate: true, conversationId: conversation.id, userMessage: existing });
      return;
    }

    // Build requests in a fresh chat get a real project so generated files are applied
    // to the workspace and rendered by the live preview instead of sitting in chat text.
    let autoCreatedProjectId: string | null = null;
    if (!conversation.project_id && !existing && isBuildRequest(body.content)) {
      const projectName = body.content.replace(/\s+/g, ' ').trim().slice(0, 60) || 'New project';
      const created = createProject(user.id, { name: projectName, description: 'Generated from chat', template: 'blank' });
      db.prepare('UPDATE conversations SET project_id = ? WHERE id = ? AND owner_id = ?').run(created.id, conversation.id, user.id);
      autoCreatedProjectId = created.id;
      conversation = ownedConversation(conversation.id, user.id);
    }

    const now = nowIso();
    let userMessageId = existing?.id ?? '';
    const persistUserMessage = db.transaction(() => {
      if (!existing) {
        const id = newId('msg');
        db.prepare(
          `INSERT INTO messages (id, conversation_id, role, content, model_ref, status, client_request_id, tokens_in, created_at)
           VALUES (?, ?, 'user', ?, ?, 'complete', ?, ?, ?)`,
        ).run(id, conversation.id, promptText, model.modelRowId, body.clientRequestId, estimateTokens(promptText), now);
        userMessageId = id;
        for (const uploadId of attachments.ids) {
          db.prepare('UPDATE uploads SET conversation_id = ? WHERE id = ? AND owner_id = ?').run(conversation.id, uploadId, user.id);
        }
        const title = conversation.title === 'New conversation' || !conversation.title.trim()
          ? promptText.replace(/\s+/g, ' ').slice(0, 70) || 'New conversation'
          : conversation.title;
        db.prepare(
          `UPDATE conversations SET title = ?, updated_at = ?, last_message_at = ?, model_ref = ? WHERE id = ? AND owner_id = ?`,
        ).run(title, now, now, model.modelRowId, conversation.id, user.id);
      } else {
        db.prepare('UPDATE conversations SET updated_at = ?, last_message_at = ?, model_ref = ? WHERE id = ? AND owner_id = ?').run(
          now,
          now,
          model.modelRowId,
          conversation.id,
          user.id,
        );
      }
    });
    persistUserMessage();

    // Re-verify the conversation still exists and belongs to the user before generating.
    const verified = ownedConversation(conversation.id, user.id);

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const sendEvent = (event: string, data: unknown) => {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const controller = new AbortController();
    let clientGone = false;
    // A request 'close' fires as soon as the body is consumed, so listen on the
    // response instead and only treat a close before completion as a disconnect.
    const onResponseClose = () => {
      if (!res.writableEnded) {
        clientGone = true;
        controller.abort();
      }
    };
    res.on('close', onResponseClose);

    sendEvent('start', {
      conversationId: verified.id,
      userMessageId,
      projectId: verified.project_id ?? null,
      model: { ref: model.modelRowId, id: model.modelId, name: model.displayName, provider: model.providerName },
    });

    let assistantText = '';
    let failed = false;
    let failureMessage = '';
    let failureReason = '';
    let activeModel = model;

    // Administrator-controlled fallback routing (optional, disabled by default).
    interface FallbackRoutingConfig {
      enabled?: boolean;
      fallbacks?: Array<{ modelRowId?: string; priority?: number }>;
      triggers?: Record<string, boolean>;
    }
    let routing: FallbackRoutingConfig | null = null;
    try {
      const raw = getSetting('fallback_config', '');
      if (raw) {
        const parsedConfig = JSON.parse(raw) as FallbackRoutingConfig;
        if (parsedConfig?.enabled) routing = parsedConfig;
      }
    } catch {
      routing = null;
    }
    const triggers = routing?.triggers ?? {};
    const tryModels: Array<ReturnType<typeof resolveModel>> = [model];
    if (routing) {
      const fallbackRefs = (routing.fallbacks ?? [])
        .slice()
        .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100))
        .map((entry) => entry.modelRowId)
        .filter((ref): ref is string => Boolean(ref) && ref !== model.modelRowId);
      for (const ref of fallbackRefs) {
        if (tryModels.length >= 4) break;
        try {
          tryModels.push(resolveModel(ref, user));
        } catch {
          // Fallback model disabled, unavailable or not permitted for this user: skip it.
        }
      }
    }

    const temperature = Number(getSetting('temperature', '0.7')) || 0.7;
    for (let index = 0; index < tryModels.length; index += 1) {
      const candidate = tryModels[index];
      activeModel = candidate;
      assistantText = '';
      const messages = buildPrompt(verified.id, candidate, promptText);
      try {
        for await (const chunk of streamCompletion(candidate.provider, {
          model: candidate.modelId,
          messages,
          maxOutput: candidate.maxOutput,
          temperature,
          signal: controller.signal,
        })) {
          assistantText += chunk;
          sendEvent('delta', { text: chunk });
        }
        failed = false;
        failureMessage = '';
        if (index > 0) {
          try {
            db.prepare(
              'INSERT INTO fallback_events (id, user_id, conversation_id, primary_model_id, used_model_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            ).run(newId('fev'), user.id, verified.id, model.modelRowId, candidate.modelRowId, failureReason, nowIso());
          } catch (logErr) {
            logError('chat.fallback_log', logErr instanceof Error ? logErr.message : String(logErr), null, user.id);
          }
        }
        break;
      } catch (err) {
        if (controller.signal.aborted && clientGone) {
          // Client pressed stop or disconnected: keep partial text, do not log as a failure.
          break;
        }
        failureMessage =
          err instanceof ProviderError ? err.message : err instanceof Error ? err.message : 'The AI provider request failed.';
        const status = err instanceof ProviderError ? err.status : undefined;
        failureReason =
          status === 429
            ? 'rate_limited'
            : status === 404 || status === 400
              ? 'model_unavailable'
              : /timeout|timed out|aborted/i.test(failureMessage)
                ? 'timeout'
                : 'provider_failure';
        const triggerName =
          failureReason === 'rate_limited'
            ? 'rateLimited'
            : failureReason === 'timeout'
              ? 'timeout'
              : failureReason === 'model_unavailable'
                ? 'modelUnavailable'
                : 'providerFailure';
        const allowed = triggers[triggerName] !== false;
        const hasNext = index + 1 < tryModels.length;
        if (!allowed || !hasNext) {
          failed = true;
          logError('chat.provider', failureMessage, { provider: candidate.providerName, model: candidate.modelId }, user.id);
          break;
        }
      }
    }

    const finalText = assistantText.trim();
    const finishedAt = nowIso();
    let assistantMessageId: string | null = null;
    const tokensIn = estimateTokens(promptText);
    const tokensOut = estimateTokens(assistantText);
    const pricing = db
      .prepare('SELECT input_price_per_million, output_price_per_million FROM ai_models WHERE id = ?')
      .get(activeModel.modelRowId) as { input_price_per_million: number | null; output_price_per_million: number | null } | undefined;
    let costMicros = 0;
    let costSource = 'unavailable';
    if (pricing && (pricing.input_price_per_million != null || pricing.output_price_per_million != null)) {
      costMicros = Math.round((Number(pricing.input_price_per_million ?? 0) * tokensIn) + (Number(pricing.output_price_per_million ?? 0) * tokensOut));
      costSource = 'estimated';
    }
    try {
      const finish = db.transaction(() => {
        if (finalText) {
          assistantMessageId = newId('msg');
          db.prepare(
            `INSERT INTO messages (id, conversation_id, role, content, model_ref, provider_id, status, error, tokens_in, tokens_out, created_at)
             VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, 0, ?, ?)`,
          ).run(
            assistantMessageId,
            verified.id,
            assistantText,
            activeModel.modelRowId,
            activeModel.providerId,
            failed ? 'error' : 'complete',
            failed ? failureMessage : null,
            tokensOut,
            finishedAt,
          );
        }
        db.prepare('UPDATE conversations SET updated_at = ?, last_message_at = ? WHERE id = ? AND owner_id = ?').run(
          finishedAt,
          finishedAt,
          verified.id,
          user.id,
        );
        db.prepare(
          `INSERT INTO usage_events (id, user_id, provider_id, model_ref, model_id, engine, conversation_id, kind, tokens_in, tokens_out, ok, error,
                                    token_source, cost_micros, cost_source, request_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'chat', ?, ?, ?, ?, 'estimated', ?, ?, ?, ?)`,
        ).run(
          newId('use'),
          user.id,
          activeModel.providerId,
          activeModel.modelRowId,
          activeModel.modelId,
          activeModel.providerScope === 'local' ? 'local' : 'cloud',
          verified.id,
          tokensIn,
          tokensOut,
          failed ? 0 : 1,
          failed ? failureMessage : null,
          costMicros,
          costSource,
          body.clientRequestId ?? null,
          finishedAt,
        );
      });
      finish();
    } catch (err) {
      logError('chat.persist', err instanceof Error ? err.message : String(err), null, user.id);
      sendEvent('error', { message: 'The reply could not be saved. Please retry.', code: 'persist_failed' });
      res.end();
      return;
    }

    let appliedFiles: string[] = [];
    const currentProjectId = ownedConversation(verified.id, user.id).project_id;
    if (!failed && finalText && currentProjectId) {
      try {
        let blocks = extractFileBlocks(assistantText).filter((block) => !isNovaInfrastructureDocument(block.content));
        if (blocks.length === 0) {
          const fallback = fallbackHtmlDocument(assistantText);
          if (fallback && !isNovaInfrastructureDocument(fallback.content)) blocks = [fallback];
        }
        if (blocks.length > 0) {
          // A project auto-created for this reply starts empty so stale template files do not linger.
          if (autoCreatedProjectId === currentProjectId) {
            db.prepare('DELETE FROM project_files WHERE project_id = ?').run(currentProjectId);
          }
          appliedFiles = applyFileBlocks(currentProjectId, blocks);
        }
      } catch (err) {
        logError('chat.apply_files', err instanceof Error ? err.message : String(err), null, user.id);
      }
    }

    if (appliedFiles.length > 0) sendEvent('files', { applied: appliedFiles, projectId: currentProjectId });

    if (failed) {
      sendEvent('error', { message: failureMessage, code: 'provider_error', retryable: true });
    } else {
      sendEvent('done', {
        conversationId: verified.id,
        messageId: assistantMessageId,
        projectId: currentProjectId,
        stopped: clientGone,
        appliedFiles,
      });
    }
    res.end();
  }),
);

chatRouter.get(
  '/usage/summary',
  asyncRoute(async (req, res) => {
    const isAdmin = req.user!.role === 'owner' || req.user!.role === 'admin';
    const scope = isAdmin ? '' : 'AND user_id = ?';
    const params = isAdmin ? [] : [req.user!.id];
    const rows = db
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS requests,
                COALESCE(SUM(tokens_in), 0) AS tokens_in, COALESCE(SUM(tokens_out), 0) AS tokens_out,
                COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS failures
         FROM usage_events WHERE created_at >= ? ${scope}
         GROUP BY day ORDER BY day DESC LIMIT 30`,
      )
      .all(new Date(Date.now() - 30 * 86400000).toISOString(), ...params);
    res.json({ days: rows, limits: { maxUploadBytes: LIMITS.maxUploadBytes } });
  }),
);
