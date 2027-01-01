import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { api, ApiError, formatBytes, newRequestId, sendChatMessage } from './api';
import { useI18n } from './i18n';
import type { ChatMessage, Conversation, ModelAvailability, ModelInfo, Project, Upload } from './types';
import { EmptyState, Icon, Markdown, Spinner, relativeTime, useToast } from './ui';

interface Props {
  conversationId: string | null;
  onConversationId: (id: string) => void;
  onRefreshConversations: () => void;
  models: ModelInfo[];
  modelsState: ModelAvailability | null;
  modelsError: string | null;
  modelRef: string | null;
  onModelRef: (ref: string) => void;
  projects: Project[];
  projectId: string | null;
  onProjectId: (id: string | null) => void;
  onOpenWorkspace: (projectId: string) => void;
  maxUploadMb: number;
}

interface StreamError {
  message: string;
  code?: string;
  retryable?: boolean;
}

type SpeechRecognitionLike = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  start: () => void;
  stop: () => void;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
};

function speechCtor(): (new () => SpeechRecognitionLike) | null {
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function ChatPanel({
  conversationId,
  onConversationId,
  onRefreshConversations,
  models,
  modelsState,
  modelsError,
  modelRef,
  onModelRef,
  projects,
  projectId,
  onProjectId,
  onOpenWorkspace,
  maxUploadMb,
}: Props) {
  const { t, locale } = useI18n();
  const toast = useToast();

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [streamText, setStreamText] = useState('');
  const [streamError, setStreamError] = useState<StreamError | null>(null);
  const [attachments, setAttachments] = useState<Upload[]>([]);
  const [uploading, setUploading] = useState(false);
  const [listening, setListening] = useState(false);
  const [appliedFiles, setAppliedFiles] = useState<string[]>([]);
  const [lastFailed, setLastFailed] = useState<{ content: string; attachmentIds: string[]; requestId: string } | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const conversationIdRef = useRef<string | null>(conversationId);

  conversationIdRef.current = conversationId;

  const activeModel = useMemo(
    () => models.find((model) => model.ref === modelRef) ?? models.find((model) => model.isDefault) ?? models[0] ?? null,
    [models, modelRef],
  );

  const loadMessages = useCallback(
    async (id: string) => {
      setLoading(true);
      setLoadError(null);
      try {
        const data = await api.get<{ conversation: Conversation; messages: ChatMessage[] }>(`/conversations/${id}`);
        if (conversationIdRef.current !== id) return;
        setConversation(data.conversation);
        setMessages(data.messages);
        if (data.conversation.model_ref) onModelRef(data.conversation.model_ref);
        if (data.conversation.project_id) onProjectId(data.conversation.project_id);
      } catch (err) {
        if (conversationIdRef.current !== id) return;
        setLoadError(err instanceof ApiError ? err.message : t('chat.conversationFailed'));
      } finally {
        if (conversationIdRef.current === id) setLoading(false);
      }
    },
    [onModelRef, onProjectId, t],
  );

  useEffect(() => {
    if (!conversationId) {
      setMessages([]);
      setConversation(null);
      setLoadError(null);
      return;
    }
    void loadMessages(conversationId);
  }, [conversationId, loadMessages]);

  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }, [messages, streamText, sending]);

  const uploadFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (files.length === 0) return;
    const limitBytes = maxUploadMb * 1024 * 1024;
    const tooLarge = files.filter((file) => file.size > limitBytes);
    if (tooLarge.length > 0) {
      toast.push(`${t('chat.messageTooLarge')} (${maxUploadMb} MB)`, 'error');
      return;
    }
    const form = new FormData();
    for (const file of files.slice(0, 8)) form.append('files', file);
    setUploading(true);
    try {
      const data = await api.upload<{ uploads: Upload[] }>('/uploads', form);
      setAttachments((current) => [...current, ...data.uploads].slice(0, 8));
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    } finally {
      setUploading(false);
    }
  };

  const removeAttachment = async (upload: Upload) => {
    setAttachments((current) => current.filter((item) => item.id !== upload.id));
    try {
      await api.del(`/uploads/${upload.id}`);
    } catch {
      /* the file simply stays in the library */
    }
  };

  const toggleVoice = () => {
    if (listening) {
      recognitionRef.current?.stop();
      setListening(false);
      return;
    }
    const Ctor = speechCtor();
    if (!Ctor) {
      toast.push(t('chat.voiceUnsupported'), 'error');
      return;
    }
    const recognition = new Ctor();
    recognition.lang = locale === 'ar' ? 'ar-EG' : 'en-US';
    recognition.interimResults = false;
    recognition.continuous = false;
    recognition.onresult = (event) => {
      let transcript = '';
      for (let i = 0; i < event.results.length; i += 1) {
        transcript += event.results[i][0]?.transcript ?? '';
      }
      if (transcript.trim()) {
        setInput((current) => `${current}${current ? ' ' : ''}${transcript.trim()}`);
      }
    };
    recognition.onerror = (event) => {
      setListening(false);
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        toast.push(t('chat.voiceDenied'), 'error');
      } else if (event.error === 'not-supported') {
        toast.push(t('chat.voiceUnsupported'), 'error');
      }
    };
    recognition.onend = () => setListening(false);
    recognitionRef.current = recognition;
    try {
      recognition.start();
      setListening(true);
    } catch {
      setListening(false);
      toast.push(t('chat.voiceUnsupported'), 'error');
    }
  };

  const runStream = async (content: string, attachmentIds: string[], options: { retry?: boolean; requestId?: string } = {}) => {
    // A safe retry reuses the original client request id so the server reuses the stored
    // user message instead of inserting a duplicate.
    const requestId = options.requestId ?? newRequestId();
    const currentConversation = conversationIdRef.current;
    const tempId = `temp-${requestId}`;
    const optimistic: ChatMessage = {
      id: tempId,
      conversation_id: currentConversation ?? '',
      role: 'user',
      content,
      model_ref: activeModel?.ref ?? null,
      status: 'complete',
      error: null,
      created_at: new Date().toISOString(),
    };

    setSending(true);
    setStreamError(null);
    setStreamText('');
    setAppliedFiles([]);
    if (!options.retry) setMessages((current) => [...current, optimistic]);

    const controller = new AbortController();
    abortRef.current = controller;
    let streamedConversationId = currentConversation ?? '';
    let streamedProjectId = projectId ?? null;
    let failure: StreamError | null = null;

    try {
      await sendChatMessage(
        {
          conversationId: currentConversation,
          projectId: projectId ?? null,
          modelRef: activeModel?.ref ?? null,
          content,
          clientRequestId: requestId,
          retry: options.retry,
          attachments: attachmentIds.map((uploadId) => ({ uploadId })),
        },
        {
          onStart: (data) => {
            streamedConversationId = data.conversationId;
            if (!currentConversation && data.conversationId) {
              onConversationId(data.conversationId);
              conversationIdRef.current = data.conversationId;
            }
            if (data.projectId && data.projectId !== projectId) {
              streamedProjectId = data.projectId;
              onProjectId(data.projectId);
            }
            setMessages((current) =>
              current.map((message) =>
                message.id === tempId
                  ? { ...message, id: data.userMessageId || message.id, conversation_id: data.conversationId }
                  : message,
              ),
            );
          },
          onDelta: (text) => setStreamText((current) => current + text),
          onFiles: (applied, filesProjectId) => {
            if (applied.length > 0) {
              setAppliedFiles(applied);
              if (filesProjectId) streamedProjectId = filesProjectId;
              const targetProjectId = filesProjectId || streamedProjectId || projectId;
              if (targetProjectId) onOpenWorkspace(targetProjectId);
            }
          },
          onError: (data) => {
            failure = data;
            setStreamError(data);
          },
          onDone: () => undefined,
        },
        controller.signal,
      );
    } catch (err) {
      failure = {
        message: err instanceof ApiError ? err.message : t('common.error'),
        code: err instanceof ApiError ? err.code : 'unknown',
        retryable: true,
      };
      setStreamError(failure);
    } finally {
      abortRef.current = null;
      setSending(false);
      setStreamText('');
      setLastFailed(failure ? { content, attachmentIds, requestId } : null);
      const targetId = streamedConversationId || conversationIdRef.current;
      if (targetId) {
        await loadMessages(targetId);
      }
      onRefreshConversations();
      if (streamedProjectId && streamedProjectId !== projectId) {
        setAppliedFiles([]);
      }
      if (failure) toast.push(failure.message, 'error');
    }
  };

  const send = async () => {
    const content = input.trim();
    if (sending) return;
    if (!content && attachments.length === 0) return;
    if (models.length === 0) {
      toast.push(modelsError ?? modelsState?.detail ?? t('chat.noModels'), 'error');
      return;
    }
    const attachmentIds = attachments.map((item) => item.id);
    setInput('');
    setAttachments([]);
    await runStream(content || t('chat.attachments'), attachmentIds);
    textareaRef.current?.focus();
  };

  const stop = () => {
    abortRef.current?.abort();
    setSending(false);
    setStreamText('');
  };

  const retryLast = async () => {
    if (!lastFailed || sending) return;
    setLastFailed(null);
    await runStream(lastFailed.content, lastFailed.attachmentIds, { retry: true, requestId: lastFailed.requestId });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void send();
    }
  };

  const editInComposer = (content: string) => {
    setInput(content);
    textareaRef.current?.focus();
  };

  const suggestions = ['chat.suggestion1', 'chat.suggestion2', 'chat.suggestion3', 'chat.suggestion4'] as const;

  return (
    <div className="chat-panel">
      <div className="chat-scroll" ref={scrollRef}>
        {loading ? (
          <div className="chat-loading">
            <Spinner size={18} /> {t('common.loading')}
          </div>
        ) : null}

        {loadError ? (
          <div className="notice notice-error chat-notice">
            {loadError}
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => conversationId && void loadMessages(conversationId)}>
              {t('common.retry')}
            </button>
          </div>
        ) : null}

        {!loading && !loadError && messages.length === 0 ? (
          <div className="chat-empty">
            <EmptyState
              icon="sparkles"
              title={t('chat.emptyTitle')}
              text={t('chat.emptyText')}
              action={
                <div className="suggestion-grid">
                  {suggestions.map((key) => (
                    <button key={key} type="button" className="suggestion" onClick={() => setInput(t(key))}>
                      <Icon name="sparkles" size={14} />
                      <span>{t(key)}</span>
                    </button>
                  ))}
                </div>
              }
            />
            {models.length === 0 ? (
              <div className={`notice chat-notice ${modelsError ? 'notice-error' : 'notice-warn'}`}>
                <strong>{modelsError ? t('chat.modelsFailed') : modelsState?.detail ?? t('chat.noModels')}</strong>
                <span>{modelsError ? `${t('chat.modelsFailedHint')} (${modelsError})` : t('chat.noModelsHint')}</span>
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="message-list">
          {messages.map((message) => {
            const isUser = message.role === 'user';
            return (
              <article key={message.id} className={`message ${isUser ? 'message-user' : 'message-assistant'}`}>
                <div className="message-avatar" aria-hidden="true">
                  {isUser ? <Icon name="users" size={14} /> : <Icon name="sparkles" size={14} />}
                </div>
                <div className="message-body">
                  <header className="message-meta">
                    <span className="message-role">{isUser ? t('common.user') : 'NOVA'}</span>
                    <time dateTime={message.created_at}>{relativeTime(message.created_at, locale)}</time>
                    {message.model_ref && !isUser ? <span className="message-model">{message.model_ref}</span> : null}
                  </header>
                  {isUser ? (
                    <p className="message-text user-text">{message.content}</p>
                  ) : (
                    <Markdown text={message.content} />
                  )}
                  <div className="message-actions">
                    <button
                      type="button"
                      className="icon-btn sm"
                      title={t('common.copy')}
                      aria-label={t('common.copy')}
                      onClick={() => {
                        void navigator.clipboard
                          .writeText(message.content)
                          .then(() => toast.push(t('common.copied'), 'success'))
                          .catch(() => toast.push(t('common.error'), 'error'));
                      }}
                    >
                      <Icon name="copy" size={14} />
                    </button>
                    {isUser ? (
                      <button
                        type="button"
                        className="icon-btn sm"
                        title={t('common.edit')}
                        aria-label={t('common.edit')}
                        onClick={() => editInComposer(message.content)}
                      >
                        <Icon name="edit" size={14} />
                      </button>
                    ) : null}
                  </div>
                </div>
              </article>
            );
          })}

          {sending ? (
            <article className="message message-assistant">
              <div className="message-avatar" aria-hidden="true">
                <Icon name="sparkles" size={14} />
              </div>
              <div className="message-body">
                <header className="message-meta">
                  <span className="message-role">NOVA</span>
                  {activeModel ? <span className="message-model">{activeModel.displayName}</span> : null}
                </header>
                {streamText ? (
                  <Markdown text={streamText} />
                ) : (
                  <p className="thinking">
                    <span className="dot" />
                    <span className="dot" />
                    <span className="dot" />
                    {t('chat.thinking')}
                  </p>
                )}
              </div>
            </article>
          ) : null}
        </div>

        {appliedFiles.length > 0 ? (
          <div className="applied-files">
            <Icon name="file" size={14} />
            <span>{t('chat.filesApplied')}:</span>
            {appliedFiles.map((file) => (
              <code key={file}>{file}</code>
            ))}
            {projectId ? (
              <button type="button" className="link-btn" onClick={() => onOpenWorkspace(projectId)}>
                {t('workspace.preview')}
              </button>
            ) : null}
          </div>
        ) : null}

        {streamError ? (
          <div className="notice notice-error chat-notice">
            <span>{streamError.message}</span>
            {lastFailed ? (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void retryLast()}>
                {t('common.retry')}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="composer">
        {attachments.length > 0 ? (
          <div className="attachment-row">
            {attachments.map((upload) => (
              <span key={upload.id} className="attachment-chip">
                <Icon name={upload.kind === 'image' ? 'image' : upload.kind === 'video' ? 'video' : 'file'} size={13} />
                <span className="attachment-name">{upload.filename}</span>
                <small>{formatBytes(upload.size)}</small>
                <button type="button" className="chip-x" onClick={() => void removeAttachment(upload)} aria-label={t('common.remove')}>
                  <Icon name="x" size={12} />
                </button>
              </span>
            ))}
          </div>
        ) : null}

        <div className="composer-box">
          <textarea
            ref={textareaRef}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder={t('chat.placeholder')}
            rows={1}
            aria-label={t('chat.placeholder')}
          />
          <div className="composer-tools">
            <div className="composer-left">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                onChange={(event) => void uploadFiles(event)}
                accept="image/*,video/*,.pdf,.txt,.md,.json,.zip,.js,.jsx,.ts,.tsx,.css,.html,.py,.sql,.yml,.yaml,.csv,.log"
              />
              <button
                type="button"
                className="icon-btn"
                title={t('chat.attachFile')}
                aria-label={t('chat.attachFile')}
                onClick={() => fileInputRef.current?.click()}
                disabled={uploading || sending}
              >
                {uploading ? <Spinner size={15} /> : <Icon name="paperclip" size={17} />}
              </button>
              <button
                type="button"
                className={`icon-btn${listening ? ' active' : ''}`}
                title={listening ? t('chat.voiceListening') : t('chat.voice')}
                aria-label={t('chat.voice')}
                aria-pressed={listening}
                onClick={toggleVoice}
                disabled={sending}
              >
                <Icon name="mic" size={17} />
              </button>
              <label className="select-wrap">
                <Icon name="folder" size={14} />
                <select
                  aria-label={t('chat.projectAttached')}
                  value={projectId ?? ''}
                  onChange={(event) => onProjectId(event.target.value || null)}
                  disabled={sending}
                >
                  <option value="">{t('chat.noProject')}</option>
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="composer-right">
              <label className="select-wrap model-select">
                <Icon name="sparkles" size={14} />
                <select
                  aria-label={t('chat.model')}
                  value={activeModel?.ref ?? ''}
                  onChange={(event) => onModelRef(event.target.value)}
                  disabled={sending || models.length === 0}
                >
                  {models.length === 0 ? <option value="">{t('chat.selectModel')}</option> : null}
                  {models.map((model) => (
                    <option key={model.ref} value={model.ref}>
                      {model.displayName} · {model.provider}
                    </option>
                  ))}
                </select>
              </label>
              {sending ? (
                <button type="button" className="send-btn stop" onClick={stop} aria-label={t('chat.stop')} title={t('chat.stop')}>
                  <Icon name="stop" size={16} />
                </button>
              ) : (
                <button
                  type="button"
                  className="send-btn"
                  onClick={() => void send()}
                  disabled={(!input.trim() && attachments.length === 0) || models.length === 0}
                  aria-label={t('common.send')}
                  title={t('common.send')}
                >
                  <Icon name="send" size={17} className="flip-rtl" />
                </button>
              )}
            </div>
          </div>
        </div>
        <p className="composer-hint">
          {listening ? t('chat.voiceListening') : t('chat.sendHint')}
          {conversation?.title && conversation.title !== 'New conversation' ? <span className="composer-context"> · {conversation.title}</span> : null}
        </p>
      </div>
    </div>
  );
}
