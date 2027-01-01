import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, previewUrl } from './api';
import { useI18n } from './i18n';
import type { Project, ProjectFile } from './types';
import { EmptyState, Icon, Spinner, useToast } from './ui';
import { GitHubPublishModal } from './AdminExtras';

interface Props {
  projectId: string | null;
  projects: Project[];
  onProjectChange: (id: string) => void;
  refreshToken: number;
}

type View = 'preview' | 'code' | 'files' | 'split';

export function Workspace({ projectId, projects, onProjectChange, refreshToken }: Props) {
  const { t } = useI18n();
  const toast = useToast();

  const [project, setProject] = useState<Project | null>(null);
  const [files, setFiles] = useState<ProjectFile[]>([]);
  const [view, setView] = useState<View>('split');
  const [activePath, setActivePath] = useState<string | null>(null);
  const [content, setContent] = useState('');
  const [original, setOriginal] = useState('');
  const [fileLoading, setFileLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [previewKey, setPreviewKey] = useState(0);
  const [previewToken, setPreviewToken] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [newPath, setNewPath] = useState('');
  const [creating, setCreating] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);

  const dirty = content !== original;

  const loadProject = useCallback(async () => {
    if (!projectId) {
      setProject(null);
      setFiles([]);
      return;
    }
    try {
      const data = await api.get<{ project: Project; files: ProjectFile[] }>(`/projects/${projectId}`);
      setProject(data.project);
      setFiles(data.files);
      setActivePath((current) => current ?? data.project.preview_path ?? data.files[0]?.path ?? null);
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    }
  }, [projectId, t, toast]);

  useEffect(() => {
    void loadProject();
  }, [loadProject, refreshToken]);

  // The preview iframe is sandboxed without allow-same-origin, so it cannot send the
  // session cookie. Fetch a short-lived signed token scoped to this project instead.
  useEffect(() => {
    if (!projectId) {
      setPreviewToken(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const data = await api.get<{ token: string }>(`/projects/${projectId}/preview-token`);
        if (!cancelled) setPreviewToken(data.token);
      } catch {
        if (!cancelled) setPreviewToken(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, previewKey, refreshToken]);

  const openFile = useCallback(
    async (path: string) => {
      if (!projectId) return;
      if (dirty && !window.confirm(t('workspace.unsaved'))) return;
      setFileLoading(true);
      try {
        const data = await api.get<{ file: { path: string; content: string } }>(
          `/projects/${projectId}/file?path=${encodeURIComponent(path)}`,
        );
        setActivePath(data.file.path);
        setContent(data.file.content);
        setOriginal(data.file.content);
        if (view === 'files') setView('code');
      } catch (err) {
        toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
      } finally {
        setFileLoading(false);
      }
    },
    [dirty, projectId, t, toast, view],
  );

  useEffect(() => {
    if (activePath && !dirty) void openFile(activePath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePath, projectId]);

  const save = async () => {
    if (!projectId || !activePath || saving) return;
    setSaving(true);
    try {
      await api.put(`/projects/${projectId}/file`, { path: activePath, content });
      setOriginal(content);
      setPreviewKey((key) => key + 1);
      toast.push(t('workspace.saved'), 'success');
      void loadProject();
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const createFile = async () => {
    if (!projectId || !newPath.trim()) return;
    setCreating(true);
    try {
      await api.put(`/projects/${projectId}/file`, { path: newPath.trim(), content: '' });
      const path = newPath.trim();
      setNewPath('');
      await loadProject();
      await openFile(path);
      toast.push(t('workspace.saved'), 'success');
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    } finally {
      setCreating(false);
    }
  };

  const deleteFile = async (path: string) => {
    if (!projectId) return;
    try {
      await api.del(`/projects/${projectId}/file?path=${encodeURIComponent(path)}`);
      if (activePath === path) {
        setActivePath(null);
        setContent('');
        setOriginal('');
      }
      await loadProject();
      setPreviewKey((key) => key + 1);
      toast.push(t('common.delete'), 'success');
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    }
  };

  const visibleFiles = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const list = needle ? files.filter((file) => file.path.toLowerCase().includes(needle)) : files;
    return [...list].sort((a, b) => a.path.localeCompare(b.path));
  }, [files, filter]);

  if (!projectId) {
    return (
      <div className="panel-body center-panel">
        <EmptyState
          icon="folder"
          title={t('workspace.noProject')}
          text={t('workspace.noProjectText')}
          action={
            <select
              className="input inline-select"
              value=""
              onChange={(event) => event.target.value && onProjectChange(event.target.value)}
              aria-label={t('workspace.chooseProject')}
            >
              <option value="">{t('workspace.chooseProject')}</option>
              {projects.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          }
        />
      </div>
    );
  }

  const previewSrc = previewUrl(
    projectId ?? '',
    project?.preview_path ?? 'index.html',
    previewToken ?? undefined,
  );

  return (
    <div className="workspace">
      <div className="workspace-toolbar">
        <div className="segmented" role="tablist">
          {(['split', 'preview', 'code', 'files'] as View[]).map((option) => (
            <button
              key={option}
              type="button"
              role="tab"
              aria-selected={view === option}
              className={view === option ? 'active' : ''}
              onClick={() => setView(option)}
            >
              {t(`workspace.${option}`)}
            </button>
          ))}
        </div>
        <div className="workspace-toolbar-right">
          <select
            className="input inline-select"
            value={projectId}
            onChange={(event) => onProjectChange(event.target.value)}
            aria-label={t('workspace.chooseProject')}
          >
            {projects.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPreviewKey((key) => key + 1)}>
            <Icon name="refresh" size={14} /> {t('workspace.refresh')}
          </button>
          {projectId ? (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPublishOpen(true)}>
              <Icon name="github" size={14} /> {t('upgrade.publish')}
            </button>
          ) : null}
          <a className="btn btn-ghost btn-sm" href={previewSrc} target="_blank" rel="noreferrer">
            <Icon name="external" size={14} /> {t('workspace.openTab')}
          </a>
        </div>
      </div>

      <div className={`workspace-grid view-${view}`}>
        {view === 'preview' || view === 'split' ? (
          <section className="preview-pane">
            <iframe
              key={`${projectId}-${previewKey}`}
              title={t('workspace.preview')}
              src={previewToken ? previewSrc : undefined}
              sandbox="allow-scripts allow-forms allow-modals allow-popups"
              referrerPolicy="no-referrer"
            />
            <span className="preview-note">{t('workspace.previewNote')}</span>
          </section>
        ) : null}

        {view === 'files' || view === 'split' ? (
          <aside className="files-pane">
            <div className="files-head">
              <input
                className="input input-sm"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder={t('common.search')}
                aria-label={t('common.search')}
              />
            </div>
            <ul className="file-tree">
              {visibleFiles.map((file) => (
                <li key={file.path} className={file.path === activePath ? 'active' : ''}>
                  <button type="button" className="file-row" onClick={() => void openFile(file.path)}>
                    <Icon name="file" size={13} />
                    <span className="file-path">{file.path}</span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn sm file-delete"
                    aria-label={t('workspace.deleteFile')}
                    title={t('workspace.deleteFile')}
                    onClick={() => void deleteFile(file.path)}
                  >
                    <Icon name="trash" size={12} />
                  </button>
                </li>
              ))}
              {visibleFiles.length === 0 ? <li className="files-empty">{t('common.none')}</li> : null}
            </ul>
            <div className="new-file">
              <input
                className="input input-sm"
                value={newPath}
                onChange={(event) => setNewPath(event.target.value)}
                placeholder={t('workspace.filePath')}
                aria-label={t('workspace.filePath')}
              />
              <button type="button" className="btn btn-subtle btn-sm" onClick={() => void createFile()} disabled={creating || !newPath.trim()}>
                {creating ? <Spinner size={13} /> : <Icon name="plus" size={14} />}
                {t('workspace.newFile')}
              </button>
            </div>
          </aside>
        ) : null}

        {view === 'code' || view === 'split' ? (
          <section className="code-pane">
            <div className="code-toolbar">
              <span className="code-path">
                <Icon name="code" size={14} />
                {activePath ?? t('workspace.noFile')}
                {dirty ? <span className="dot-unsaved" title={t('workspace.unsaved')} /> : null}
              </span>
              <div className="code-toolbar-right">
                {fileLoading ? <Spinner size={13} /> : null}
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void save()}
                  disabled={!activePath || !dirty || saving}
                >
                  {saving ? <Spinner size={13} /> : <Icon name="check" size={14} />}
                  {t('workspace.saveFile')}
                </button>
              </div>
            </div>
            {activePath ? (
              <textarea
                ref={editorRef}
                className="code-editor"
                value={content}
                onChange={(event) => setContent(event.target.value)}
                spellCheck={false}
                aria-label={activePath}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === 's') {
                    event.preventDefault();
                    void save();
                  }
                  if (event.key === 'Tab') {
                    event.preventDefault();
                    const target = event.currentTarget;
                    const start = target.selectionStart;
                    const next = `${content.slice(0, start)}  ${content.slice(target.selectionEnd)}`;
                    setContent(next);
                    requestAnimationFrame(() => {
                      target.selectionStart = start + 2;
                      target.selectionEnd = start + 2;
                    });
                  }
                }}
              />
            ) : (
              <div className="code-empty">{t('workspace.noFile')}</div>
            )}
          </section>
        ) : null}
      </div>
      <GitHubPublishModal
        projectId={projectId ?? ''}
        projectName={project?.name}
        open={publishOpen && Boolean(projectId)}
        onClose={() => setPublishOpen(false)}
      />
    </div>
  );
}
