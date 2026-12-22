// Persistent folders of an app: paths in its containers whose content every
// deploy keeps (agent folders.ts holds the data). The list is a setting of the
// app and applies with the next deploy. Backed up with the schedule of the
// projects and services, as `app:<slug>` in the backups table.

import { audit, db, type User } from './db.ts';
import { agent } from './agent.ts';
import { HttpError } from './errors.ts';
import { appForUser, getApp, type App } from './apps.ts';
import { runningMove } from './move-journal.ts';
import { mountable } from './secret-files.ts';

export const MAX_FOLDERS = 10;

/** A setting's value: checked, without duplicates. */
export function parseFolders(v: unknown): string[] {
  const list = (Array.isArray(v) ? v : typeof v === 'string' ? v.split('\n') : [])
    .map((x) => (typeof x === 'string' ? x.trim().replace(/(.)\/+$/, '$1') : ''))
    .filter(Boolean);
  const out = [...new Set(list)].sort();
  if (out.length > MAX_FOLDERS) throw new HttpError(400, 'APP_FOLDERS_TOO_MANY', { max: MAX_FOLDERS });
  for (const p of out) if (!mountable(p) || p === '/app') throw new HttpError(400, 'APP_FOLDER_INVALID', { path: p });
  for (const a of out)
    for (const b of out)
      if (b.startsWith(`${a}/`)) throw new HttpError(400, 'APP_FOLDER_NESTED', { path: b, parent: a });
  return out;
}

export function foldersOf(a: Pick<App, 'folders'>): string[] {
  try {
    const v = JSON.parse(a.folders || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** The folders with data on the app's server, on the list or not. */
export async function foldersWithData(a: App): Promise<{ path: string; bytes: number; used: boolean }[]> {
  try {
    const r = await agent<{ folders: { path: string; bytes: number; used: boolean }[] }>(
      'GET',
      `/apps/${a.slug}/folders`,
      undefined,
      6 * 60_000,
    );
    return r.folders;
  } catch (e) {
    // A server still on a version without folders has none.
    if ((e as { status?: number }).status === 404 && a.folders === '[]') return [];
    throw e;
  }
}

export type Folder = { path: string; bytes: number | null; used: boolean; pending: boolean };

/** The list and what is on the server: new paths wait for a deploy, old ones keep their data. */
export async function listFolders(a: App): Promise<Folder[]> {
  const want = foldersOf(a);
  const folders = await foldersWithData(a);
  return [
    ...folders.map((f) => ({ ...f, pending: f.used !== want.includes(f.path) })),
    ...want
      .filter((p) => !folders.some((f) => f.path === p))
      .map((p) => ({ path: p, bytes: null, used: false, pending: true })),
  ].sort((x, y) => x.path.localeCompare(y.path));
}

export async function deleteFolder(user: User, a: App, path: unknown, confirm: unknown) {
  if (typeof path !== 'string' || confirm !== path) throw new HttpError(400, 'APP_FOLDER_CONFIRM_MISMATCH');
  if (foldersOf(a).includes(path)) throw new HttpError(409, 'APP_FOLDER_IN_USE', { path });
  free(a);
  const now = (await listFolders(a)).find((f) => f.path === path);
  if (!now) throw new HttpError(404, 'APP_FOLDER_NOT_FOUND', { path });
  if (now.used) throw new HttpError(409, 'APP_FOLDER_IN_USE', { path });
  await agent('DELETE', `/apps/${a.slug}/folders`, { path }, 3 * 60_000);
  audit(user.id, 'app.folder_delete', a.slug, path);
}

// ---------------- backups ----------------

const running = new Set<string>();
/** Not while its folders are backed up or restored, or a move runs on the app. */
function free(a: Pick<App, 'slug'>) {
  if (running.has(a.slug) || runningMove(db, 'app', a.slug)) throw new HttpError(409, 'APP_FOLDERS_BUSY');
}

export type FolderBackup = {
  id: number;
  prefix: string | null;
  status: string;
  trigger: string;
  started_at: string;
  finished_at: string | null;
  bytes: number;
  message: string;
};

/** null: the app has no folder with data yet (never deployed with one). */
export async function backupFolders(
  a: App,
  trigger: 'nightly' | 'manual' | 'before-delete',
  userId: number | null = null,
): Promise<FolderBackup | null> {
  free(a);
  running.add(a.slug);
  const id = Number(
    db
      .prepare(`INSERT INTO backups (project_slug, status, trigger) VALUES (?, 'running', ?)`)
      .run(`app:${a.slug}`, trigger).lastInsertRowid,
  );
  try {
    const m = await agent<{ prefix: string | null; objects: Record<string, number> }>(
      'POST',
      `/apps/${a.slug}/folders/backup`,
      // The last one: also what is off the list and still there.
      trigger === 'before-delete' ? { all: true } : {},
      6 * 3600_000,
    );
    if (!m.prefix) {
      db.prepare('DELETE FROM backups WHERE id = ?').run(id);
      return null;
    }
    const bytes = Object.values(m.objects).reduce((x, y) => x + y, 0);
    db.prepare(
      `UPDATE backups SET status = 'ok', prefix = ?, bytes = ?, finished_at = datetime('now') WHERE id = ?`,
    ).run(m.prefix, bytes, id);
    if (userId) audit(userId, 'app.backup', a.slug, m.prefix);
  } catch (e) {
    db.prepare(`UPDATE backups SET status = 'error', message = ?, finished_at = datetime('now') WHERE id = ?`).run(
      (e as Error).message.slice(0, 2000),
      id,
    );
  } finally {
    running.delete(a.slug);
  }
  return db.prepare('SELECT * FROM backups WHERE id = ?').get(id) as FolderBackup;
}

export const folderBackupHistory = (slug: string, limit = 60) =>
  db
    .prepare('SELECT * FROM backups WHERE project_slug = ? ORDER BY id DESC LIMIT ?')
    .all(`app:${slug}`, limit) as FolderBackup[];

// The last restore of each app, for its page (kept until Hangar restarts).
export type Restore = { state: 'running' | 'ok' | 'error'; message: string; at: string };
const restores = new Map<string, Restore>();
export const lastRestore = (slug: string) => restores.get(slug) ?? null;

/**
 * An answer for the browser before its connection gives up: the result when
 * it comes within a few seconds, else null and it goes on (the page follows it).
 */
export async function soon<T>(work: Promise<T>, ms = 15_000): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  // Later failures are on record (the backup's row, lastRestore).
  work.catch(() => {});
  try {
    return await Promise.race([work, new Promise<null>((r) => (timer = setTimeout(r, ms, null)))]);
  } finally {
    clearTimeout(timer);
  }
}

const SOURCE_RE = /^_apps\/([a-z][a-z0-9-]{1,30}[a-z0-9])\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/;

/**
 * Replaces the folders' data with a backup of this app or of another one the
 * user can open. The app is stopped meanwhile (agent folders.ts).
 */
export async function restoreFolders(user: User, a: App, input: { source?: unknown; identity?: unknown }) {
  const source = typeof input.source === 'string' ? input.source : '';
  const from = SOURCE_RE.exec(source)?.[1];
  if (!from) throw new HttpError(400, 'BACKUP_INVALID');
  if (from !== a.slug) {
    try {
      if (user.role !== 'admin' || getApp(from)) appForUser(user, from);
    } catch {
      throw new HttpError(404, 'BACKUP_NOT_FOUND');
    }
  }
  if (typeof input.identity !== 'string' || !input.identity.includes('AGE-SECRET-KEY-1'))
    throw new HttpError(400, 'BACKUP_KEY_REQUIRED');
  const folders = foldersOf(a);
  if (!folders.length) throw new HttpError(400, 'APP_FOLDERS_NONE');
  free(a);
  running.add(a.slug);
  audit(user.id, 'app.restore', a.slug, source);
  const now = (state: Restore['state'], message = '') =>
    restores.set(a.slug, { state, message, at: new Date().toISOString() });
  now('running');
  try {
    const r = await agent<{ restored: string[]; left: string[] }>(
      'POST',
      `/apps/${a.slug}/folders/restore`,
      { source, identity: input.identity, folders },
      6 * 3600_000,
    );
    now('ok', r.left.length ? r.left.join(', ') : '');
    return r;
  } catch (e) {
    now('error', (e as Error).message.slice(0, 1000));
    throw e;
  } finally {
    running.delete(a.slug);
  }
}
