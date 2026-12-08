import { Router } from 'express';
import { z } from 'zod';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db, getSetting, logError } from '../db.js';
import { requireAuth } from '../auth.js';
import { asyncRoute, fail, nowIso, clamp, sanitizeRelPath, isProbablyBinary } from '../util.js';
import {
  createProject,
  deleteProjectFile,
  getProjectFile,
  listProjectFiles,
  projectStats,
  requireProject,
  upsertProjectFile,
} from '../projectFiles.js';
import { TEMPLATES, TEMPLATE_KEYS } from '../templates.js';
import { LIMITS, UPLOAD_DIR, SECRET_KEY } from '../env.js';

export const projectsRouter = Router();
projectsRouter.use(requireAuth);

projectsRouter.get(
  '/templates',
  asyncRoute(async (_req, res) => {
    res.json({
      templates: TEMPLATE_KEYS.map((key) => ({
        key,
        name: TEMPLATES[key].name,
        description: TEMPLATES[key].description,
        files: TEMPLATES[key].files.length,
      })),
    });
  }),
);

projectsRouter.get(
  '/projects',
  asyncRoute(async (req, res) => {
    const limit = clamp(Number(req.query.limit ?? 24), 1, 100);
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
    const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const rows = db
      .prepare(
        `SELECT p.*, (SELECT COUNT(*) FROM project_files f WHERE f.project_id = p.id) AS file_count,
                (SELECT COUNT(*) FROM conversations c WHERE c.project_id = p.id) AS conversation_count
         FROM projects p WHERE p.owner_id = ? ${search ? 'AND p.name LIKE ?' : ''}
         ORDER BY p.updated_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...(search ? [req.user!.id, `%${search}%`, limit, offset] : [req.user!.id, limit, offset]));
    const total = (db.prepare('SELECT COUNT(*) AS n FROM projects WHERE owner_id = ?').get(req.user!.id) as { n: number }).n;
    res.json({ projects: rows, total, limit, offset });
  }),
);

const createSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).optional(),
  template: z.string().max(40).optional(),
});

projectsRouter.post(
  '/projects',
  asyncRoute(async (req, res) => {
    const parsed = createSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'A project name is required', 'invalid_input');
    if (parsed.data.template && !TEMPLATES[parsed.data.template]) fail(400, 'Unknown project template', 'invalid_template');
    const project = createProject(req.user!.id, parsed.data);
    res.status(201).json({ project, files: listProjectFiles(project.id) });
  }),
);

projectsRouter.get(
  '/projects/:id',
  asyncRoute(async (req, res) => {
    const project = requireProject(String(req.params.id), req.user!.id);
    res.json({ project, files: listProjectFiles(project.id), stats: projectStats(project.id) });
  }),
);

projectsRouter.patch(
  '/projects/:id',
  asyncRoute(async (req, res) => {
    const project = requireProject(String(req.params.id), req.user!.id);
    const schema = z.object({
      name: z.string().min(1).max(120).optional(),
      description: z.string().max(2000).optional(),
      previewPath: z.string().max(300).optional(),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'Invalid project update', 'invalid_input');
    db.prepare('UPDATE projects SET name = ?, description = ?, preview_path = ?, updated_at = ? WHERE id = ?').run(
      parsed.data.name?.trim() || project.name,
      parsed.data.description ?? project.description,
      parsed.data.previewPath ? sanitizeRelPath(parsed.data.previewPath) : project.preview_path,
      nowIso(),
      project.id,
    );
    res.json({ project: requireProject(project.id, req.user!.id) });
  }),
);

projectsRouter.delete(
  '/projects/:id',
  asyncRoute(async (req, res) => {
    const project = requireProject(String(req.params.id), req.user!.id);
    db.prepare('DELETE FROM projects WHERE id = ?').run(project.id);
    res.json({ ok: true });
  }),
);

projectsRouter.get(
  '/projects/:id/preview-token',
  asyncRoute(async (req, res) => {
    const project = requireProject(String(req.params.id), req.user!.id);
    res.json({
      token: createPreviewToken(project.id, req.user!.id),
      path: project.preview_path,
      expiresInMs: PREVIEW_TOKEN_TTL_MS,
    });
  }),
);

projectsRouter.get(
  '/projects/:id/files',
  asyncRoute(async (req, res) => {
    const project = requireProject(String(req.params.id), req.user!.id);
    res.json({ files: listProjectFiles(project.id), stats: projectStats(project.id) });
  }),
);

projectsRouter.get(
  '/projects/:id/file',
  asyncRoute(async (req, res) => {
    const project = requireProject(String(req.params.id), req.user!.id);
    const relPath = sanitizeRelPath(String(req.query.path ?? ''));
    const file = getProjectFile(project.id, relPath);
    if (!file) fail(404, 'File not found in this project', 'file_not_found');
    res.json({ file });
  }),
);

const writeSchema = z.object({ path: z.string().min(1).max(300), content: z.string().max(2_000_000) });

projectsRouter.put(
  '/projects/:id/file',
  asyncRoute(async (req, res) => {
    const project = requireProject(String(req.params.id), req.user!.id);
    const parsed = writeSchema.safeParse(req.body ?? {});
    if (!parsed.success) fail(400, 'A file path and content are required', 'invalid_input');
    const result = upsertProjectFile(project.id, parsed.data.path, parsed.data.content);
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(nowIso(), project.id);
    res.json({ file: { path: result.path, size: result.size } });
  }),
);

projectsRouter.delete(
  '/projects/:id/file',
  asyncRoute(async (req, res) => {
    const project = requireProject(String(req.params.id), req.user!.id);
    const relPath = sanitizeRelPath(String(req.query.path ?? ''));
    if (relPath === project.preview_path) fail(400, 'The preview entry file cannot be deleted', 'protected_file');
    deleteProjectFile(project.id, relPath);
    res.json({ ok: true });
  }),
);

/** Serves generated project files to the sandboxed preview iframe. */
export const previewRouter = Router();

const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
  mp4: 'video/mp4',
  webm: 'video/webm',
  woff2: 'font/woff2',
};

previewRouter.get('/:projectId/*splat', asyncRoute(async (req, res) => {
  const projectId = String(req.params.projectId);
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as
    | { id: string; owner_id: string; preview_path: string }
    | undefined;
  if (!project) {
    res.status(404).type('text/plain').send('Preview not found');
    return;
  }
  const cookieHeader = req.headers.cookie ?? '';
  const token = /nova_session=([^;]+)/.exec(cookieHeader)?.[1];
  if (!token) {
    res.status(401).type('text/plain').send('Sign in to view this preview');
    return;
  }
  const session = (await import('../auth.js')).sessionUser(decodeURIComponent(token));
  if (!session || (session.user.id !== project.owner_id && session.user.role === 'user')) {
    res.status(403).type('text/plain').send('This preview belongs to another account');
    return;
  }
  const rawPath = Array.isArray(req.params.splat) ? req.params.splat.join('/') : String(req.params.splat ?? '');
  let relPath = rawPath.replace(/^\/+/, '');
  if (!relPath) relPath = project.preview_path;
  const file = getProjectFile(project.id, sanitizeRelPath(relPath));
  if (!file) {
    const fallback = getProjectFile(project.id, project.preview_path);
    if (!fallback) {
      res.status(404).type('text/html').send('<!doctype html><meta charset="utf-8"><body style="background:#07080d;color:#e8ecf6;font-family:system-ui;padding:40px">This project has no preview file yet. Ask NOVA to create one.</body>');
      return;
    }
    res.setHeader('Content-Type', MIME.html);
    res.send(fallback.content);
    return;
  }
  const ext = file.path.split('.').pop()?.toLowerCase() ?? '';
  res.setHeader('Content-Type', MIME[ext] ?? 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval' https:; frame-ancestors 'self'",
  );
  res.send(file.content);
}));

/** Uploaded-file streaming with ownership checks (used by the workspace file list). */
export const mediaRouter = Router();
mediaRouter.use(requireAuth);

mediaRouter.get(
  '/media/:uploadId',
  asyncRoute(async (req, res) => {
    const row = db.prepare('SELECT * FROM uploads WHERE id = ?').get(req.params.uploadId) as
      | { id: string; owner_id: string; stored_name: string; mime: string; filename: string; size: number }
      | undefined;
    if (!row) fail(404, 'File not found', 'upload_not_found');
    if (row.owner_id !== req.user!.id && req.user!.role === 'user') fail(403, 'This file belongs to another account', 'forbidden');
    const full = path.join(UPLOAD_DIR, row.stored_name);
    if (!fs.existsSync(full)) fail(410, 'The stored file is no longer available', 'file_missing');
    res.setHeader('Content-Type', row.mime);
    res.setHeader('Content-Disposition', `inline; filename="${row.filename.replace(/"/g, '')}"`);
    res.setHeader('Cache-Control', 'private, max-age=300');
    const stat = fs.statSync(full);
    const range = req.headers.range;
    if (range && row.mime.startsWith('video/')) {
      const match = /bytes=(\d*)-(\d*)/.exec(range);
      const start = match?.[1] ? Number(match[1]) : 0;
      const end = match?.[2] ? Number(match[2]) : Math.min(start + LIMITS.maxUploadBytes - 1, stat.size - 1);
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Length', String(end - start + 1));
      fs.createReadStream(full, { start, end }).pipe(res);
      return;
    }
    res.setHeader('Content-Length', String(stat.size));
    fs.createReadStream(full).pipe(res);
  }),
);

export const projectHelpers = { isProbablyBinary, logError, getSetting };
