import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from './api';
import { useI18n } from './i18n';
import type { Project, ProjectTemplate } from './types';
import { ConfirmButton, EmptyState, Icon, Modal, Spinner, relativeTime, useToast } from './ui';

interface Props {
  projects: Project[];
  total: number;
  loading: boolean;
  onRefresh: () => void;
  onOpen: (projectId: string) => void;
  selectedId: string | null;
}

interface GithubRepo {
  id: number;
  name: string;
  fullName: string;
  owner: string;
  defaultBranch?: string;
  private?: boolean;
  updatedAt?: string;
}

interface ImportJob {
  id: string;
  status: string;
  progress: number;
  total: number;
  message: string | null;
  project_id: string | null;
}

export function ProjectsPanel({ projects, total, loading, onRefresh, onOpen, selectedId }: Props) {
  const { t, locale } = useI18n();
  const toast = useToast();

  const [templates, setTemplates] = useState<ProjectTemplate[]>([]);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [template, setTemplate] = useState('');
  const [busy, setBusy] = useState(false);

  const [githubOpen, setGithubOpen] = useState(false);
  const [githubStatus, setGithubStatus] = useState<{ configured: boolean; connected: boolean; login: string | null } | null>(null);
  const [repos, setRepos] = useState<GithubRepo[]>([]);
  const [repoFilter, setRepoFilter] = useState('');
  const [reposLoading, setReposLoading] = useState(false);
  const [importJob, setImportJob] = useState<ImportJob | null>(null);
  const [importing, setImporting] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const data = await api.get<{ templates: ProjectTemplate[] }>('/templates');
        setTemplates(data.templates);
        setTemplate((current) => current || data.templates[0]?.key || '');
      } catch {
        /* templates unavailable; creation still blocked with a message */
      }
    })();
  }, []);

  const loadGithub = useCallback(async () => {
    try {
      const status = await api.get<{ configured: boolean; connected: boolean; login: string | null }>('/github/status');
      setGithubStatus(status);
      if (status.connected) {
        setReposLoading(true);
        const data = await api.get<{ repos: GithubRepo[] }>('/github/repos?perPage=50');
        setRepos(data.repos);
      }
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    } finally {
      setReposLoading(false);
    }
  }, [t, toast]);

  useEffect(() => {
    if (githubOpen && !githubStatus) void loadGithub();
  }, [githubOpen, githubStatus, loadGithub]);

  useEffect(() => {
    if (!importJob || importJob.status === 'done' || importJob.status === 'failed') return;
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const data = await api.get<{ job: ImportJob }>(`/github/import/${importJob.id}`);
          setImportJob(data.job);
          if (data.job.status === 'done') {
            toast.push(t('projects.importDone'), 'success');
            onRefresh();
            if (data.job.project_id) onOpen(data.job.project_id);
          }
          if (data.job.status === 'failed') toast.push(data.job.message ?? t('common.error'), 'error');
        } catch {
          /* keep polling on transient errors */
        }
      })();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [importJob, onOpen, onRefresh, t, toast]);

  const createProject = async () => {
    if (!name.trim() || !template) return;
    setBusy(true);
    try {
      const data = await api.post<{ project: Project }>('/projects', { name: name.trim(), template });
      setName('');
      setCreating(false);
      onRefresh();
      onOpen(data.project.id);
      toast.push(t('projects.created'), 'success');
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const deleteProject = async (projectId: string) => {
    try {
      await api.del(`/projects/${projectId}`);
      onRefresh();
      toast.push(t('common.delete'), 'success');
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    }
  };

  const connectGithub = async () => {
    try {
      const data = await api.get<{ authorizeUrl: string }>('/github/connect');
      window.location.href = data.authorizeUrl;
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    }
  };

  const disconnectGithub = async () => {
    try {
      await api.del('/github/connection');
      setGithubStatus({ configured: githubStatus?.configured ?? false, connected: false, login: null });
      setRepos([]);
      toast.push(t('github.disconnected'), 'success');
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    }
  };

  const startImport = async (repo: GithubRepo) => {
    setImporting(repo.fullName);
    try {
      const data = await api.post<{ jobId: string; projectId: string }>('/github/import', {
        owner: repo.owner,
        repo: repo.name,
        ref: repo.defaultBranch,
      });
      setImportJob({
        id: data.jobId,
        status: 'queued',
        progress: 0,
        total: 0,
        message: null,
        project_id: data.projectId,
      });
      toast.push(t('github.importStarted'), 'success');
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    } finally {
      setImporting(null);
    }
  };

  const visibleRepos = repos.filter((repo) =>
    repo.fullName.toLowerCase().includes(repoFilter.trim().toLowerCase()),
  );

  return (
    <div className="panel-scroll">
      <div className="panel-header">
        <div>
          <h2>{t('projects.title')}</h2>
          <p className="muted">{t('projects.subtitle')}</p>
        </div>
        <div className="panel-header-actions">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setGithubOpen(true)}>
            <Icon name="github" size={15} /> {t('projects.importGithub')}
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setCreating(true)}>
            <Icon name="plus" size={15} /> {t('projects.new')}
          </button>
        </div>
      </div>

      {loading ? (
        <div className="center-panel">
          <Spinner />
        </div>
      ) : projects.length === 0 ? (
        <EmptyState
          icon="folder"
          title={t('projects.empty')}
          text={t('projects.emptyText')}
          action={
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setCreating(true)}>
              <Icon name="plus" size={14} /> {t('projects.new')}
            </button>
          }
        />
      ) : (
        <>
          <div className="project-grid">
            {projects.map((project) => (
              <article key={project.id} className={`project-card${project.id === selectedId ? ' selected' : ''}`}>
                <button type="button" className="project-open" onClick={() => onOpen(project.id)}>
                  <span className="project-icon">
                    <Icon name="folder" size={18} />
                  </span>
                  <span className="project-info">
                    <strong>{project.name}</strong>
                    <small className="muted">{project.description || t('projects.noDescription')}</small>
                  </span>
                </button>
                <footer className="project-footer">
                  <span className="badge">{project.template}</span>
                  <span className="muted small">{relativeTime(project.updated_at, locale)}</span>
                  <ConfirmButton
                    className="icon-btn sm"
                    label={t('common.delete')}
                    confirmLabel={t('projects.confirmDelete')}
                    onConfirm={() => void deleteProject(project.id)}
                  >
                    <Icon name="trash" size={13} />
                  </ConfirmButton>
                </footer>
              </article>
            ))}
          </div>
          <p className="muted small list-count">
            {projects.length} / {total} {t('projects.count')}
          </p>
        </>
      )}

      <Modal open={creating} onClose={() => setCreating(false)} title={t('projects.new')}>
        <label className="field">
          <span>{t('projects.name')}</span>
          <input value={name} onChange={(event) => setName(event.target.value)} placeholder="my-saas-app" autoFocus />
        </label>
        <label className="field">
          <span>{t('projects.template')}</span>
          <select value={template} onChange={(event) => setTemplate(event.target.value)}>
            {templates.map((item) => (
              <option key={item.key} value={item.key}>
                {item.name} — {item.files} {t('projects.files')}
              </option>
            ))}
          </select>
        </label>
        <p className="muted small">{templates.find((item) => item.key === template)?.description}</p>
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setCreating(false)}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void createProject()} disabled={busy || !name.trim()}>
            {busy ? <Spinner size={13} /> : <Icon name="plus" size={14} />}
            {t('common.create')}
          </button>
        </div>
      </Modal>

      <Modal open={githubOpen} onClose={() => setGithubOpen(false)} title={t('projects.importGithub')} width={760}>
        {!githubStatus ? (
          <div className="center-panel">
            <Spinner />
          </div>
        ) : !githubStatus.configured ? (
          <div className="notice">
            <Icon name="info" size={16} />
            <div>
              <strong>{t('github.notConfigured')}</strong>
              <p className="muted small">{t('github.notConfiguredText')}</p>
            </div>
          </div>
        ) : !githubStatus.connected ? (
          <div className="notice">
            <Icon name="github" size={16} />
            <div>
              <strong>{t('github.connectTitle')}</strong>
              <p className="muted small">{t('github.connectText')}</p>
            </div>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void connectGithub()}>
              {t('github.connect')}
            </button>
          </div>
        ) : (
          <>
            <div className="github-bar">
              <span className="badge badge-ok">
                <Icon name="github" size={12} /> {githubStatus.login}
              </span>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void disconnectGithub()}>
                {t('github.disconnect')}
              </button>
              <input
                className="input input-sm"
                value={repoFilter}
                onChange={(event) => setRepoFilter(event.target.value)}
                placeholder={t('github.searchRepos')}
                aria-label={t('github.searchRepos')}
              />
            </div>
            {importJob ? (
              <div className="import-status">
                <strong>{t('github.importing')}</strong>
                <progress value={importJob.progress} max={Math.max(importJob.total, 1)} />
                <span className="muted small">
                  {importJob.progress}/{importJob.total || '?'} — {importJob.status}
                </span>
              </div>
            ) : null}
            {reposLoading ? (
              <div className="center-panel">
                <Spinner />
              </div>
            ) : (
              <ul className="repo-list">
                {visibleRepos.map((repo) => (
                  <li key={repo.id}>
                    <span className="repo-name">
                      <Icon name="github" size={14} />
                      {repo.fullName}
                      {repo.private ? <span className="badge">{t('github.private')}</span> : null}
                    </span>
                    <button
                      type="button"
                      className="btn btn-subtle btn-sm"
                      onClick={() => void startImport(repo)}
                      disabled={importing === repo.fullName}
                    >
                      {importing === repo.fullName ? <Spinner size={13} /> : <Icon name="download" size={13} />}
                      {t('github.import')}
                    </button>
                  </li>
                ))}
                {visibleRepos.length === 0 ? <li className="files-empty">{t('github.noRepos')}</li> : null}
              </ul>
            )}
          </>
        )}
      </Modal>
    </div>
  );
}
