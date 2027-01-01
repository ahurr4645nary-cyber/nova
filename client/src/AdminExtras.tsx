import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, ApiError } from './api';
import { useI18n } from './i18n';
import { ConfirmButton, Icon, Modal, Spinner, Switch, useToast } from './ui';

function errText(err: unknown, fallback: string) {
  return err instanceof ApiError ? err.message : err instanceof Error ? err.message : fallback;
}

function asArray<T = any>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

interface ModelLite {
  id: string;
  model_id: string;
  display_name: string;
  provider_id?: string;
  provider_name?: string;
}

interface UserLite {
  id: string;
  email: string;
  username: string;
  role: string;
}

/* ------------------------------------------------------------------ */
/* Groups & per-user model permissions                                 */
/* ------------------------------------------------------------------ */

export function PermissionsPanel() {
  const { t } = useI18n();
  const toast = useToast();
  const [groups, setGroups] = useState<any[]>([]);
  const [modes, setModes] = useState<string[]>(['inherit', 'all', 'custom', 'fixed']);
  const [models, setModels] = useState<ModelLite[]>([]);
  const [users, setUsers] = useState<UserLite[]>([]);
  const [accessRows, setAccessRows] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [memberDraft, setMemberDraft] = useState<Record<string, string>>({});
  const [modelDraft, setModelDraft] = useState<Record<string, string>>({});
  const [effectDraft, setEffectDraft] = useState<Record<string, 'allow' | 'deny'>>({});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [g, ov, u, acc] = await Promise.all([
        api.get<any>('/admin/groups'),
        api.get<any>('/admin/overview'),
        api.get<any>('/admin/users?limit=100'),
        api.get<any>('/admin/access/users'),
      ]);
      setGroups(asArray(g?.groups));
      const rawModes = asArray(g?.modes).map((m: any) => (typeof m === 'string' ? m : m?.value)).filter(Boolean);
      if (rawModes.length) setModes([...new Set(['inherit', 'all', 'custom', 'fixed', ...rawModes])]);
      setModels(asArray<ModelLite>(ov?.models));
      setUsers(asArray<UserLite>(u?.users));
      setAccessRows(asArray(acc?.users ?? acc?.rows ?? acc));
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    } finally {
      setLoading(false);
    }
  }, [t, toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const createGroup = async () => {
    if (!newName.trim()) return;
    try {
      await api.post('/admin/groups', { name: newName.trim(), description: newDesc.trim() });
      setNewName('');
      setNewDesc('');
      await load();
      toast.push(t('upgrade.saved'), 'success');
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    }
  };

  const updateGroup = async (id: string, patch: Record<string, unknown>) => {
    try {
      await api.patch(`/admin/groups/${id}`, patch);
      await load();
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    }
  };

  const deleteGroup = async (id: string) => {
    try {
      await api.del(`/admin/groups/${id}`);
      await load();
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    }
  };

  const addMember = async (groupId: string) => {
    const userId = memberDraft[groupId];
    if (!userId) return;
    try {
      await api.post(`/admin/groups/${groupId}/members`, { userId });
      setMemberDraft({ ...memberDraft, [groupId]: '' });
      await load();
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    }
  };

  const removeMember = async (groupId: string, userId: string) => {
    try {
      await api.del(`/admin/groups/${groupId}/members/${userId}`);
      await load();
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    }
  };

  const addGroupModel = async (groupId: string) => {
    const modelId = modelDraft[groupId];
    if (!modelId) return;
    try {
      await api.post(`/admin/groups/${groupId}/models`, { modelId, effect: effectDraft[groupId] ?? 'allow' });
      setModelDraft({ ...modelDraft, [groupId]: '' });
      await load();
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    }
  };

  const removeGroupModel = async (groupId: string, modelId: string) => {
    try {
      await api.del(`/admin/groups/${groupId}/models/${modelId}`);
      await load();
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    }
  };

  const updateAccess = async (userId: string, mode: string, defaultModelId?: string | null) => {
    try {
      await api.put(`/admin/access/users/${userId}`, { mode, ...(defaultModelId !== undefined ? { defaultModelId } : {}) });
      await load();
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    }
  };

  const setException = async (userId: string, modelId: string, effect: 'allow' | 'deny' | 'remove') => {
    if (!modelId) return;
    try {
      if (effect === 'remove') await api.del(`/admin/access/users/${userId}/models/${modelId}`);
      else await api.put(`/admin/access/users/${userId}/models/${modelId}`, { effect });
      await load();
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    }
  };

  if (loading) {
    return (
      <div className="center-panel">
        <Spinner />
      </div>
    );
  }

  return (
    <div className="admin-extras">
      <section className="card">
        <header className="card-head">
          <h3>{t('upgrade.groups')}</h3>
        </header>
        <p className="muted small">{t('upgrade.groupsHint')}</p>
        <div className="form-row">
          <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder={t('upgrade.groupName')} />
          <input value={newDesc} onChange={(e) => setNewDesc(e.target.value)} placeholder={t('upgrade.groupDescription')} />
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void createGroup()} disabled={!newName.trim()}>
            <Icon name="plus" size={13} /> {t('upgrade.createGroup')}
          </button>
        </div>
        {groups.length === 0 ? <p className="muted small">{t('upgrade.noGroups')}</p> : null}
        <div className="card-list">
          {groups.map((group) => {
            const memberIds = new Set(asArray<any>(group.members).map((m) => m.userId ?? m.user_id ?? m.id));
            const modelList = asArray<any>(group.models);
            return (
              <article key={group.id} className="card">
                <header className="card-head">
                  <strong>{group.name}</strong>
                  <Switch checked={Boolean(group.enabled ?? true)} onChange={(next) => void updateGroup(group.id, { enabled: next })} label={t('admin.enabled')} />
                  <ConfirmButton className="icon-btn sm" label={t('common.delete')} confirmLabel={t('admin.confirmDelete')} onConfirm={() => void deleteGroup(group.id)}>
                    <Icon name="trash" size={13} />
                  </ConfirmButton>
                </header>
                {group.description ? <p className="muted small">{group.description}</p> : null}
                <div className="small"><strong>{t('upgrade.members')}:</strong> {asArray<any>(group.members).length}</div>
                <ul className="model-list">
                  {asArray<any>(group.members).map((m) => (
                    <li key={m.userId ?? m.user_id ?? m.id}>
                      <span>{m.email ?? m.username ?? m.userId ?? m.user_id}</span>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => void removeMember(group.id, m.userId ?? m.user_id ?? m.id)}>
                        {t('upgrade.remove')}
                      </button>
                    </li>
                  ))}
                </ul>
                <div className="form-row">
                  <select value={memberDraft[group.id] ?? ''} onChange={(e) => setMemberDraft({ ...memberDraft, [group.id]: e.target.value })}>
                    <option value="">{t('upgrade.selectUser')}</option>
                    {users.filter((u) => !memberIds.has(u.id)).map((u) => (
                      <option key={u.id} value={u.id}>{u.email} ({u.role})</option>
                    ))}
                  </select>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void addMember(group.id)} disabled={!memberDraft[group.id]}>
                    {t('upgrade.addMember')}
                  </button>
                </div>
                <div className="small"><strong>{t('upgrade.groupModels')}:</strong></div>
                <ul className="model-list">
                  {modelList.map((mm) => (
                    <li key={mm.modelId ?? mm.model_id}>
                      <span>
                        {mm.displayName ?? mm.display_name ?? mm.modelCode ?? mm.model_id}{' '}
                        <span className={`badge ${mm.effect === 'deny' ? 'badge-warn' : 'badge-ok'}`}>{mm.effect ?? 'allow'}</span>
                      </span>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => void removeGroupModel(group.id, mm.modelId ?? mm.model_id)}>
                        {t('upgrade.remove')}
                      </button>
                    </li>
                  ))}
                </ul>
                <div className="form-row">
                  <select value={modelDraft[group.id] ?? ''} onChange={(e) => setModelDraft({ ...modelDraft, [group.id]: e.target.value })}>
                    <option value="">{t('upgrade.selectModel')}</option>
                    {models.map((m) => (
                      <option key={m.id} value={m.id}>{m.display_name} ({m.model_id})</option>
                    ))}
                  </select>
                  <select value={effectDraft[group.id] ?? 'allow'} onChange={(e) => setEffectDraft({ ...effectDraft, [group.id]: e.target.value as 'allow' | 'deny' })}>
                    <option value="allow">allow</option>
                    <option value="deny">deny</option>
                  </select>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void addGroupModel(group.id)} disabled={!modelDraft[group.id]}>
                    {t('upgrade.addModel')}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      <section className="card">
        <header className="card-head">
          <h3>{t('upgrade.userAccess')}</h3>
        </header>
        <p className="muted small">{t('upgrade.userAccessHint')}</p>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{t('common.username')}</th>
                <th>{t('admin.role')}</th>
                <th>{t('upgrade.mode')}</th>
                <th>{t('upgrade.defaultModel')}</th>
                <th>{t('upgrade.exceptions')}</th>
              </tr>
            </thead>
            <tbody>
              {accessRows.map((row) => {
                const u: UserLite = row.user ?? row;
                const account = row.account ?? row.access ?? row;
                const mode = account.mode ?? row.mode ?? 'inherit';
                const defaultModelId = account.defaultModelId ?? account.default_model_id ?? row.defaultModelId ?? '';
                const exceptions = asArray<any>(row.permissions ?? row.exceptions ?? account.permissions);
                const userId = u.id ?? row.userId ?? row.id;
                return (
                  <tr key={userId}>
                    <td>{u.email ?? row.email}<br /><span className="muted small">{u.username ?? row.username}</span></td>
                    <td><span className="badge">{u.role ?? row.role}</span></td>
                    <td>
                      <select value={mode} onChange={(e) => void updateAccess(userId, e.target.value)}>
                        {modes.map((m) => <option key={m} value={m}>{m}</option>)}
                      </select>
                    </td>
                    <td>
                      <select value={defaultModelId ?? ''} onChange={(e) => void updateAccess(userId, mode, e.target.value || null)}>
                        <option value="">—</option>
                        {models.map((m) => <option key={m.id} value={m.id}>{m.display_name}</option>)}
                      </select>
                    </td>
                    <td>
                      {exceptions.length ? (
                        <ul className="plain-list">
                          {exceptions.map((ex) => {
                            const mid = ex.modelId ?? ex.model_id ?? ex.modelRowId;
                            return (
                              <li key={mid}>
                                {ex.modelCode ?? ex.display_name ?? mid}: <span className={`badge ${ex.effect === 'deny' ? 'badge-warn' : 'badge-ok'}`}>{ex.effect}</span>{' '}
                                <button type="button" className="btn btn-ghost btn-sm" onClick={() => void setException(userId, mid, 'remove')}>
                                  {t('upgrade.remove')}
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      ) : (
                        <span className="muted small">{t('upgrade.none')}</span>
                      )}
                      <div className="form-row">
                        <select
                          value=""
                          onChange={(e) => {
                            if (e.target.value) void setException(userId, e.target.value, 'allow');
                          }}
                        >
                          <option value="">{t('upgrade.addException')}</option>
                          {models.map((m) => <option key={m.id} value={m.id}>allow · {m.display_name}</option>)}
                        </select>
                        <select
                          value=""
                          onChange={(e) => {
                            if (e.target.value) void setException(userId, e.target.value, 'deny');
                          }}
                        >
                          <option value="">{t('upgrade.denyModel')}</option>
                          {models.map((m) => <option key={m.id} value={m.id}>deny · {m.display_name}</option>)}
                        </select>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Local AI access & secure agent                                      */
/* ------------------------------------------------------------------ */

export function LocalAiAccessPanel() {
  const { t } = useI18n();
  const toast = useToast();
  const [data, setData] = useState<any>(null);
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(true);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await api.get<any>('/admin/local-ai/access'));
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    } finally {
      setLoading(false);
    }
  }, [t, toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const setStatus = async (userId: string, status: string) => {
    try {
      await api.put(`/admin/local-ai/access/${userId}`, { status });
      await load();
      toast.push(t('upgrade.saved'), 'success');
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    }
  };

  const issueToken = async () => {
    setBusy(true);
    try {
      const res = await api.post<{ token: string }>('/admin/local-ai/agent/token', {});
      setToken(res.token);
      await load();
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    } finally {
      setBusy(false);
    }
  };

  const users: any[] = asArray<any>(data?.users).filter(
    (u) => !q || String(u.email ?? '').toLowerCase().includes(q.toLowerCase()) || String(u.username ?? '').toLowerCase().includes(q.toLowerCase()),
  );
  const agent = data?.agent ?? {};
  const providers = asArray<any>(data?.localProviders);

  if (loading && !data) {
    return (
      <div className="center-panel">
        <Spinner />
      </div>
    );
  }

  return (
    <div className="admin-extras">
      <section className="card">
        <header className="card-head">
          <h3>{t('upgrade.localAgent')}</h3>
          <span className={`badge ${agent.online ? 'badge-ok' : 'badge-warn'}`}>{agent.online ? t('upgrade.online') : t('upgrade.offline')}</span>
        </header>
        <p className="muted small">{t('upgrade.localAgentHint')}</p>
        <div className="small">
          {t('upgrade.tokenConfigured')}: <strong>{agent.configured ? t('upgrade.yes') : t('upgrade.no')}</strong>
          {agent.lastSeenAt ? <> · {t('upgrade.lastSeen')}: {String(agent.lastSeenAt)}</> : null}
        </div>
        <div className="card-actions">
          <ConfirmButton className="btn btn-ghost btn-sm" label={t('upgrade.generateToken')} confirmLabel={t('upgrade.generateTokenConfirm')} onConfirm={() => void issueToken()}>
            {busy ? <Spinner size={13} /> : null}
            {t('upgrade.generateToken')}
          </ConfirmButton>
        </div>
        {token ? (
          <div className="notice">
            <p className="small"><strong>{t('upgrade.tokenOnce')}</strong></p>
            <code className="token-box">{token}</code>
          </div>
        ) : null}
      </section>

      <section className="card">
        <header className="card-head">
          <h3>{t('upgrade.localProviders')}</h3>
        </header>
        {providers.length === 0 ? <p className="muted small">{t('upgrade.noLocalProviders')}</p> : (
          <ul className="model-list">
            {providers.map((p) => (
              <li key={p.id}>
                <span>
                  <strong>{p.name}</strong> <span className="muted small">{p.base_url}</span>
                </span>
                <span className="badge">{p.enabled ? t('admin.providerOn') : t('admin.providerOff')}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card">
        <header className="card-head">
          <h3>{t('upgrade.localAccess')}</h3>
        </header>
        <p className="muted small">{t('upgrade.localAccessHint')}</p>
        <div className="form-row">
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('admin.searchUsers')} />
        </div>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{t('common.username')}</th>
                <th>{t('admin.role')}</th>
                <th>{t('upgrade.status')}</th>
                <th>{t('upgrade.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.userId}>
                  <td>{u.email}<br /><span className="muted small">{u.username}</span></td>
                  <td><span className="badge">{u.role}</span></td>
                  <td><span className={`badge ${u.status === 'granted' ? 'badge-ok' : u.status === 'invited' ? 'badge-accent' : 'badge-warn'}`}>{u.status}</span></td>
                  <td className="row-actions">
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => void setStatus(u.userId, 'invited')}>{t('upgrade.invite')}</button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => void setStatus(u.userId, 'granted')}>{t('upgrade.grant')}</button>
                    <button type="button" className="btn btn-subtle btn-sm" onClick={() => void setStatus(u.userId, 'revoked')}>{t('upgrade.revoke')}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Infrastructure dashboard & backups                                   */
/* ------------------------------------------------------------------ */

export function InfrastructurePanel() {
  const { t } = useI18n();
  const toast = useToast();
  const [info, setInfo] = useState<any>(null);
  const [backups, setBackups] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [infra, bk] = await Promise.all([api.get<any>('/admin/infrastructure'), api.get<any>('/admin/backups')]);
      setInfo(infra);
      setBackups(asArray<any>(bk?.backups));
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    } finally {
      setLoading(false);
    }
  }, [t, toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const createBackup = async () => {
    setBusy(true);
    try {
      await api.post('/admin/backups', {});
      await load();
      toast.push(t('upgrade.backupCreated'), 'success');
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    } finally {
      setBusy(false);
    }
  };

  const validateBackup = async (name: string) => {
    try {
      const res = await api.post<any>(`/admin/backups/${encodeURIComponent(name)}/validate`, {});
      toast.push(res?.validation?.ok ? t('upgrade.backupValid') : `${t('upgrade.backupInvalid')}: ${res?.validation?.error ?? res?.validation?.integrity ?? ''}`, res?.validation?.ok ? 'success' : 'error');
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    }
  };

  const restoreBackup = async (name: string) => {
    const typed = window.prompt(t('upgrade.restoreConfirm').replace('{name}', name));
    if (typed !== name) return;
    try {
      await api.post(`/admin/backups/${encodeURIComponent(name)}/restore`, { confirm: name });
      toast.push(t('upgrade.restoreDone'), 'success');
      await load();
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    }
  };

  if (loading && !info) {
    return (
      <div className="center-panel">
        <Spinner />
      </div>
    );
  }

  const alerts = asArray<any>(info?.alerts);
  const db = info?.database ?? info?.db ?? {};
  const tables = asArray<any>(db?.tables);
  const providers = asArray<any>(info?.providers);

  return (
    <div className="admin-extras">
      <section className="card">
        <header className="card-head">
          <h3>{t('upgrade.infrastructure')}</h3>
          <span className={`badge ${db?.ok ? 'badge-ok' : 'badge-warn'}`}>{db?.ok ? t('upgrade.healthy') : t('upgrade.degraded')}</span>
        </header>
        <p className="muted small">{t('upgrade.infrastructureHint')}</p>
        {alerts.length ? (
          <ul className="plain-list">
            {alerts.map((a, idx) => (
              <li key={idx}>
                <span className={`badge ${a.severity === 'critical' ? 'badge-warn' : a.severity === 'warning' ? 'badge-warn' : 'badge'}`}>{a.severity}</span>{' '}
                {a.message} <span className="muted small">— {a.action}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small">{t('upgrade.noAlerts')}</p>
        )}
        <div className="stat-grid">
          <div className="stat"><span className="muted small">{t('admin.uptime')}</span><strong>{info?.uptimeSec ?? info?.process?.uptimeSec ?? '—'}s</strong></div>
          <div className="stat"><span className="muted small">{t('admin.database')}</span><strong>{db?.engine ?? 'SQLite'}</strong></div>
          <div className="stat"><span className="muted small">{t('upgrade.dbSize')}</span><strong>{db?.sizeBytes != null ? `${Math.round(db.sizeBytes / 1024)} KB` : '—'}</strong></div>
          <div className="stat"><span className="muted small">{t('upgrade.integrity')}</span><strong>{db?.integrity ?? '—'}</strong></div>
          <div className="stat"><span className="muted small">{t('upgrade.projects')}</span><strong>{info?.counts?.projects ?? info?.projectFiles?.n ?? '—'}</strong></div>
          <div className="stat"><span className="muted small">{t('upgrade.uploads')}</span><strong>{info?.uploadFiles ?? info?.uploads?.files ?? '—'}</strong></div>
        </div>
        {tables.length ? (
          <details>
            <summary className="small">{t('upgrade.tables')}</summary>
            <ul className="plain-list small">
              {tables.map((tb) => <li key={tb.name}>{tb.name}: {tb.rows}</li>)}
            </ul>
          </details>
        ) : null}
        {providers.length ? (
          <>
            <h4 className="small">{t('upgrade.providers')}</h4>
            <ul className="model-list">
              {providers.map((p) => (
                <li key={p.id}>
                  <span><strong>{p.name}</strong> <span className="muted small">{p.kind} · {p.scope}</span></span>
                  <span className="badge">{p.enabled ? t('admin.providerOn') : t('admin.providerOff')}</span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </section>

      <section className="card">
        <header className="card-head">
          <h3>{t('upgrade.backups')}</h3>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void createBackup()} disabled={busy}>
            {busy ? <Spinner size={13} /> : <Icon name="plus" size={13} />} {t('upgrade.createBackup')}
          </button>
        </header>
        <p className="muted small">{t('upgrade.backupWarning')}</p>
        {backups.length === 0 ? <p className="muted small">{t('upgrade.noBackups')}</p> : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{t('upgrade.filename')}</th>
                  <th>{t('upgrade.size')}</th>
                  <th>{t('upgrade.created')}</th>
                  <th>{t('upgrade.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {backups.map((b) => (
                  <tr key={b.name}>
                    <td><code>{b.name}</code></td>
                    <td>{Math.round(Number(b.sizeBytes ?? 0) / 1024)} KB</td>
                    <td>{b.createdAt ?? '—'}</td>
                    <td className="row-actions">
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => void validateBackup(b.name)}>{t('upgrade.validate')}</button>
                      <ConfirmButton className="btn btn-danger btn-sm" label={t('upgrade.restore')} confirmLabel={t('upgrade.restore')} onConfirm={() => void restoreBackup(b.name)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Routing & fallback                                                  */
/* ------------------------------------------------------------------ */

export function RoutingPanel() {
  const { t } = useI18n();
  const toast = useToast();
  const [config, setConfig] = useState<any>({ enabled: false, primaryModelId: null, fallbacks: [], triggers: {} });
  const [models, setModels] = useState<any[]>([]);
  const [events, setEvents] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get<any>('/admin/routing');
      setConfig({
        enabled: Boolean(res?.config?.enabled),
        primaryModelId: res?.config?.primaryModelId ?? null,
        fallbacks: asArray(res?.config?.fallbacks),
        triggers: res?.config?.triggers ?? { providerFailure: true, modelUnavailable: true, timeout: true, rateLimited: true },
      });
      setModels(asArray(res?.models));
      setEvents(asArray(res?.events));
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    } finally {
      setLoading(false);
    }
  }, [t, toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const fallbackIds = asMemoFallbacks(config.fallbacks);
  const save = async () => {
    setSaving(true);
    try {
      await api.put('/admin/routing', {
        enabled: Boolean(config.enabled),
        primaryModelId: config.primaryModelId || null,
        fallbacks: fallbackIds.map((id, idx) => ({ modelRowId: id, priority: idx })),
        triggers: config.triggers,
      });
      toast.push(t('upgrade.saved'), 'success');
      await load();
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    } finally {
      setSaving(false);
    }
  };

  const toggleFallback = (id: string, checked: boolean) => {
    const next = checked ? [...fallbackIds, id] : fallbackIds.filter((x) => x !== id);
    setConfig({ ...config, fallbacks: next.map((modelRowId, priority) => ({ modelRowId, priority })) });
  };

  if (loading && models.length === 0) {
    return (
      <div className="center-panel">
        <Spinner />
      </div>
    );
  }

  return (
    <div className="admin-extras">
      <section className="card">
        <header className="card-head">
          <h3>{t('upgrade.routing')}</h3>
          <Switch checked={Boolean(config.enabled)} onChange={(next) => setConfig({ ...config, enabled: next })} label={t('upgrade.enableRouting')} />
        </header>
        <p className="muted small">{t('upgrade.routingHint')}</p>
        <label className="field">
          <span>{t('upgrade.primaryModel')}</span>
          <select value={config.primaryModelId ?? ''} onChange={(e) => setConfig({ ...config, primaryModelId: e.target.value || null })}>
            <option value="">—</option>
            {models.map((m) => (
              <option key={m.id} value={m.id}>{m.display_name} ({m.model_id}) · {m.provider_name}</option>
            ))}
          </select>
        </label>
        <div>
          <p className="small"><strong>{t('upgrade.fallbackModels')}</strong></p>
          <ul className="model-list">
            {models.filter((m) => m.id !== config.primaryModelId).map((m) => (
              <li key={m.id}>
                <span>{m.display_name} <span className="muted small">{m.model_id} · {m.provider_name}</span></span>
                <input
                  type="checkbox"
                  checked={fallbackIds.includes(m.id)}
                  onChange={(e) => toggleFallback(m.id, e.target.checked)}
                />
              </li>
            ))}
          </ul>
        </div>
        <div className="small">
          <p><strong>{t('upgrade.triggers')}</strong></p>
          {(['providerFailure', 'modelUnavailable', 'timeout', 'rateLimited'] as const).map((key) => (
            <label key={key} className="inline-check">
              <input
                type="checkbox"
                checked={config.triggers?.[key] !== false}
                onChange={(e) => setConfig({ ...config, triggers: { ...config.triggers, [key]: e.target.checked } })}
              />
              {' '}{key}
            </label>
          ))}
        </div>
        <div className="card-actions">
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void save()} disabled={saving}>
            {saving ? <Spinner size={13} /> : <Icon name="check" size={13} />} {t('common.save')}
          </button>
        </div>
      </section>

      <section className="card">
        <header className="card-head">
          <h3>{t('upgrade.fallbackEvents')}</h3>
        </header>
        {events.length === 0 ? <p className="muted small">{t('upgrade.noEvents')}</p> : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{t('upgrade.created')}</th>
                  <th>{t('upgrade.primaryModel')}</th>
                  <th>{t('upgrade.usedModel')}</th>
                  <th>{t('upgrade.reason')}</th>
                </tr>
              </thead>
              <tbody>
                {events.map((ev, idx) => (
                  <tr key={ev.id ?? idx}>
                    <td>{ev.created_at ?? '—'}</td>
                    <td>{ev.primary_model_code ?? ev.primaryModelId ?? '—'}</td>
                    <td>{ev.used_model_code ?? ev.usedModelId ?? '—'}</td>
                    <td>{ev.reason ?? ev.trigger ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function asMemoFallbacks(fallbacks: any[] | undefined): string[] {
  return asArray<any>(fallbacks).map((f) => (typeof f === 'string' ? f : f?.modelRowId ?? f?.model_id)).filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* Model evaluation lab                                                */
/* ------------------------------------------------------------------ */

export function EvalPanel() {
  const { t } = useI18n();
  const toast = useToast();
  const [models, setModels] = useState<any[]>([]);
  const [runs, setRuns] = useState<any[]>([]);
  const [prompt, setPrompt] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [maxTokens, setMaxTokens] = useState(200);
  const [running, setRunning] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await api.get<any>('/admin/eval');
      setModels(asArray(res?.models));
      setRuns(asArray(res?.runs));
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    }
  }, [t, toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = (id: string) => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : prev.length >= 6 ? prev : [...prev, id]));
  };

  const run = async () => {
    if (!prompt.trim() || selected.length === 0) return;
    setRunning(true);
    try {
      await api.post('/admin/eval', { prompt: prompt.trim(), modelRefs: selected, maxTokens });
      await load();
      toast.push(t('upgrade.evalDone'), 'success');
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    } finally {
      setRunning(false);
    }
  };

  const latest = runs[0];

  return (
    <div className="admin-extras">
      <section className="card">
        <header className="card-head">
          <h3>{t('upgrade.evalLab')}</h3>
        </header>
        <p className="muted small">{t('upgrade.evalHint')}</p>
        <label className="field">
          <span>{t('upgrade.prompt')}</span>
          <textarea rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder={t('upgrade.promptPlaceholder')} />
        </label>
        <div className="small">
          <strong>{t('upgrade.compareModels')}</strong>
          <ul className="model-list">
            {models.map((m) => (
              <li key={m.id}>
                <span>{m.display_name} <span className="muted small">{m.model_id} · {m.provider_name}</span></span>
                <input type="checkbox" checked={selected.includes(m.id)} onChange={() => toggle(m.id)} />
              </li>
            ))}
          </ul>
        </div>
        <div className="form-row">
          <label className="field">
            <span>{t('upgrade.maxTokens')}</span>
            <input type="number" min={16} max={512} value={maxTokens} onChange={(e) => setMaxTokens(Number(e.target.value))} />
          </label>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void run()} disabled={running || !prompt.trim() || selected.length === 0}>
            {running ? <Spinner size={13} /> : <Icon name="zap" size={13} />} {t('upgrade.runEval')}
          </button>
        </div>
      </section>

      {latest ? (
        <section className="card">
          <header className="card-head">
            <h3>{t('upgrade.latestRun')}</h3>
            <span className="muted small">{latest.created_at}</span>
          </header>
          <p className="small"><strong>{t('upgrade.prompt')}:</strong> {latest.prompt}</p>
          <div className="card-list">
            {asArray<any>(latest.results).map((r, idx) => (
              <article key={idx} className="card">
                <header className="card-head">
                  <strong>{r.displayName ?? r.modelRef}</strong>
                  <span className={`badge ${r.ok ? 'badge-ok' : 'badge-warn'}`}>{r.ok ? t('upgrade.ok') : t('upgrade.failed')}</span>
                </header>
                <p className="muted small">{r.providerName ?? ''} · {r.latencyMs ?? '—'}ms · {r.tokensOut ?? 0} tokens</p>
                {r.ok ? <pre className="code-block small">{r.output}</pre> : <p className="muted small">{r.error}</p>}
              </article>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Usage & cost intelligence                                           */
/* ------------------------------------------------------------------ */

export function UsagePanel() {
  const { t } = useI18n();
  const toast = useToast();
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await api.get<any>('/admin/usage'));
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    } finally {
      setLoading(false);
    }
  }, [t, toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const summary = data?.summary ?? {};
  const byProvider = asArray<any>(data?.byProvider);
  const byModel = asArray<any>(data?.byModel);
  const byUser = asArray<any>(data?.byUser);
  const readiness = data?.creditsReadiness ?? {};

  if (loading && !data) {
    return (
      <div className="center-panel">
        <Spinner />
      </div>
    );
  }

  const renderTable = (title: string, rows: any[], labelKey: string) => (
    <section className="card">
      <header className="card-head">
        <h3>{title}</h3>
      </header>
      {rows.length === 0 ? <p className="muted small">{t('upgrade.noUsage')}</p> : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{t('upgrade.name')}</th>
                <th>{t('admin.requests')}</th>
                <th>{t('admin.tokensIn')}</th>
                <th>{t('admin.tokensOut')}</th>
                <th>{t('upgrade.estimatedCost')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, idx) => (
                <tr key={r[labelKey] ?? idx}>
                  <td>{r.displayName ?? r.email ?? r.username ?? r[labelKey] ?? '—'}</td>
                  <td>{r.requests ?? 0} <span className="muted small">({r.failed ?? 0} failed)</span></td>
                  <td>{r.tokensIn ?? 0}</td>
                  <td>{r.tokensOut ?? 0}</td>
                  <td>{r.costMicros != null ? `$${(Number(r.costMicros) / 1_000_000).toFixed(4)}` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );

  return (
    <div className="admin-extras">
      <section className="card">
        <header className="card-head">
          <h3>{t('upgrade.usage')}</h3>
        </header>
        <p className="muted small">{readiness.note ?? t('upgrade.usageHint')}</p>
        <div className="stat-grid">
          <div className="stat"><span className="muted small">{t('admin.requests')}</span><strong>{summary.requests ?? 0}</strong></div>
          <div className="stat"><span className="muted small">{t('upgrade.successful')}</span><strong>{summary.success ?? 0}</strong></div>
          <div className="stat"><span className="muted small">{t('upgrade.failed')}</span><strong>{summary.failed ?? 0}</strong></div>
          <div className="stat"><span className="muted small">{t('upgrade.totalTokens')}</span><strong>{(summary.tokensIn ?? 0) + (summary.tokensOut ?? 0)}</strong></div>
          <div className="stat"><span className="muted small">{t('upgrade.estimatedCost')}</span><strong>${(Number(summary.costMicros ?? 0) / 1_000_000).toFixed(4)}</strong></div>
          <div className="stat"><span className="muted small">{t('upgrade.unpriced')}</span><strong>{summary.unpricedRequests ?? 0}</strong></div>
        </div>
        <p className="muted small">{t('upgrade.noPayments')} · {readiness.accounts ?? 0} {t('upgrade.creditAccounts')}</p>
      </section>
      {renderTable(t('upgrade.byProvider'), byProvider, 'providerId')}
      {renderTable(t('upgrade.byModel'), byModel, 'modelId')}
      {renderTable(t('upgrade.byUser'), byUser, 'userId')}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* GitHub publish dialog                                               */
/* ------------------------------------------------------------------ */

interface PublishProps {
  projectId: string;
  projectName?: string;
  open: boolean;
  onClose: () => void;
}

export function GitHubPublishModal({ projectId, projectName, open, onClose }: PublishProps) {
  const { t } = useI18n();
  const toast = useToast();
  const [connected, setConnected] = useState<boolean | null>(null);
  const [repos, setRepos] = useState<any[]>([]);
  const [selectedRepo, setSelectedRepo] = useState('');
  const [newRepo, setNewRepo] = useState('');
  const [createRepo, setCreateRepo] = useState(false);
  const [isPrivate, setIsPrivate] = useState(true);
  const [branch, setBranch] = useState('');
  const [message, setMessage] = useState('');
  const [login, setLogin] = useState('');
  const [preview, setPreview] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [result, setResult] = useState<any>(null);

  useEffect(() => {
    if (!open) return;
    setPreview(null);
    setResult(null);
    setMessage(`Publish ${projectName ?? 'project'} from NOVA AI STUDIO`);
    (async () => {
      try {
        const status = await api.get<any>('/github/status');
        setLogin(status?.connection?.login ?? status?.login ?? status?.user?.login ?? '');
        const isConnected = Boolean(status?.connected ?? status?.connection?.connected ?? status?.connection ?? status?.user);
        setConnected(isConnected);
        if (isConnected) {
          const r = await api.get<any>('/github/repos');
          setRepos(asArray(r?.repos));
        }
      } catch (err) {
        toast.push(errText(err, t('common.error')), 'error');
        setConnected(false);
      }
    })();
  }, [open, projectName, t, toast]);

  const connect = async () => {
    try {
      const res = await api.get<any>('/github/connect');
      const url = res?.url ?? res?.authorizeUrl;
      if (url) window.location.href = url;
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    }
  };

  const getTarget = () => {
    if (createRepo) {
      const repo = newRepo.trim();
      return { owner: login, repo, createRepo: true };
    }
    const sel = repos.find((r) => `${r.owner ?? r.fullName?.split('/')[0]}/${r.name ?? r.fullName?.split('/')[1]}` === selectedRepo);
    if (!sel) return null;
    return {
      owner: sel.owner ?? String(sel.fullName ?? '').split('/')[0],
      repo: sel.name ?? String(sel.fullName ?? '').split('/')[1],
      createRepo: false,
    };
  };

  const runPreview = async () => {
    const target = getTarget();
    if (!target) return;
    setBusy(true);
    try {
      const res = await api.post<any>('/github/publish/preview', {
        projectId,
        owner: target.owner,
        repo: target.repo,
        branch: branch.trim() || undefined,
      });
      setPreview(res);
      if (res?.branch) setBranch(res.branch);
    } catch (err) {
      setPreview(null);
      toast.push(errText(err, t('common.error')), 'error');
    } finally {
      setBusy(false);
    }
  };

  const publish = async () => {
    const target = getTarget();
    if (!target) return;
    setPublishing(true);
    try {
      const res = await api.post<any>('/github/publish', {
        projectId,
        owner: target.owner,
        repo: target.repo,
        branch: branch.trim() || undefined,
        message: message.trim() || `Publish ${projectName ?? 'project'}`,
        createRepo: target.createRepo,
        private: isPrivate,
        confirm: true,
      });
      setResult(res);
      toast.push(t('upgrade.published'), 'success');
    } catch (err) {
      toast.push(errText(err, t('common.error')), 'error');
    } finally {
      setPublishing(false);
    }
  };

  const added = asArray<any>(preview?.added);
  const modified = asArray<any>(preview?.modified);
  const deleted = asArray<any>(preview?.deleted);

  return (
    <Modal open={open} onClose={onClose} title={t('upgrade.publishGithub')} width={680}>
      {connected === null ? (
        <div className="center-panel"><Spinner /></div>
      ) : !connected ? (
        <div>
          <p className="muted small">{t('upgrade.connectGithubFirst')}</p>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void connect()}>
            <Icon name="github" size={14} /> {t('admin.connect')} GitHub
          </button>
        </div>
      ) : (
        <div className="form-stack">
          <p className="muted small">{t('upgrade.account')}: <strong>{login || '—'}</strong></p>
          <label className="inline-check">
            <input type="checkbox" checked={createRepo} onChange={(e) => { setCreateRepo(e.target.checked); setPreview(null); setResult(null); }} />
            {' '}{t('upgrade.createNewRepo')}
          </label>
          {createRepo ? (
            <>
              <label className="field">
                <span>{t('upgrade.newRepoName')}</span>
                <input value={newRepo} onChange={(e) => { setNewRepo(e.target.value); setPreview(null); setResult(null); }} placeholder="my-project" />
              </label>
              <label className="inline-check">
                <input type="checkbox" checked={isPrivate} onChange={(e) => setIsPrivate(e.target.checked)} /> {t('upgrade.privateRepo')}
              </label>
            </>
          ) : (
            <label className="field">
              <span>{t('upgrade.existingRepo')}</span>
              <select value={selectedRepo} onChange={(e) => { setSelectedRepo(e.target.value); setPreview(null); setResult(null); }}>
                <option value="">{t('upgrade.selectRepo')}</option>
                {repos.map((r) => {
                  const full = r.fullName ?? `${r.owner}/${r.name}`;
                  return <option key={full} value={full}>{full}</option>;
                })}
              </select>
            </label>
          )}
          <label className="field">
            <span>{t('upgrade.branch')}</span>
            <input value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="main" />
          </label>
          <label className="field">
            <span>{t('upgrade.commitMessage')}</span>
            <input value={message} onChange={(e) => setMessage(e.target.value)} />
          </label>
          <div className="modal-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void runPreview()} disabled={busy || !getTarget()}>
              {busy ? <Spinner size={13} /> : <Icon name="check" size={13} />} {t('upgrade.previewChanges')}
            </button>
          </div>

          {preview ? (
            <div className="small">
              <p><strong>{t('upgrade.changes')}</strong> — {t('upgrade.branch')}: {preview.branch}</p>
              <p><span className="badge badge-ok">+{added.length}</span> <span className="badge badge-accent">~{modified.length}</span> <span className="badge badge-warn">-{deleted.length}</span></p>
              <ul className="plain-list small">
                {added.map((f: any) => <li key={`a-${f.path}`}>+ {f.path}</li>)}
                {modified.map((f: any) => <li key={`m-${f.path}`}>~ {f.path}</li>)}
                {deleted.map((f: any) => <li key={`d-${f.path}`}>- {f.path}</li>)}
              </ul>
              <ConfirmButton className="btn btn-primary btn-sm" label={t('upgrade.publish')} confirmLabel={t('upgrade.confirmPublish')} onConfirm={() => void publish()}>
                {publishing ? <Spinner size={13} /> : <Icon name="github" size={13} />} {t('upgrade.publish')}
              </ConfirmButton>
            </div>
          ) : null}

          {result ? (
            <div className="notice">
              <p className="small">
                <strong>{t('upgrade.published')}:</strong>{' '}
                {result.commitUrl ? <a href={result.commitUrl} target="_blank" rel="noreferrer">{result.commitUrl}</a> : (result.commitSha ?? result.branch ?? '')}
              </p>
            </div>
          ) : null}
        </div>
      )}
    </Modal>
  );
}
