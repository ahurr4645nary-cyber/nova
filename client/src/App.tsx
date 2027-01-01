import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, ApiError } from './api';
import { AdminPanel } from './AdminPanel';
import { AuthScreen } from './AuthScreen';
import { ChatPanel } from './ChatPanel';
import type { ModelAvailability } from './types';
import { I18nProvider, readStoredLocale, useI18n, type Locale } from './i18n';
import { ProjectsPanel } from './ProjectsPanel';
import { SettingsPanel } from './SettingsPanel';
import { Workspace } from './Workspace';
import type { BootPayload, Conversation, ModelInfo, Project, User } from './types';
import { ConfirmButton, Icon, Spinner, ToastProvider, relativeTime, useToast } from './ui';

type View = 'chat' | 'projects' | 'workspace' | 'settings' | 'admin';

function readTheme(): 'dark' | 'light' {
  const stored = localStorage.getItem('nova.theme');
  return stored === 'light' ? 'light' : 'dark';
}

function applyTheme(theme: 'dark' | 'light') {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('nova.theme', theme);
}

export function App() {
  const [boot, setBoot] = useState<BootPayload | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [locale, setLocale] = useState<Locale>(() => readStoredLocale());

  const loadBoot = useCallback(async () => {
    try {
      const data = await api.get<BootPayload>('/auth/me');
      setBoot(data);
      setBootError(null);
      if (data.user) {
        setLocale(data.user.locale);
        applyTheme(data.user.theme);
      } else {
        applyTheme(readTheme());
      }
    } catch (err) {
      setBootError(err instanceof ApiError ? err.message : 'Unable to reach the server');
    }
  }, []);

  useEffect(() => {
    void loadBoot();
  }, [loadBoot]);

  // When any API call reports a lost session (expired or server storage reset), reload the
  // boot payload so the UI returns to sign-in instead of failing with stale user state.
  useEffect(() => {
    const onUnauthorized = () => void loadBoot();
    window.addEventListener('nova:unauthorized', onUnauthorized);
    return () => window.removeEventListener('nova:unauthorized', onUnauthorized);
  }, [loadBoot]);

  // Branding: the admin-managed platform name drives the document title and metadata.
  // This is presentation only — routes, preview URLs and OAuth callback paths are never derived from it.
  const platformName = boot?.settings.platformName ?? '';
  useEffect(() => {
    if (!platformName) return;
    document.title = platformName;
    const meta = (attr: 'name' | 'property', key: string, content: string) => {
      let tag = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`);
      if (!tag) {
        tag = document.createElement('meta');
        tag.setAttribute(attr, key);
        document.head.appendChild(tag);
      }
      tag.setAttribute('content', content);
    };
    meta('name', 'description', `${platformName} — AI-powered full-stack application development workspace.`);
    meta('name', 'application-name', platformName);
    meta('property', 'og:title', platformName);
  }, [platformName]);

  const changeLocale = useCallback((next: Locale) => {
    setLocale(next);
  }, []);

  const changeTheme = useCallback((theme: 'dark' | 'light') => {
    applyTheme(theme);
  }, []);

  if (bootError) {
    return (
      <div className="boot-screen">
        <div className="boot-card">
          <Icon name="alert" size={22} />
          <h1>Connection problem</h1>
          <p className="muted">{bootError}</p>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void loadBoot()}>
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (!boot) {
    return (
      <div className="boot-screen">
        <Spinner size={22} />
      </div>
    );
  }

  return (
    <I18nProvider initial={locale}>
      <ToastProvider>
        {boot.user ? (
          <Root
            boot={boot}
            locale={locale}
            onLocale={changeLocale}
            onTheme={changeTheme}
            onBootReload={loadBoot}
            onUser={(user) => setBoot({ ...boot, user })}
          />
        ) : (
          <AuthScreen boot={boot} onAuthed={() => void loadBoot()} />
        )}
      </ToastProvider>
    </I18nProvider>
  );
}

interface RootProps {
  boot: BootPayload;
  locale: Locale;
  onLocale: (locale: Locale) => void;
  onTheme: (theme: 'dark' | 'light') => void;
  onBootReload: () => Promise<void>;
  onUser: (user: User) => void;
}

function Root({ boot, locale, onLocale, onTheme, onBootReload, onUser }: RootProps) {
  const { t, setLocale } = useI18n();
  const toast = useToast();

  const [view, setView] = useState<View>('chat');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectTotal, setProjectTotal] = useState(0);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [workspaceToken, setWorkspaceToken] = useState(0);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelsState, setModelsState] = useState<ModelAvailability | null>(null);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [modelRef, setModelRef] = useState<string | null>(null);
  const [chatProjectId, setChatProjectId] = useState<string | null>(null);

  const user = boot.user;
  if (!user) return null;
  const isAdmin = user.role === 'owner' || user.role === 'admin';

  const loadConversations = useCallback(async () => {
    try {
      const data = await api.get<{ conversations: Conversation[]; total: number }>('/conversations?limit=60');
      setConversations(data.conversations);
    } catch {
      /* sidebar refresh is non-critical */
    }
  }, []);

  const loadProjects = useCallback(async () => {
    setProjectsLoading(true);
    try {
      const data = await api.get<{ projects: Project[]; total: number }>('/projects?limit=60');
      setProjects(data.projects);
      setProjectTotal(data.total);
      setActiveProjectId((current) => current ?? data.projects[0]?.id ?? null);
    } catch {
      /* keep the previous list */
    } finally {
      setProjectsLoading(false);
    }
  }, []);

  const loadModels = useCallback(async () => {
    try {
      const data = await api.get<{ models: ModelInfo[]; state?: ModelAvailability }>('/models');
      setModels(data.models);
      setModelsState(data.state ?? null);
      setModelsError(null);
      setModelRef((current) => current ?? data.models.find((model) => model.isDefault)?.ref ?? data.models[0]?.ref ?? null);
    } catch (err) {
      // A failed request is NOT an empty configuration. Keeping the two apart is
      // what previously made a broken model list look like a disabled model.
      setModels([]);
      setModelsState(null);
      setModelsError(err instanceof Error ? err.message : t('chat.modelsFailed'));
    }
  }, [t]);

  useEffect(() => {
    void loadConversations();
    void loadProjects();
    void loadModels();
  }, [loadConversations, loadProjects, loadModels]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const oauth = params.get('oauth');
    if (!oauth) return;
    if (oauth === 'success') toast.push(t('auth.oauthSuccess'), 'success');
    if (oauth === 'denied') toast.push(t('auth.oauthDenied'), 'error');
    if (oauth === 'error') toast.push(params.get('message') ?? t('auth.oauthFailed'), 'error');
    params.delete('oauth');
    params.delete('message');
    const next = `${window.location.pathname}${params.toString() ? `?${params}` : ''}`;
    window.history.replaceState({}, '', next);
    void onBootReload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const signOut = async () => {
    try {
      await api.post('/auth/logout');
    } catch {
      /* sign out locally regardless */
    }
    window.location.href = '/';
  };

  const openProject = (projectId: string) => {
    setActiveProjectId(projectId);
    setWorkspaceToken((token) => token + 1);
    setView('workspace');
    setSidebarOpen(false);
  };

  const renameConversation = async (conversation: Conversation) => {
    const title = window.prompt(t('chat.rename'), conversation.title);
    if (!title?.trim()) return;
    try {
      await api.patch(`/conversations/${conversation.id}`, { title: title.trim() });
      await loadConversations();
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    }
  };

  const deleteConversation = async (conversation: Conversation) => {
    try {
      await api.del(`/conversations/${conversation.id}`);
      if (conversationId === conversation.id) setConversationId(null);
      await loadConversations();
      toast.push(t('chat.deleted'), 'success');
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    }
  };

  const navItems = useMemo(
    () =>
      [
        { id: 'chat' as View, icon: 'chat', label: t('nav.chat') },
        { id: 'projects' as View, icon: 'folder', label: t('nav.projects') },
        { id: 'workspace' as View, icon: 'code', label: t('nav.workspace') },
        { id: 'settings' as View, icon: 'settings', label: t('nav.settings') },
        ...(isAdmin ? [{ id: 'admin' as View, icon: 'shield', label: t('nav.admin') }] : []),
      ],
    [isAdmin, t],
  );

  return (
    <div className={`app-shell${sidebarOpen ? ' sidebar-open' : ''}`}>
      <aside className="sidebar">
        <div className="brand">
          {boot.settings.logoUrl ? (
            <img className="brand-logo" src={boot.settings.logoUrl} alt="" />
          ) : (
            <span className="brand-mark">N</span>
          )}
          <div className="brand-text">
            <strong>{boot.settings.platformName}</strong>
            <small className="muted">{t('app.tagline')}</small>
          </div>
        </div>

        <button
          type="button"
          className="btn btn-primary new-chat"
          onClick={() => {
            setConversationId(null);
            setView('chat');
            setSidebarOpen(false);
          }}
        >
          <Icon name="plus" size={15} /> {t('chat.new')}
        </button>

        <nav className="nav">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`nav-item${view === item.id ? ' active' : ''}`}
              onClick={() => {
                setView(item.id);
                setSidebarOpen(false);
              }}
            >
              <Icon name={item.icon} size={16} />
              {item.label}
            </button>
          ))}
        </nav>

        <div className="sidebar-section">
          <span className="sidebar-label">{t('chat.recent')}</span>
          <ul className="conversation-list">
            {conversations.map((conversation) => (
              <li key={conversation.id} className={conversation.id === conversationId && view === 'chat' ? 'active' : ''}>
                <button
                  type="button"
                  className="conversation-row"
                  onClick={() => {
                    setConversationId(conversation.id);
                    setView('chat');
                    setSidebarOpen(false);
                  }}
                >
                  <Icon name="chat" size={13} />
                  <span className="conversation-title">{conversation.title}</span>
                  <small className="muted">{relativeTime(conversation.last_message_at ?? conversation.updated_at, locale)}</small>
                </button>
                <span className="conversation-actions">
                  <button type="button" className="icon-btn sm" aria-label={t('chat.rename')} onClick={() => void renameConversation(conversation)}>
                    <Icon name="edit" size={12} />
                  </button>
                  <ConfirmButton
                    className="icon-btn sm"
                    label={t('common.delete')}
                    confirmLabel={t('chat.confirmDelete')}
                    onConfirm={() => void deleteConversation(conversation)}
                  >
                    <Icon name="trash" size={12} />
                  </ConfirmButton>
                </span>
              </li>
            ))}
            {conversations.length === 0 ? <li className="files-empty">{t('chat.noConversations')}</li> : null}
          </ul>
        </div>

        <div className="sidebar-footer">
          <span className="avatar">{user.avatar_url ? <img src={user.avatar_url} alt="" /> : user.username.slice(0, 1).toUpperCase()}</span>
          <div className="sidebar-user">
            <strong>{user.username}</strong>
            <small className="muted">{t(`common.${user.role}`)}</small>
          </div>
          <button type="button" className="icon-btn" aria-label={t('common.signOut')} title={t('common.signOut')} onClick={() => void signOut()}>
            <Icon name="logout" size={15} />
          </button>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <button
            type="button"
            className="icon-btn menu-btn"
            aria-label={t('nav.menu')}
            onClick={() => setSidebarOpen((open) => !open)}
          >
            <Icon name="menu" size={18} />
          </button>
          <h1 className="topbar-title">{t(`nav.${view}`)}</h1>
          <div className="topbar-right">
            <div className="segmented compact">
              <button type="button" className={locale === 'en' ? 'active' : ''} onClick={() => void switchLocale('en')}>
                EN
              </button>
              <button type="button" className={locale === 'ar' ? 'active' : ''} onClick={() => void switchLocale('ar')}>
                AR
              </button>
            </div>
          </div>
        </header>

        {view === 'chat' ? (
          <ChatPanel
            conversationId={conversationId}
            onConversationId={setConversationId}
            onRefreshConversations={() => void loadConversations()}
            models={models}
            modelsState={modelsState}
            modelsError={modelsError}
            modelRef={modelRef}
            onModelRef={setModelRef}
            projects={projects}
            projectId={chatProjectId}
            onProjectId={setChatProjectId}
            onOpenWorkspace={openProject}
            maxUploadMb={boot.settings.maxUploadMb}
          />
        ) : null}

        {view === 'projects' ? (
          <ProjectsPanel
            projects={projects}
            total={projectTotal}
            loading={projectsLoading}
            onRefresh={() => void loadProjects()}
            onOpen={openProject}
            selectedId={activeProjectId}
          />
        ) : null}

        {view === 'workspace' ? (
          <Workspace
            projectId={activeProjectId}
            projects={projects}
            onProjectChange={(id) => {
              setActiveProjectId(id);
              setWorkspaceToken((token) => token + 1);
            }}
            refreshToken={workspaceToken}
          />
        ) : null}

        {view === 'settings' ? (
          <SettingsPanel
            user={user}
            boot={boot}
            onUserUpdated={onUser}
            onLocale={(next) => {
              setLocale(next);
              onLocale(next);
            }}
            onTheme={onTheme}
            onSignOut={() => void signOut()}
          />
        ) : null}

        {view === 'admin' && isAdmin ? <AdminPanel me={user} onSettingsSaved={() => void onBootReload()} /> : null}
      </main>

      {sidebarOpen ? <button type="button" className="sidebar-scrim" aria-label={t('common.close')} onClick={() => setSidebarOpen(false)} /> : null}
    </div>
  );

  async function switchLocale(next: Locale) {
    setLocale(next);
    onLocale(next);
    try {
      const data = await api.patch<{ user: User }>('/auth/profile', { locale: next });
      onUser(data.user);
    } catch {
      /* locale still applies locally */
    }
  }
}
