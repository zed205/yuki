import * as fs from 'fs';
import * as path from 'path';
import type Database from 'better-sqlite3';
import { Project } from '../shared/types';
import { getDb } from '../db';
import { dataDir, projectsDataDir, appRoot } from './paths';

const configDir = projectsDataDir;

/**
 * Folder where projects land when no explicit path is given (e.g. auto-created
 * projects such as "Voice"). Lives inside this instance's data dir so dev and
 * live instances don't collide.
 */
function defaultProjectDir(name: string): string {
  return path.join(projectsDataDir, slugify(name));
}

function ensureConfigDir(): void {
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
}

/**
 * Validate a user-supplied project folder. Must be an absolute path outside
 * of this instance's data dir and install root (project folders are real
 * user files, not app data).
 */
function validateProjectFolder(folder: string): string {
  const resolved = path.resolve(folder);
  if (!path.isAbsolute(resolved)) {
    throw new Error('Project folder must be an absolute path');
  }
  const insideDataDir = resolved === dataDir || resolved.startsWith(dataDir + path.sep);
  const insideAppRoot = resolved === appRoot || resolved.startsWith(appRoot + path.sep);
  if (insideDataDir || insideAppRoot) {
    throw new Error('Project folder must be outside the YukiWeb data and install directories');
  }
  return resolved;
}

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'project';
}

function toProject(row: { id: string; name: string; path: string; created_at: number; updated_at: number }): Project {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

export function loadProjects(): void {
  ensureConfigDir();
  const db: Database.Database = getDb();

  // Check if table is empty (first load)
  const count = db.prepare('SELECT COUNT(*) as count FROM projects').get() as { count: number };
  if (Number(count.count) === 0) {
    // Seed default project
    const defaultDir = path.join(projectsDataDir, 'Default');
    if (!fs.existsSync(defaultDir)) {
      fs.mkdirSync(defaultDir, { recursive: true });
    }
    const now = Date.now();
    db.prepare(
      'INSERT INTO projects (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    ).run('default', 'Default', defaultDir, now, now);
    return;
  }

  // Migrate old relative paths to absolute
  const rows = db.prepare('SELECT * FROM projects').all() as { id: string; name: string; path: string; created_at: number; updated_at: number }[];
  let migrated = false;
  for (const row of rows) {
    if (!path.isAbsolute(row.path)) {
      const slug = row.id === 'default' ? 'Default' : (slugify(row.name) || row.path);
      row.path = path.join(projectsDataDir, slug);
      if (!fs.existsSync(row.path)) {
        fs.mkdirSync(row.path, { recursive: true });
      }
      migrated = true;
      db.prepare('UPDATE projects SET path = ? WHERE id = ?').run(row.path, row.id);
    }
  }
  if (migrated) {
    // Re-read after migration
    loadProjects();
  }
}

export function getProjects(): Project[] {
  const db: Database.Database = getDb();
  // rowid is a stable tiebreaker for rows sharing a sort_order (e.g. legacy
  // rows backfilled before the column existed).
  const rows = db.prepare('SELECT * FROM projects ORDER BY sort_order, rowid').all() as { id: string; name: string; path: string; created_at: number; updated_at: number }[];
  return rows.map(toProject);
}

export function getProject(id: string): Project | undefined {
  const db: Database.Database = getDb();
  const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as { id: string; name: string; path: string; created_at: number; updated_at: number } | undefined;
  return row ? toProject(row) : undefined;
}

export function createProject(name: string, folderPath?: string): Project {
  const dir = folderPath
    ? validateProjectFolder(folderPath)
    : defaultProjectDir(name);

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const id = `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  const now = Date.now();
  const db: Database.Database = getDb();
  // New projects append after the existing ones.
  const { maxOrder } = db.prepare('SELECT COALESCE(MAX(sort_order), -1) as maxOrder FROM projects').get() as { maxOrder: number };
  db.prepare(
    'INSERT INTO projects (id, name, path, created_at, updated_at, sort_order) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, name, dir, now, now, maxOrder + 1);

  return toProject({ id, name, path: dir, created_at: now, updated_at: now });
}

export function renameProject(id: string, name: string): Project | undefined {
  const db: Database.Database = getDb();
  const now = Date.now();
  db.prepare('UPDATE projects SET name = ?, updated_at = ? WHERE id = ?').run(name, now, id);

  const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as { id: string; name: string; path: string; created_at: number; updated_at: number } | undefined;
  return row ? toProject(row) : undefined;
}

export function deleteProject(id: string): boolean {
  if (id === 'default') return false;

  const db: Database.Database = getDb();
  const result = db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  return result.changes > 0;
}

export function reorderProjects(ids: string[]): boolean {
  const db: Database.Database = getDb();

  // Current persisted order (same ordering getProjects() uses).
  const existing = (
    db.prepare('SELECT id FROM projects ORDER BY sort_order, rowid').all() as { id: string }[]
  ).map(r => r.id);
  const existingSet = new Set(existing);

  // Requested order: keep only ids that exist, de-duplicated, in request order.
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id === 'string' && existingSet.has(id) && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  // Projects omitted from the request keep their relative order at the end,
  // so a partial payload can never orphan or duplicate rows.
  for (const id of existing) {
    if (!seen.has(id)) ordered.push(id);
  }

  const trx = db.transaction(() => {
    const stmt = db.prepare('UPDATE projects SET sort_order = ? WHERE id = ?');
    ordered.forEach((id, i) => stmt.run(i, id));
  });
  trx();

  return true;
}
