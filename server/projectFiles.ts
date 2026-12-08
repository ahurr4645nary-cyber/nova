import { db, logError } from './db.js';
import { newId } from './crypto.js';
import { nowIso, sanitizeRelPath, fail, clamp } from './util.js';
import { TEMPLATES } from './templates.js';
import { LIMITS } from './env.js';

export interface Project {
  id: string;
  owner_id: string;
  name: string;
  description: string;
  template: string;
  preview_path: string;
  created_at: string;
  updated_at: string;
}

export interface ProjectFile {
  id: string;
  project_id: string;
  path: string;
  content: string;
  is_binary: number;
  size: number;
  updated_at: string;
}

export function getProject(projectId: string, ownerId?: string): Project | undefined {
  if (ownerId) {
    return db.prepare('SELECT * FROM projects WHERE id = ? AND owner_id = ?').get(projectId, ownerId) as Project | undefined;
  }
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as Project | undefined;
}

export function requireProject(projectId: string, ownerId: string): Project {
  const project = getProject(projectId, ownerId);
  if (!project) fail(404, 'Project not found', 'project_not_found');
  return project;
}

export function createProject(ownerId: string, input: { name: string; description?: string; template?: string }): Project {
  const name = input.name.trim().slice(0, 120) || 'Untitled project';
  const templateKey = input.template && TEMPLATES[input.template] ? input.template : 'blank';
  const template = TEMPLATES[templateKey];
  const id = newId('prj');
  const now = nowIso();
  const create = db.transaction(() => {
    db.prepare(
      'INSERT INTO projects (id, owner_id, name, description, template, preview_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, ownerId, name, (input.description ?? '').slice(0, 500), templateKey, template.previewPath, now, now);
    const insertFile = db.prepare(
      'INSERT INTO project_files (id, project_id, path, content, is_binary, size, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)',
    );
    for (const file of template.files) {
      insertFile.run(newId('pfl'), id, file.path, file.content, Buffer.byteLength(file.content), now);
    }
  });
  create();
  return getProject(id, ownerId)!;
}

export function listProjectFiles(projectId: string): Array<{ id: string; path: string; size: number; updatedAt: string }> {
  const rows = db
    .prepare('SELECT id, path, size, updated_at FROM project_files WHERE project_id = ? ORDER BY path ASC')
    .all(projectId) as Array<{ id: string; path: string; size: number; updated_at: string }>;
  return rows.map((row) => ({ id: row.id, path: row.path, size: row.size, updatedAt: row.updated_at }));
}

export function getProjectFile(projectId: string, path: string): ProjectFile | undefined {
  return db.prepare('SELECT * FROM project_files WHERE project_id = ? AND path = ?').get(projectId, sanitizeRelPath(path)) as
    | ProjectFile
    | undefined;
}

export function upsertProjectFile(projectId: string, rawPath: string, content: string): { path: string; size: number } {
  const path = sanitizeRelPath(rawPath);
  const size = Buffer.byteLength(content);
  if (size > LIMITS.maxProjectFileBytes) fail(413, `File ${path} exceeds the ${LIMITS.maxProjectFileBytes} byte limit`, 'file_too_large');
  const now = nowIso();
  db.prepare(
    `INSERT INTO project_files (id, project_id, path, content, is_binary, size, updated_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)
     ON CONFLICT(project_id, path) DO UPDATE SET content = excluded.content, size = excluded.size, updated_at = excluded.updated_at`,
  ).run(newId('pfl'), projectId, path, content, size, now);
  db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, projectId);
  return { path, size };
}

export function deleteProjectFile(projectId: string, rawPath: string): void {
  const path = sanitizeRelPath(rawPath);
  const result = db.prepare('DELETE FROM project_files WHERE project_id = ? AND path = ?').run(projectId, path);
  if (result.changes === 0) fail(404, `File not found: ${path}`, 'file_not_found');
  db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(nowIso(), projectId);
}

export interface FileBlock {
  path: string;
  content: string;
}

/**
 * Extracts ```` ```file path=... ```` blocks from an assistant reply.
 * This is the contract the system prompt asks the model to follow, so generated
 * applications land in the project as real files.
 */
export function extractFileBlocks(text: string): FileBlock[] {
  const blocks: FileBlock[] = [];
  const pattern = /```file[ \t]+path=("[^"]+"|'[^']+'|\S+)[^\n]*\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const rawPath = match[1].replace(/^["']|["']$/g, '');
    const content = match[2];
    try {
      const path = sanitizeRelPath(rawPath);
      if (Buffer.byteLength(content) > LIMITS.maxProjectFileBytes) continue;
      blocks.push({ path, content });
    } catch {
      /* skip invalid paths from the model */
    }
  }
  const seen = new Set<string>();
  return blocks.filter((block) => {
    if (seen.has(block.path)) return false;
    seen.add(block.path);
    return true;
  });
}

export function applyFileBlocks(projectId: string, blocks: FileBlock[]): string[] {
  if (blocks.length === 0) return [];
  const applied: string[] = [];
  const apply = db.transaction(() => {
    for (const block of blocks) {
      upsertProjectFile(projectId, block.path, block.content);
      applied.push(block.path);
    }
  });
  apply();
  return applied;
}

export function projectTree(projectId: string): Array<{ path: string; size: number }> {
  return listProjectFiles(projectId).map((file) => ({ path: file.path, size: file.size }));
}

export function projectStats(projectId: string): { files: number; bytes: number } {
  const row = db.prepare('SELECT COUNT(*) AS files, COALESCE(SUM(size),0) AS bytes FROM project_files WHERE project_id = ?').get(projectId) as {
    files: number;
    bytes: number;
  };
  return { files: row.files, bytes: row.bytes };
}

export function truncateForPreview(content: string, maxChars = 4000): string {
  const limit = clamp(maxChars, 200, 20000);
  return content.length > limit ? `${content.slice(0, limit)}\n… (truncated)` : content;
}

export function recordError(scope: string, error: unknown, userId?: string | null): void {
  logError(scope, error instanceof Error ? error.message : String(error), undefined, userId ?? null);
}
