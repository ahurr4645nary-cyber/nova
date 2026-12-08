import { Router } from 'express';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import { db, getSetting, logError } from '../db.js';
import { requireAuth } from '../auth.js';
import { asyncRoute, fail, nowIso, clamp, humanBytes, sanitizeRelPath } from '../util.js';
import { newId, randomToken } from '../crypto.js';
import { LIMITS, UPLOAD_DIR } from '../env.js';
import { upsertProjectFile } from '../projectFiles.js';

export const uploadsRouter = Router();
uploadsRouter.use(requireAuth);

const storage = multer.diskStorage({
  destination: (_req, _file, callback) => {
    fs.mkdir(UPLOAD_DIR, { recursive: true }, (err) => callback(err, UPLOAD_DIR));
  },
  filename: (_req, file, callback) => {
    const ext = path.extname(file.originalname).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 10);
    callback(null, `${Date.now().toString(36)}-${randomToken(8)}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: LIMITS.maxUploadBytes, files: 8 },
  fileFilter: (_req, file, callback) => {
    const blocked = /\.(exe|dll|bat|cmd|sh|msi|com|scr)$/i.test(file.originalname);
    if (blocked) {
      callback(new Error('Executable files are not allowed'));
      return;
    }
    callback(null, true);
  },
});

function classify(mime: string, filename: string): 'image' | 'video' | 'audio' | 'document' | 'code' | 'archive' | 'other' {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (/zip|x-tar|gzip|compressed/.test(mime)) return 'archive';
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  if (['ts', 'tsx', 'js', 'jsx', 'json', 'css', 'scss', 'html', 'py', 'rb', 'go', 'rs', 'java', 'php', 'sql', 'sh', 'yml', 'yaml', 'toml'].includes(ext)) return 'code';
  if (['pdf', 'doc', 'docx', 'txt', 'md', 'csv', 'rtf', 'ppt', 'pptx', 'xls', 'xlsx'].includes(ext) || mime.startsWith('text/')) return 'document';
  return 'other';
}

uploadsRouter.post(
  '/uploads',
  (req, res, next) => {
    upload.array('files', 8)(req, res, (err: unknown) => {
      if (err) {
        const message = err instanceof Error ? err.message : 'Upload failed';
        const tooLarge = /File too large/i.test(message);
        fail(tooLarge ? 413 : 400, tooLarge ? `Files must be ${humanBytes(LIMITS.maxUploadBytes)} or smaller` : message, 'upload_rejected');
      }
      next();
    });
  },
  asyncRoute(async (req, res) => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    if (files.length === 0) fail(400, 'No files were uploaded', 'no_files');
    const projectId = typeof req.body?.projectId === 'string' && req.body.projectId ? req.body.projectId : null;
    const conversationId = typeof req.body?.conversationId === 'string' && req.body.conversationId ? req.body.conversationId : null;
    if (projectId) {
      const project = db.prepare('SELECT id FROM projects WHERE id = ? AND owner_id = ?').get(projectId, req.user!.id);
      if (!project) fail(404, 'Project not found', 'project_not_found');
    }
    if (conversationId) {
      const conversation = db.prepare('SELECT id FROM conversations WHERE id = ? AND owner_id = ?').get(conversationId, req.user!.id);
      if (!conversation) fail(404, 'Conversation not found', 'conversation_not_found');
    }
    const stored = files.map((file) => {
      const id = newId('upl');
      const kind = classify(file.mimetype || 'application/octet-stream', file.originalname);
      db.prepare(
        `INSERT INTO uploads (id, owner_id, project_id, conversation_id, filename, stored_name, mime, size, kind, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        req.user!.id,
        projectId,
        conversationId,
        path.basename(file.originalname).slice(0, 200),
        file.filename,
        file.mimetype || 'application/octet-stream',
        file.size,
        kind,
        nowIso(),
      );
      return {
        id,
        filename: path.basename(file.originalname),
        mime: file.mimetype,
        size: file.size,
        kind,
        url: `/api/media/${id}`,
      };
    });
    res.status(201).json({ uploads: stored, limitBytes: LIMITS.maxUploadBytes });
  }),
);

uploadsRouter.get(
  '/uploads',
  asyncRoute(async (req, res) => {
    const limit = clamp(Number(req.query.limit ?? 30), 1, 100);
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
    const rows = db
      .prepare('SELECT id, filename, mime, size, kind, project_id, conversation_id, created_at FROM uploads WHERE owner_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?')
      .all(req.user!.id, limit, offset);
    const total = (db.prepare('SELECT COUNT(*) AS n FROM uploads WHERE owner_id = ?').get(req.user!.id) as { n: number }).n;
    res.json({ uploads: rows, total, limitBytes: LIMITS.maxUploadBytes });
  }),
);

uploadsRouter.delete(
  '/uploads/:id',
  asyncRoute(async (req, res) => {
    const row = db.prepare('SELECT * FROM uploads WHERE id = ? AND owner_id = ?').get(String(req.params.id), req.user!.id) as
      | { id: string; stored_name: string }
      | undefined;
    if (!row) fail(404, 'File not found', 'upload_not_found');
    db.prepare('DELETE FROM uploads WHERE id = ?').run(row!.id);
    try {
      fs.unlinkSync(path.join(UPLOAD_DIR, row!.stored_name));
    } catch {
      // The database row is authoritative; a missing blob is not an error for the user.
    }
    res.json({ ok: true });
  }),
);

/** Adds an uploaded text file into a project tree, preserving its filename. */
uploadsRouter.post(
  '/uploads/:id/import-to-project',
  asyncRoute(async (req, res) => {
    const row = db.prepare('SELECT * FROM uploads WHERE id = ? AND owner_id = ?').get(String(req.params.id), req.user!.id) as
      | { id: string; stored_name: string; filename: string; mime: string; kind: string; project_id: string | null }
      | undefined;
    if (!row) fail(404, 'File not found', 'upload_not_found');
    const projectId = typeof req.body?.projectId === 'string' ? req.body.projectId : row!.project_id;
    if (!projectId) fail(400, 'A target project is required', 'project_required');
    const project = db.prepare('SELECT id, owner_id FROM projects WHERE id = ?').get(projectId) as { id: string; owner_id: string } | undefined;
    if (!project || (project.owner_id !== req.user!.id && req.user!.role === 'user')) fail(404, 'Project not found', 'project_not_found');
    if (row!.kind !== 'code' && row!.kind !== 'document') fail(400, 'Only text-based files can be added to a project', 'unsupported_file');
    const content = fs.readFileSync(path.join(UPLOAD_DIR, row!.stored_name), 'utf8');
    const targetPath = sanitizeRelPath(String(req.body?.path ?? row!.filename));
    const result = upsertProjectFile(project.id, targetPath, content);
    db.prepare('UPDATE uploads SET project_id = ? WHERE id = ?').run(project.id, row!.id);
    res.json({ file: result });
  }),
);

export const uploadSettings = () => ({
  maxUploadMb: Number(getSetting('max_upload_mb', '25')),
  maxFilesPerRequest: 8,
  maxUploadBytes: LIMITS.maxUploadBytes,
});

export { logError };
