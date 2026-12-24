import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { db, logError } from '../db.js';
import { requireAuth } from '../auth.js';
import { asyncRoute, fail, nowIso, clamp, sanitizeRelPath } from '../util.js';
import { decryptSecret, encryptSecret, newId, randomToken } from '../crypto.js';
import { LIMITS } from '../env.js';
import { upsertProjectFile, listProjectFiles } from '../projectFiles.js';

export const githubRouter = Router();

const CONNECT_COOKIE = 'nova_gh_state';
const API = 'https://api.github.com';

function connectCredentials(): { clientId: string; clientSecret: string } | null {
  const clientId = process.env.GITHUB_CONNECT_CLIENT_ID || '';
  const clientSecret = process.env.GITHUB_CONNECT_CLIENT_SECRET || '';
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

function baseUrl(req: { headers: Record<string, unknown>; protocol?: string; get: (name: string) => string | undefined }): string {
  const proto = String((req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0] ?? req.protocol ?? 'https').trim();
  const host = String((req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0] ?? req.get('host') ?? '').trim();
  return `${proto}://${host}`;
}

function connectionFor(userId: string) {
  return db.prepare('SELECT * FROM github_connections WHERE user_id = ?').get(userId) as
    | { user_id: string; login: string; access_token_enc: string; scope: string | null; connected_at: string }
    | undefined;
}

async function githubFetch(token: string, path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'nova-ai-studio',
      ...(init?.headers ?? {}),
    },
  });
  if (response.status === 401) throw Object.assign(new Error('GitHub rejected the stored token. Reconnect your GitHub account.'), { status: 401 });
  if (response.status === 403 || response.status === 429) {
    const remaining = response.headers.get('x-ratelimit-remaining');
    throw Object.assign(
      new Error(remaining === '0' ? 'GitHub API rate limit reached. Please retry later.' : 'GitHub denied access to this resource.'),
      { status: 429 },
    );
  }
  if (response.status === 404) throw Object.assign(new Error('Repository or path not found, or your account cannot access it.'), { status: 404 });
  if (!response.ok) throw Object.assign(new Error(`GitHub request failed (${response.status})`), { status: 502 });
  return response;
}

githubRouter.get(
  '/github/status',
  requireAuth,
  asyncRoute(async (req, res) => {
    const connection = connectionFor(req.user!.id);
    res.json({
      configured: Boolean(connectCredentials()),
      connected: Boolean(connection),
      login: connection?.login ?? null,
      scope: connection?.scope ?? null,
      connectedAt: connection?.connected_at ?? null,
    });
  }),
);

githubRouter.get(
  '/github/connect',
  requireAuth,
  asyncRoute(async (req, res) => {
    const credentials = connectCredentials();
    if (!credentials) {
      fail(
        503,
        'GitHub repository import is not configured. An administrator must set GITHUB_CONNECT_CLIENT_ID and GITHUB_CONNECT_CLIENT_SECRET with callback URL /api/github/callback.',
        'github_not_configured',
      );
    }
    const state = randomToken(16);
    res.setHeader('Set-Cookie', `${CONNECT_COOKIE}=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`);
    const url = `https://github.com/login/oauth/authorize?${new URLSearchParams({
      client_id: credentials!.clientId,
      redirect_uri: `${baseUrl(req)}/api/github/callback`,
      scope: 'repo read:user',
      state,
    })}`;
    res.json({ authorizeUrl: url });
  }),
);

githubRouter.get(
  '/github/callback',
  asyncRoute(async (req, res) => {
    const credentials = connectCredentials();
    if (!credentials) {
      res.redirect('/?github=not_configured');
      return;
    }
    const cookieHeader = req.headers.cookie ?? '';
    const cookieState = new RegExp(`${CONNECT_COOKIE}=([^;]+)`).exec(cookieHeader)?.[1];
    const state = String(req.query.state ?? '');
    if (!cookieState || cookieState !== state) {
      res.redirect('/?github=invalid_state');
      return;
    }
    const code = String(req.query.code ?? '');
    if (!code) {
      res.redirect('/?github=denied');
      return;
    }
    // Identify the signed-in user from the session cookie: the callback is a top-level navigation.
    const { sessionUser } = await import('../auth.js');
    const token = /nova_session=([^;]+)/.exec(cookieHeader)?.[1];
    const session = sessionUser(token ? decodeURIComponent(token) : undefined);
    if (!session) {
      res.redirect('/?github=signin_required');
      return;
    }
    try {
      const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          code,
          client_id: credentials.clientId,
          client_secret: credentials.clientSecret,
          redirect_uri: `${baseUrl(req)}/api/github/callback`,
        }),
      });
      const data = (await tokenResponse.json()) as { access_token?: string; scope?: string; error_description?: string };
      if (!data.access_token) throw new Error(data.error_description || 'GitHub did not return an access token');
      const profileResponse = await githubFetch(data.access_token, '/user');
      const profile = (await profileResponse.json()) as { login: string };
      db.prepare(
        `INSERT INTO github_connections (user_id, login, access_token_enc, scope, connected_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET login = excluded.login, access_token_enc = excluded.access_token_enc,
           scope = excluded.scope, connected_at = excluded.connected_at`,
      ).run(session.user.id, profile.login, encryptSecret(data.access_token), data.scope ?? null, nowIso());
      res.setHeader('Set-Cookie', `${CONNECT_COOKIE}=; Path=/; Max-Age=0`);
      res.redirect('/?github=connected');
    } catch (err) {
      logError('github.connect', err instanceof Error ? err.message : String(err), null, session.user.id);
      res.redirect(`/?github=error&message=${encodeURIComponent(err instanceof Error ? err.message : 'unknown error')}`);
    }
  }),
);

githubRouter.delete(
  '/github/connection',
  requireAuth,
  asyncRoute(async (req, res) => {
    db.prepare('DELETE FROM github_connections WHERE user_id = ?').run(req.user!.id);
    res.json({ ok: true });
  }),
);

githubRouter.get(
  '/github/repos',
  requireAuth,
  asyncRoute(async (req, res) => {
    const connection = connectionFor(req.user!.id);
    if (!connection) fail(400, 'Connect your GitHub account first', 'github_not_connected');
    const token = decryptSecret(connection!.access_token_enc);
    if (!token) fail(400, 'The stored GitHub token cannot be decrypted. Reconnect your account.', 'github_token_invalid');
    const page = clamp(Number(req.query.page ?? 1), 1, 50);
    const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const path = search
      ? `/search/repositories?q=${encodeURIComponent(`${search} user:${connection!.login}`)}&per_page=30&page=${page}`
      : `/user/repos?per_page=30&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`;
    const response = await githubFetch(token!, path);
    const payload = (await response.json()) as unknown;
    const items = Array.isArray(payload)
      ? (payload as Array<Record<string, unknown>>)
      : ((payload as { items?: Array<Record<string, unknown>> }).items ?? []);
    res.json({
      page,
      repos: items.map((repo) => ({
        id: repo.id,
        name: repo.name,
        fullName: repo.full_name,
        owner: (repo.owner as { login?: string } | undefined)?.login ?? '',
        private: Boolean(repo.private),
        defaultBranch: repo.default_branch,
        description: repo.description,
        updatedAt: repo.updated_at,
        language: repo.language,
        sizeKb: repo.size,
      })),
    });
  }),
);

githubRouter.get(
  '/github/repos/:owner/:repo/tree',
  requireAuth,
  asyncRoute(async (req, res) => {
    const connection = connectionFor(req.user!.id);
    if (!connection) fail(400, 'Connect your GitHub account first', 'github_not_connected');
    const token = decryptSecret(connection!.access_token_enc);
    if (!token) fail(400, 'The stored GitHub token cannot be decrypted. Reconnect your account.', 'github_token_invalid');
    const { owner, repo } = req.params;
    const ref = typeof req.query.ref === 'string' && req.query.ref ? req.query.ref : undefined;
    let branch = ref;
    if (!branch) {
      const repoResponse = await githubFetch(token!, `/repos/${owner}/${repo}`);
      branch = ((await repoResponse.json()) as { default_branch: string }).default_branch;
    }
    const treeResponse = await githubFetch(token!, `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch!)}?recursive=1`);
    const tree = (await treeResponse.json()) as {
      truncated: boolean;
      tree: Array<{ path: string; type: string; size?: number; sha: string }>;
    };
    const files = tree.tree.filter((entry) => entry.type === 'blob');
    res.json({
      ref: branch,
      truncated: tree.truncated,
      total: files.length,
      files: files.slice(0, LIMITS.maxGithubFiles).map((file) => ({ path: file.path, size: file.size ?? 0 })),
    });
  }),
);

const importSchema = z.object({
  owner: z.string().min(1).max(120),
  repo: z.string().min(1).max(200),
  ref: z.string().max(200).optional(),
  paths: z.array(z.string().max(400)).max(5000).optional(),
  name: z.string().max(120).optional(),
});

const BINARY_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'tiff', 'psd', 'mp4', 'mov', 'avi', 'mkv', 'webm', 'mp3', 'wav', 'ogg',
  'woff', 'woff2', 'ttf', 'otf', 'eot', 'zip', 'gz', 'tar', 'rar', '7z', 'pdf', 'exe', 'dll', 'so', 'dylib', 'class', 'jar',
  'bin', 'dat', 'sqlite', 'db', 'node', 'wasm',
]);
const SKIP_SEGMENTS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.cache', 'vendor', 'coverage', '__pycache__', '.venv', 'venv']);

function shouldSkip(filePath: string): boolean {
  const segments = filePath.split('/');
  if (segments.some((segment) => SKIP_SEGMENTS.has(segment))) return true;
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  return BINARY_EXT.has(ext);
}

githubRouter.post(
  '/github/import',
  requireAuth,
  asyncRoute(async (req, res) => {
    const connection = connectionFor(req.user!.id);
    if (!connection) fail(400, 'Connect your GitHub account first', 'github_not_connected');
    const token = decryptSecret(connection!.access_token_enc);
    if (!token) fail(400, 'The stored GitHub token cannot be decrypted. Reconnect your account.', 'github_token_invalid');
    const parsed = importSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'A repository owner and name are required', 'invalid_input');
    const { owner, repo } = parsed.data;

    const projectId = newId('prj');
    const jobId = newId('imp');
    const now = nowIso();
    const projectName = parsed.data.name?.trim() || `${owner}/${repo}`.slice(0, 120);
    db.prepare(
      `INSERT INTO projects (id, owner_id, name, description, template, preview_path, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'github', 'index.html', ?, ?)`,
    ).run(projectId, req.user!.id, projectName, `Imported from GitHub ${owner}/${repo}`, now, now);
    db.prepare(
      `INSERT INTO import_jobs (id, owner_id, kind, status, progress, total, message, project_id, created_at, updated_at)
       VALUES (?, ?, 'github', 'queued', 0, 0, 'Queued', ?, ?, ?)`,
    ).run(jobId, req.user!.id, projectId, now, now);

    res.status(202).json({ jobId, projectId });

    void runImport({
      jobId,
      projectId,
      owner,
      repo,
      ref: parsed.data.ref,
      paths: parsed.data.paths,
      token: token!,
      userId: req.user!.id,
    });
  }),
);

githubRouter.get(
  '/github/import/:jobId',
  requireAuth,
  asyncRoute(async (req, res) => {
    const job = db.prepare('SELECT * FROM import_jobs WHERE id = ? AND owner_id = ?').get(req.params.jobId, req.user!.id) as
      | { id: string; status: string; progress: number; total: number; message: string | null; project_id: string | null; updated_at: string }
      | undefined;
    if (!job) fail(404, 'Import job not found', 'job_not_found');
    res.json({ job });
  }),
);

/* ------------------------------------------------------------------ */
/* Publish project files back to GitHub (Git Data API, no clone)      */
/* ------------------------------------------------------------------ */

type ProjectFileRow = { path: string; content: string; size: number; is_binary: number };

function gitBlobSha(content: string): string {
  const buffer = Buffer.from(content, 'utf8');
  return crypto.createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex');
}

function publishableFiles(projectId: string, ownerId: string): ProjectFileRow[] {
  const project = db.prepare('SELECT id FROM projects WHERE id = ? AND owner_id = ?').get(projectId, ownerId);
  if (!project) fail(404, 'Project not found', 'project_not_found');
  return db
    .prepare('SELECT path, content, size, is_binary FROM project_files WHERE project_id = ? AND is_binary = 0 ORDER BY path ASC LIMIT 5000')
    .all(projectId) as ProjectFileRow[];
}

async function remoteBranchHead(token: string, owner: string, repo: string, branch: string): Promise<{ sha: string; treeSha: string | null } | null> {
  const refResponse = await fetch(`${API}/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(branch)}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'nova-ai-studio',
    },
  });
  if (refResponse.status === 404) return null;
  if (refResponse.status === 401) fail(401, 'GitHub rejected the stored token. Reconnect your GitHub account.', 'github_token_invalid');
  if (refResponse.status === 403 || refResponse.status === 429) fail(429, 'GitHub denied access or rate limit reached.', 'github_rate_limited');
  if (!refResponse.ok) fail(502, `GitHub request failed (${refResponse.status})`, 'github_error');
  const ref = (await refResponse.json()) as { object?: { sha?: string } };
  const sha = ref.object?.sha;
  if (!sha) return null;
  const commitResponse = await githubFetch(token, `/repos/${owner}/${repo}/git/commits/${sha}`);
  const commit = (await commitResponse.json()) as { tree?: { sha?: string } };
  return { sha, treeSha: commit.tree?.sha ?? null };
}

async function buildPublishPlan(token: string, owner: string, repo: string, branch: string | null, files: ProjectFileRow[]) {
  let targetBranch = branch;
  let repoInfo: { default_branch?: string; permissions?: { push?: boolean } } | null = null;
  try {
    const repoResponse = await githubFetch(token, `/repos/${owner}/${repo}`);
    repoInfo = (await repoResponse.json()) as { default_branch?: string; permissions?: { push?: boolean } };
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status !== 404) throw err;
  }
  if (!targetBranch) targetBranch = repoInfo?.default_branch || 'main';

  const remotePaths = new Map<string, { sha: string }>();
  const head = repoInfo ? await remoteBranchHead(token, owner, repo, targetBranch) : null;
  if (head?.treeSha) {
    const treeResponse = await githubFetch(token, `/repos/${owner}/${repo}/git/trees/${head.treeSha}?recursive=1`);
    const tree = (await treeResponse.json()) as { tree: Array<{ path: string; type: string; mode: string; sha: string }> };
    for (const entry of tree.tree) {
      if (entry.type === 'blob' && entry.mode !== '120000') remotePaths.set(entry.path, { sha: entry.sha });
    }
  }

  const added: Array<{ path: string; size: number }> = [];
  const modified: Array<{ path: string; size: number }> = [];
  const unchanged: string[] = [];
  const localPaths = new Set<string>();
  for (const file of files) {
    localPaths.add(file.path);
    const localSha = gitBlobSha(file.content);
    const remote = remotePaths.get(file.path);
    if (!remote) added.push({ path: file.path, size: file.size });
    else if (remote.sha !== localSha) modified.push({ path: file.path, size: file.size });
    else unchanged.push(file.path);
  }
  const deleted = [...remotePaths.keys()].filter((p) => !localPaths.has(p)).map((p) => ({ path: p }));
  return { branch: targetBranch, repoExists: Boolean(repoInfo), head, added, modified, deleted, unchanged, canPush: repoInfo?.permissions?.push !== false };
}

githubRouter.get(
  '/github/repos/:owner/:repo/branches',
  requireAuth,
  asyncRoute(async (req, res) => {
    const connection = connectionFor(req.user!.id);
    if (!connection) fail(400, 'Connect your GitHub account first', 'github_not_connected');
    const token = decryptSecret(connection!.access_token_enc);
    if (!token) fail(400, 'The stored GitHub token cannot be decrypted. Reconnect your account.', 'github_token_invalid');
    const response = await githubFetch(token!, `/repos/${req.params.owner}/${req.params.repo}/branches?per_page=100`);
    const branches = (await response.json()) as Array<{ name: string; protected?: boolean }>;
    res.json({ branches: branches.map((b) => ({ name: b.name, protected: Boolean(b.protected) })) });
  }),
);

githubRouter.post(
  '/github/publish/preview',
  requireAuth,
  asyncRoute(async (req, res) => {
    const connection = connectionFor(req.user!.id);
    if (!connection) fail(400, 'Connect your GitHub account first', 'github_not_connected');
    const token = decryptSecret(connection!.access_token_enc);
    if (!token) fail(400, 'The stored GitHub token cannot be decrypted. Reconnect your account.', 'github_token_invalid');
    const schema = z.object({
      projectId: z.string().min(1).max(64),
      owner: z.string().min(1).max(120),
      repo: z.string().min(1).max(200),
      branch: z.string().min(1).max(200).optional(),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'Project, repository owner and name are required', 'invalid_input');
    const files = publishableFiles(parsed.data.projectId, req.user!.id);
    if (files.length === 0) fail(400, 'The project has no text files to publish', 'empty_project');
    const plan = await buildPublishPlan(token!, parsed.data.owner, parsed.data.repo, parsed.data.branch ?? null, files);
    res.json({ ...plan, total: files.length });
  }),
);

githubRouter.post(
  '/github/publish',
  requireAuth,
  asyncRoute(async (req, res) => {
    const connection = connectionFor(req.user!.id);
    if (!connection) fail(400, 'Connect your GitHub account first', 'github_not_connected');
    const token = decryptSecret(connection!.access_token_enc);
    if (!token) fail(400, 'The stored GitHub token cannot be decrypted. Reconnect your account.', 'github_token_invalid');
    const schema = z.object({
      projectId: z.string().min(1).max(64),
      owner: z.string().min(1).max(120),
      repo: z.string().min(1).max(200),
      branch: z.string().min(1).max(200).optional(),
      message: z.string().min(1).max(300).optional(),
      confirm: z.literal(true),
      createRepo: z.boolean().optional(),
      private: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'Confirm publishing with a project, repository and confirm=true', 'invalid_input');
    const { owner, repo, projectId } = parsed.data;
    const files = publishableFiles(projectId, req.user!.id);
    if (files.length === 0) fail(400, 'The project has no text files to publish', 'empty_project');

    if (parsed.data.createRepo) {
      const existing = await fetch(`${API}/repos/${owner}/${repo}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'nova-ai-studio' },
      });
      if (existing.status === 404) {
        const createResponse = await fetch(`${API}/user/repos`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'nova-ai-studio',
          },
          body: JSON.stringify({ name: repo, private: Boolean(parsed.data.private), auto_init: true }),
        });
        if (!createResponse.ok) {
          const payload = (await createResponse.json().catch(() => ({}))) as { message?: string };
          fail(createResponse.status === 422 ? 409 : 502, payload.message || `GitHub repository creation failed (${createResponse.status})`, 'github_create_failed');
        }
      } else if (!existing.ok) {
        fail(502, `GitHub repository lookup failed (${existing.status})`, 'github_error');
      }
    }

    const plan = await buildPublishPlan(token!, owner, repo, parsed.data.branch ?? null, files);
    const branch = plan.branch;
    const changes = [...plan.added.map((f) => ({ ...f, kind: 'added' })), ...plan.modified.map((f) => ({ ...f, kind: 'modified' })), ...plan.deleted.map((f) => ({ path: f.path, size: 0, kind: 'deleted' }))];
    if (changes.length === 0) {
      res.json({ ok: true, noChanges: true, branch, commitSha: plan.head?.sha ?? null, htmlUrl: `https://github.com/${owner}/${repo}` });
      return;
    }

    let baseTree: string | undefined = undefined;
    let parentSha: string | undefined = undefined;
    if (plan.head?.treeSha) {
      baseTree = plan.head.treeSha;
      parentSha = plan.head.sha;
    } else if (plan.repoExists) {
      // New branch from the default branch's current head.
      const repoResponse = await githubFetch(token!, `/repos/${owner}/${repo}`);
      const info = (await repoResponse.json()) as { default_branch: string };
      const defaultHead = await remoteBranchHead(token!, owner, repo, info.default_branch);
      if (defaultHead?.treeSha) {
        baseTree = defaultHead.treeSha;
        parentSha = defaultHead.sha;
      }
    }

    const treeEntries: Array<Record<string, unknown>> = [];
    const filesToWrite = files.filter((file) => changes.some((c) => c.path === file.path && c.kind !== 'deleted'));
    for (const file of filesToWrite) {
      const blobResponse = await githubFetch(token!, `/repos/${owner}/${repo}/git/blobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: file.content, encoding: 'utf-8' }),
      });
      const blob = (await blobResponse.json()) as { sha: string };
      treeEntries.push({ path: file.path.replace(/^\/+/, ''), mode: '100644', type: 'blob', sha: blob.sha });
    }
    for (const del of plan.deleted) {
      treeEntries.push({ path: del.path, mode: '100644', type: 'blob', sha: null });
    }

    const treeResponse = await githubFetch(token!, `/repos/${owner}/${repo}/git/trees`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ base_tree: baseTree, tree: treeEntries }),
    });
    const tree = (await treeResponse.json()) as { sha: string };
    const message = parsed.data.message?.trim() || `Publish project from NOVA (${new Date().toISOString()})`;
    const commitResponse = await githubFetch(token!, `/repos/${owner}/${repo}/git/commits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, tree: tree.sha, parents: parentSha ? [parentSha] : [] }),
    });
    const commit = (await commitResponse.json()) as { sha: string };

    if (plan.head) {
      await githubFetch(token!, `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sha: commit.sha, force: false }),
      });
    } else {
      await githubFetch(token!, `/repos/${owner}/${repo}/git/refs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit.sha }),
      });
    }

    res.json({
      ok: true,
      branch,
      commitSha: commit.sha,
      htmlUrl: `https://github.com/${owner}/${repo}/tree/${encodeURIComponent(branch)}`,
      added: plan.added.length,
      modified: plan.modified.length,
      deleted: plan.deleted.length,
    });
  }),
);

async function runImport(args: {
  jobId: string;
  projectId: string;
  owner: string;
  repo: string;
  ref?: string;
  paths?: string[];
  token: string;
  userId: string;
}): Promise<void> {
  const update = (fields: { status?: string; progress?: number; total?: number; message?: string }) => {
    db.prepare(
      `UPDATE import_jobs SET status = COALESCE(?, status), progress = COALESCE(?, progress), total = COALESCE(?, total),
       message = COALESCE(?, message), updated_at = ? WHERE id = ?`,
    ).run(fields.status ?? null, fields.progress ?? null, fields.total ?? null, fields.message ?? null, nowIso(), args.jobId);
  };

  try {
    update({ status: 'running', message: 'Reading repository tree' });
    let ref = args.ref;
    if (!ref) {
      const repoResponse = await githubFetch(args.token, `/repos/${args.owner}/${args.repo}`);
      ref = ((await repoResponse.json()) as { default_branch: string }).default_branch;
    }
    const treeResponse = await githubFetch(args.token, `/repos/${args.owner}/${args.repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
    const tree = (await treeResponse.json()) as { tree: Array<{ path: string; type: string; size?: number; sha: string }> };
    const selectedPaths = args.paths && args.paths.length > 0 ? new Set(args.paths.map((p) => p.replace(/^\/+/, ''))) : null;
    let candidates = tree.tree.filter((entry) => entry.type === 'blob' && !shouldSkip(entry.path));
    if (selectedPaths) candidates = candidates.filter((entry) => selectedPaths.has(entry.path));
    let totalBytes = 0;
    const accepted: Array<{ path: string; sha: string; size: number }> = [];
    for (const entry of candidates) {
      const size = entry.size ?? 0;
      if (size > LIMITS.maxGithubFileBytes) continue;
      if (totalBytes + size > LIMITS.maxGithubRepoBytes) break;
      if (accepted.length >= LIMITS.maxGithubFiles) break;
      totalBytes += size;
      accepted.push({ path: entry.path, sha: entry.sha, size });
    }
    update({ total: accepted.length, message: `Importing ${accepted.length} files` });

    let imported = 0;
    const concurrency = 5;
    let cursor = 0;
    const worker = async () => {
      while (cursor < accepted.length) {
        const index = cursor;
        cursor += 1;
        const entry = accepted[index];
        try {
          const blobResponse = await githubFetch(args.token, `/repos/${args.owner}/${args.repo}/git/blobs/${entry.sha}`, {
            headers: { Accept: 'application/vnd.github.raw' },
          });
          const content = await blobResponse.text();
          upsertProjectFile(args.projectId, sanitizeRelPath(entry.path), content);
        } catch (err) {
          logError('github.import_file', err instanceof Error ? err.message : String(err), { path: entry.path }, args.userId);
        }
        imported += 1;
        if (imported % 5 === 0 || imported === accepted.length) update({ progress: imported });
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, accepted.length || 1) }, worker));

    const files = listProjectFiles(args.projectId);
    const preview =
      files.find((file) => file.path === 'index.html')?.path ??
      files.find((file) => file.path.endsWith('.html'))?.path ??
      files.find((file) => file.path === 'README.md')?.path ??
      'index.html';
    db.prepare('UPDATE projects SET preview_path = ?, updated_at = ? WHERE id = ?').run(preview, nowIso(), args.projectId);
    update({
      status: 'complete',
      progress: imported,
      total: accepted.length,
      message: `Imported ${imported} of ${accepted.length} files`,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Import failed';
    logError('github.import', message, { owner: args.owner, repo: args.repo }, args.userId);
    update({ status: 'error', message });
  }
}
