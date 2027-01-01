import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { useI18n } from './i18n';
import type { User } from './types';
import { ConfirmButton, Icon, Modal, Spinner, Switch, relativeTime, useToast } from './ui';
import { EvalPanel, InfrastructurePanel, LocalAiAccessPanel, PermissionsPanel, RoutingPanel, UsagePanel } from './AdminExtras';

interface Provider {
  id: string;
  kind: 'openai' | 'openai_compatible' | 'anthropic' | 'gemini';
  scope?: 'shared' | 'local' | 'cloud';
  audience?: 'all' | 'admins' | 'invited';
  name: string;
  baseUrl: string | null;
  enabled: boolean;
  hasKey: boolean;
  maskedKey: string | null;
  createdAt: string;
  last_test_ok?: number | boolean | null;
  last_test_at?: string | null;
  last_test_error?: string | null;
  activation?: {
    providerEnabled: boolean;
    modelCount: number;
    enabledModels: number;
    keyUsable: boolean;
    availableForChat: boolean;
    reasons: string[];
  };
}

interface ModelRow {
  id: string;
  provider_id: string;
  model_id: string;
  display_name: string;
  enabled: number | boolean;
  context_window: number;
  max_output: number;
  is_default: number | boolean;
  provider_name: string;
  provider_enabled?: number | boolean;
  has_key?: boolean;
  available?: boolean;
  blocked_by?: string | null;
}

interface AdminSettings {
  platformName: string;
  logoUrl: string;
  defaultTheme: 'dark' | 'light';
  registrationEnabled: boolean;
  systemPrompt: string;
  temperature: number;
  maxUploadMb: number;
}

interface Overview {
  stats: Record<string, number>;
  providers: Provider[];
  models: ModelRow[];
  settings: AdminSettings;
  integrations: { oauth: Record<string, { configured: boolean; label: string }>; githubConnect: boolean };
  limits: Record<string, unknown>;
  usage: Array<{ day: string; requests: number; tokens_in: number; tokens_out: number; failures: number }>;
}

interface AdminUser extends User {
  projects: number;
  conversations: number;
}

interface LogRow {
  id: string;
  scope: string;
  message: string;
  detail: string | null;
  user_id: string | null;
  created_at: string;
}

type Tab = 'overview' | 'providers' | 'models' | 'users' | 'permissions' | 'localAi' | 'routing' | 'eval' | 'usageCosts' | 'infrastructure' | 'settings' | 'logs';

const KINDS: Provider['kind'][] = ['openai', 'openai_compatible', 'anthropic', 'gemini'];

export function AdminPanel({ me, onSettingsSaved }: { me: User; onSettingsSaved?: () => void }) {
  const { t, locale } = useI18n();
  const toast = useToast();

  const [tab, setTab] = useState<Tab>('overview');
  const [overview, setOverview] = useState<Overview | null>(null);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [logs, setLogs] = useState<LogRow[]>([]);
  const [status, setStatus] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadRef = useRef<(() => Promise<void>) | null>(null);
  const autoRetry = useRef(0);
  const [saving, setSaving] = useState(false);

  const [providerModal, setProviderModal] = useState(false);
  const [editing, setEditing] = useState<Provider | null>(null);
  const [kind, setKind] = useState<Provider['kind']>('openai');
  const [scope, setScope] = useState<'shared' | 'local' | 'cloud'>('shared');
  const [audience, setAudience] = useState<'all' | 'admins' | 'invited'>('all');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [testing, setTesting] = useState<string | null>(null);

  const [modelProvider, setModelProvider] = useState<Provider | null>(null);
  const [modelId, setModelId] = useState('');
  const [modelName, setModelName] = useState('');

  const [settings, setSettings] = useState<AdminSettings | null>(null);
  const [userQuery, setUserQuery] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api.get<Overview>('/admin/overview');
      setOverview(data);
      setSettings(data.settings);
      setLoadError(null);
      autoRetry.current = 0;
    } catch (err) {
      const message = err instanceof ApiError ? err.message : t('common.error');
      setLoadError(message);
      toast.push(message, 'error');
      // First open after a container wake-up can hit a transient 5xx/network failure.
      // Retry automatically once instead of leaving the Overview/Settings blank until Refresh.
      const transient = !(err instanceof ApiError) || err.status >= 500 || err.status === 408 || err.status === 429;
      if (transient && autoRetry.current < 1) {
        autoRetry.current += 1;
        window.setTimeout(() => void loadRef.current?.(), 700);
      }
    } finally {
      setLoading(false);
    }
  }, [t, toast]);

  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  const loadUsers = useCallback(
    async (query: string) => {
      try {
        const data = await api.get<{ users: AdminUser[] }>(`/admin/users?limit=50${query ? `&q=${encodeURIComponent(query)}` : ''}`);
        setUsers(data.users);
      } catch (err) {
        toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
      }
    },
    [t, toast],
  );

  const loadLogs = useCallback(async () => {
    try {
      const data = await api.get<{ logs: LogRow[] }>('/admin/logs?limit=60');
      setLogs(data.logs);
      const info = await api.get<Record<string, unknown>>('/admin/status');
      setStatus(info);
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    }
  }, [t, toast]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (tab === 'users') void loadUsers(userQuery);
  }, [tab, loadUsers, userQuery]);

  useEffect(() => {
    if (tab === 'logs') void loadLogs();
  }, [tab, loadLogs]);

  const openProviderModal = (provider: Provider | null) => {
    setEditing(provider);
    setKind(provider?.kind ?? 'openai');
    setScope(provider?.scope ?? 'shared');
    setAudience(provider?.audience ?? 'all');
    setName(provider?.name ?? '');
    setBaseUrl(provider?.baseUrl ?? '');
    setApiKey('');
    setProviderModal(true);
  };

  const saveProvider = async () => {
    if (!name.trim()) return;
    setSaving(true);
    try {
      const body = { kind, scope, audience, name: name.trim(), baseUrl: baseUrl.trim() || null, ...(apiKey ? { apiKey: apiKey.trim() } : {}) };
      if (editing) await api.patch(`/admin/providers/${editing.id}`, body);
      else await api.post('/admin/providers', body);
      setProviderModal(false);
      await load();
      toast.push(t('common.save'), 'success');
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const toggleProvider = async (provider: Provider) => {
    try {
      await api.patch(`/admin/providers/${provider.id}`, { enabled: !provider.enabled });
      await load();
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    }
  };

  const deleteProvider = async (provider: Provider) => {
    try {
      await api.del(`/admin/providers/${provider.id}`);
      await load();
      toast.push(t('common.delete'), 'success');
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    }
  };

  const testProvider = async (provider: Provider) => {
    setTesting(provider.id);
    try {
      const data = await api.post<{
        ok: boolean;
        connection?: { reachable: boolean; modelCount?: number };
        activation?: Provider['activation'];
        message?: string;
      }>(`/admin/providers/${provider.id}/test`);
      // Connection success is reported separately from activation: a test never
      // turns a disabled provider back on, so the message says so explicitly.
      const enabled = data.activation?.providerEnabled ?? provider.enabled;
      toast.push(data.message ?? `${t('admin.testOk')} (${data.connection?.modelCount ?? 0})`, enabled ? 'success' : 'info');
      await load();
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    } finally {
      setTesting(null);
    }
  };

  const addModel = async () => {
    if (!modelProvider || !modelId.trim() || !modelName.trim()) return;
    setSaving(true);
    try {
      await api.post(`/admin/providers/${modelProvider.id}/models`, {
        modelId: modelId.trim(),
        displayName: modelName.trim(),
      });
      setModelId('');
      setModelName('');
      setModelProvider(null);
      await load();
      toast.push(t('common.save'), 'success');
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const toggleModel = async (model: ModelRow) => {
    try {
      await api.patch(`/admin/models/${model.id}`, { enabled: !model.enabled });
      await load();
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    }
  };

  const makeDefault = async (model: ModelRow) => {
    try {
      await api.post(`/admin/models/${model.id}/default`);
      await load();
      toast.push(t('admin.defaultSet'), 'success');
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    }
  };

  const deleteModel = async (model: ModelRow) => {
    try {
      await api.del(`/admin/models/${model.id}`);
      await load();
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    }
  };

  const saveSettings = async () => {
    if (!settings) return;
    setSaving(true);
    try {
      await api.patch('/admin/settings', settings);
      toast.push(t('common.save'), 'success');
      await load();
      // Refresh the shell so branding (platform name, logo) updates without a hard reload.
      onSettingsSaved?.();
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const changeRole = async (target: AdminUser, role: 'admin' | 'user') => {
    try {
      await api.patch(`/admin/users/${target.id}`, { role });
      await loadUsers(userQuery);
      toast.push(t('common.save'), 'success');
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    }
  };

  const deleteUser = async (target: AdminUser) => {
    try {
      await api.del(`/admin/users/${target.id}`);
      await loadUsers(userQuery);
      toast.push(t('common.delete'), 'success');
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    }
  };

  const grouped = useMemo(() => {
    const map = new Map<string, ModelRow[]>();
    for (const model of overview?.models ?? []) {
      const list = map.get(model.provider_id) ?? [];
      list.push(model);
      map.set(model.provider_id, list);
    }
    return map;
  }, [overview]);

  if (loading && !overview) {
    return (
      <div className="center-panel">
        <Spinner />
      </div>
    );
  }

  return (
    <div className="panel-scroll">
      <div className="panel-header">
        <div>
          <h2>{t('admin.title')}</h2>
          <p className="muted">{t('admin.subtitle')}</p>
        </div>
      </div>

      <div className="segmented admin-tabs">
        {(['overview', 'providers', 'models', 'users', 'permissions', 'localAi', 'routing', 'eval', 'usageCosts', 'infrastructure', 'settings', 'logs'] as Tab[]).map((item) => (
          <button key={item} type="button" className={tab === item ? 'active' : ''} onClick={() => setTab(item)}>
            {t(`admin.${item}`)}
          </button>
        ))}
      </div>

      {loadError && !overview ? (
        <div className="card">
          <p className="muted">{loadError}</p>
          <div className="card-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void load()}>
              {t('common.retry')}
            </button>
          </div>
        </div>
      ) : null}

      {tab === 'overview' && overview ? (
        <>
          <div className="stat-grid">
            {Object.entries(overview.stats).map(([key, value]) => (
              <div key={key} className="stat-card">
                <span className="stat-value">{value}</span>
                <span className="stat-label">{t(`admin.stat.${key}`)}</span>
              </div>
            ))}
          </div>
          <div className="card">
            <header className="card-head">
              <Icon name="chart" size={16} />
              <h3>{t('admin.usage')}</h3>
            </header>
            {overview.usage.length === 0 ? (
              <p className="muted small">{t('common.none')}</p>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>{t('admin.day')}</th>
                    <th>{t('admin.requests')}</th>
                    <th>{t('admin.tokensIn')}</th>
                    <th>{t('admin.tokensOut')}</th>
                    <th>{t('admin.failures')}</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.usage.map((row) => (
                    <tr key={row.day}>
                      <td>{row.day}</td>
                      <td>{row.requests}</td>
                      <td>{row.tokens_in}</td>
                      <td>{row.tokens_out}</td>
                      <td>{row.failures}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <div className="card">
            <header className="card-head">
              <Icon name="link" size={16} />
              <h3>{t('admin.integrations')}</h3>
            </header>
            <ul className="connection-list">
              {Object.entries(overview.integrations.oauth).map(([key, value]) => (
                <li key={key}>
                  <span className="connection-name">
                    <Icon name="globe" size={15} /> {value.label}
                  </span>
                  <span className={`badge ${value.configured ? 'badge-ok' : ''}`}>
                    {value.configured ? t('admin.configured') : t('admin.notConfigured')}
                  </span>
                </li>
              ))}
              <li>
                <span className="connection-name">
                  <Icon name="github" size={15} /> GitHub {t('admin.connect')}
                </span>
                <span className={`badge ${overview.integrations.githubConnect ? 'badge-ok' : ''}`}>
                  {overview.integrations.githubConnect ? t('admin.configured') : t('admin.notConfigured')}
                </span>
              </li>
            </ul>
          </div>
        </>
      ) : null}

      {tab === 'providers' && overview ? (
        <>
          <div className="section-bar">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => openProviderModal(null)}>
              <Icon name="plus" size={14} /> {t('admin.addProvider')}
            </button>
          </div>
          {overview.providers.length === 0 ? <p className="muted">{t('admin.noProviders')}</p> : null}
          <div className="provider-list">
            {overview.providers.map((provider) => (
              <article key={provider.id} className="card provider-card">
                <header className="provider-head">
                  <div>
                    <strong>{provider.name}</strong>
                    <span className="badge">{provider.kind}</span>
                    {provider.hasKey ? <span className="badge badge-ok">{provider.maskedKey}</span> : <span className="badge badge-warn">{t('admin.noKey')}</span>}
                  </div>
                  <Switch checked={provider.enabled} onChange={() => void toggleProvider(provider)} label={t('admin.enabled')} />
                </header>
                {provider.baseUrl ? <p className="muted small">{provider.baseUrl}</p> : null}
                <div className="provider-status small">
                  <span className={`badge ${provider.enabled ? 'badge-ok' : 'badge-warn'}`}>
                    {provider.enabled ? t('admin.providerOn') : t('admin.providerOff')}
                  </span>
                  {provider.activation ? (
                    <span className={`badge ${provider.activation.availableForChat ? 'badge-ok' : 'badge-warn'}`}>
                      {provider.activation.availableForChat ? t('admin.chatReady') : t('admin.notChatReady')}
                    </span>
                  ) : null}
                  {provider.activation ? (
                    <span className="muted">
                      {provider.activation.enabledModels}/{provider.activation.modelCount} {t('admin.modelsOn')}
                    </span>
                  ) : null}
                  {provider.last_test_at ? (
                    <span className="muted">
                      {provider.last_test_ok ? t('admin.testOk') : t('admin.testFailed')} · {relativeTime(provider.last_test_at, locale)}
                    </span>
                  ) : null}
                </div>
                {provider.last_test_error ? <p className="muted small">{provider.last_test_error}</p> : null}
                <footer className="card-actions">
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void testProvider(provider)} disabled={testing === provider.id}>
                    {testing === provider.id ? <Spinner size={13} /> : <Icon name="zap" size={13} />}
                    {t('admin.test')}
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => openProviderModal(provider)}>
                    <Icon name="settings" size={13} /> {t('common.edit')}
                  </button>
                  <button type="button" className="btn btn-subtle btn-sm" onClick={() => setModelProvider(provider)}>
                    <Icon name="plus" size={13} /> {t('admin.addModel')}
                  </button>
                  <ConfirmButton className="btn btn-danger btn-sm" label={t('common.delete')} confirmLabel={t('admin.confirmDelete')} onConfirm={() => void deleteProvider(provider)}>
                    <Icon name="trash" size={13} />
                  </ConfirmButton>
                </footer>
              </article>
            ))}
          </div>
        </>
      ) : null}

      {tab === 'models' && overview ? (
        <div className="model-groups">
          {overview.providers.map((provider) => (
            <div key={provider.id} className="card">
              <header className="card-head">
                <Icon name="cpu" size={16} />
                <h3>{provider.name}</h3>
                <span className="badge">{grouped.get(provider.id)?.length ?? 0}</span>
              </header>
              {(grouped.get(provider.id)?.length ?? 0) === 0 ? (
                <p className="muted small">{t('admin.noModels')}</p>
              ) : (
                <ul className="model-list">
                  {grouped.get(provider.id)!.map((model) => (
                    <li key={model.id}>
                      <span className="model-name">
                        <strong>{model.display_name}</strong>
                        <small className="muted">{model.model_id}</small>
                        {model.is_default ? <span className="badge badge-accent">{t('admin.default')}</span> : null}
                        {model.blocked_by === 'provider_disabled' ? <span className="badge badge-warn">{t('admin.blockedProvider')}</span> : null}
                        {model.blocked_by && model.blocked_by !== 'provider_disabled' && model.blocked_by !== 'model_disabled' ? (
                          <span className="badge badge-warn">{t('admin.blockedOther')}</span>
                        ) : null}
                      </span>
                      <span className="model-actions">
                        <Switch checked={Boolean(model.enabled)} onChange={() => void toggleModel(model)} label={t('admin.enabled')} />
                        {!model.is_default ? (
                          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void makeDefault(model)}>
                            {t('admin.makeDefault')}
                          </button>
                        ) : null}
                        <ConfirmButton className="icon-btn sm" label={t('common.delete')} confirmLabel={t('admin.confirmDelete')} onConfirm={() => void deleteModel(model)}>
                          <Icon name="trash" size={13} />
                        </ConfirmButton>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      ) : null}

      {tab === 'users' ? (
        <>
          <div className="section-bar">
            <input
              className="input input-sm"
              value={userQuery}
              onChange={(event) => setUserQuery(event.target.value)}
              placeholder={t('admin.searchUsers')}
              aria-label={t('admin.searchUsers')}
            />
          </div>
          <table className="table">
            <thead>
              <tr>
                <th>{t('common.username')}</th>
                <th>{t('common.email')}</th>
                <th>{t('admin.role')}</th>
                <th>{t('admin.projects')}</th>
                <th>{t('admin.joined')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {users.map((item) => (
                <tr key={item.id}>
                  <td>{item.username}</td>
                  <td className="muted">{item.email}</td>
                  <td>
                    <span className={`badge ${item.role === 'owner' ? 'badge-accent' : item.role === 'admin' ? 'badge-ok' : ''}`}>
                      {t(`common.${item.role}`)}
                    </span>
                  </td>
                  <td>{item.projects}</td>
                  <td className="muted">{relativeTime(item.created_at, locale)}</td>
                  <td className="row-actions">
                    {me.role === 'owner' && item.role !== 'owner' ? (
                      <>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void changeRole(item, item.role === 'admin' ? 'user' : 'admin')}>
                          {item.role === 'admin' ? t('admin.makeUser') : t('admin.makeAdmin')}
                        </button>
                        <ConfirmButton className="icon-btn sm" label={t('common.delete')} confirmLabel={t('admin.confirmDeleteUser')} onConfirm={() => void deleteUser(item)}>
                          <Icon name="trash" size={13} />
                        </ConfirmButton>
                      </>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}

      {tab === 'settings' && settings ? (
        <div className="settings-grid">
          <section className="card">
            <header className="card-head">
              <Icon name="sparkles" size={16} />
              <h3>{t('admin.branding')}</h3>
            </header>
            <label className="field">
              <span>{t('admin.platformName')}</span>
              <input value={settings.platformName} onChange={(event) => setSettings({ ...settings, platformName: event.target.value })} />
            </label>
            <label className="field">
              <span>{t('admin.logoUrl')}</span>
              <input value={settings.logoUrl} onChange={(event) => setSettings({ ...settings, logoUrl: event.target.value })} />
            </label>
            <div className="field">
              <span>{t('admin.defaultTheme')}</span>
              <div className="segmented">
                <button type="button" className={settings.defaultTheme === 'dark' ? 'active' : ''} onClick={() => setSettings({ ...settings, defaultTheme: 'dark' })}>
                  {t('common.dark')}
                </button>
                <button type="button" className={settings.defaultTheme === 'light' ? 'active' : ''} onClick={() => setSettings({ ...settings, defaultTheme: 'light' })}>
                  {t('common.light')}
                </button>
              </div>
            </div>
            <div className="field row-between">
              <span>{t('admin.registration')}</span>
              <Switch checked={settings.registrationEnabled} onChange={(next) => setSettings({ ...settings, registrationEnabled: next })} label={t('admin.registration')} />
            </div>
          </section>

          <section className="card">
            <header className="card-head">
              <Icon name="zap" size={16} />
              <h3>{t('admin.aiDefaults')}</h3>
            </header>
            <label className="field">
              <span>{t('admin.systemPrompt')}</span>
              <textarea
                rows={5}
                value={settings.systemPrompt}
                onChange={(event) => setSettings({ ...settings, systemPrompt: event.target.value })}
              />
            </label>
            <label className="field">
              <span>
                {t('admin.temperature')} — {settings.temperature}
              </span>
              <input
                type="range"
                min={0}
                max={2}
                step={0.1}
                value={settings.temperature}
                onChange={(event) => setSettings({ ...settings, temperature: Number(event.target.value) })}
              />
            </label>
            <label className="field">
              <span>{t('admin.maxUpload')}</span>
              <input
                type="number"
                min={1}
                max={200}
                value={settings.maxUploadMb}
                onChange={(event) => setSettings({ ...settings, maxUploadMb: Number(event.target.value) })}
              />
            </label>
          </section>

          <div className="card-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void saveSettings()} disabled={saving}>
              {saving ? <Spinner size={13} /> : <Icon name="check" size={14} />}
              {t('common.save')}
            </button>
          </div>
        </div>
      ) : null}

      {tab === 'permissions' ? <PermissionsPanel /> : null}
      {tab === 'localAi' ? <LocalAiAccessPanel /> : null}
      {tab === 'routing' ? <RoutingPanel /> : null}
      {tab === 'eval' ? <EvalPanel /> : null}
      {tab === 'usageCosts' ? <UsagePanel /> : null}
      {tab === 'infrastructure' ? <InfrastructurePanel /> : null}

      {tab === 'logs' ? (
        <>
          {status ? (
            <div className="stat-grid">
              <div className="stat-card">
                <span className="stat-value">{String(status.db)}</span>
                <span className="stat-label">{t('admin.database')}</span>
              </div>
              <div className="stat-card">
                <span className="stat-value">{String(status.uptimeSeconds)}s</span>
                <span className="stat-label">{t('admin.uptime')}</span>
              </div>
              <div className="stat-card">
                <span className="stat-value">{String(status.memoryMb)} MB</span>
                <span className="stat-label">{t('admin.memory')}</span>
              </div>
              <div className="stat-card">
                <span className="stat-value">{String(status.enabledModels)}</span>
                <span className="stat-label">{t('admin.enabledModels')}</span>
              </div>
            </div>
          ) : null}
          {logs.length === 0 ? (
            <p className="muted">{t('admin.noLogs')}</p>
          ) : (
            <ul className="log-list">
              {logs.map((log) => (
                <li key={log.id}>
                  <span className="log-scope">{log.scope}</span>
                  <span className="log-message">{log.message}</span>
                  <span className="muted small">{relativeTime(log.created_at, locale)}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}

      <Modal open={providerModal} onClose={() => setProviderModal(false)} title={editing ? t('admin.editProvider') : t('admin.addProvider')}>
        <label className="field">
          <span>{t('admin.kind')}</span>
          <select value={kind} onChange={(event) => setKind(event.target.value as Provider['kind'])}>
            {KINDS.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{t('admin.scope')}</span>
          <select value={scope} onChange={(event) => setScope(event.target.value as 'shared' | 'local' | 'cloud')}>
            <option value="shared">{t('admin.scopeShared')}</option>
            <option value="local">{t('admin.scopeLocal')}</option>
            <option value="cloud">{t('admin.scopeCloud')}</option>
          </select>
        </label>
        <label className="field">
          <span>{t('admin.audience')}</span>
          <select value={audience} onChange={(event) => setAudience(event.target.value as 'all' | 'admins' | 'invited')}>
            <option value="all">{t('admin.audienceAll')}</option>
            <option value="admins">{t('admin.audienceAdmins')}</option>
            <option value="invited">{t('admin.audienceInvited')}</option>
          </select>
        </label>
        <label className="field">
          <span>{t('admin.providerName')}</span>
          <input value={name} onChange={(event) => setName(event.target.value)} placeholder="OpenAI" />
        </label>
        <label className="field">
          <span>{t('admin.baseUrl')}</span>
          <input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="https://api.openai.com/v1" />
        </label>
        <label className="field">
          <span>{t('admin.apiKey')}</span>
          <input
            type="password"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            placeholder={editing?.hasKey ? t('admin.keepKey') : 'sk-…'}
            autoComplete="off"
          />
          <small className="muted">{t('admin.keyNote')}</small>
        </label>
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setProviderModal(false)}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void saveProvider()} disabled={saving || !name.trim()}>
            {saving ? <Spinner size={13} /> : <Icon name="check" size={14} />}
            {t('common.save')}
          </button>
        </div>
      </Modal>

      <Modal open={Boolean(modelProvider)} onClose={() => setModelProvider(null)} title={`${t('admin.addModel')} — ${modelProvider?.name ?? ''}`}>
        <label className="field">
          <span>{t('admin.modelId')}</span>
          <input value={modelId} onChange={(event) => setModelId(event.target.value)} placeholder="gpt-4o-mini" />
        </label>
        <label className="field">
          <span>{t('admin.displayName')}</span>
          <input value={modelName} onChange={(event) => setModelName(event.target.value)} placeholder="GPT-4o mini" />
        </label>
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setModelProvider(null)}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void addModel()} disabled={saving || !modelId.trim() || !modelName.trim()}>
            {saving ? <Spinner size={13} /> : <Icon name="plus" size={14} />}
            {t('common.create')}
          </button>
        </div>
      </Modal>
    </div>
  );
}
