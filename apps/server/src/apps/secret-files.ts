// Secret files of an app (an Apple .p8 key, a Google service-account JSON…).
//
// Kept here, encrypted (security.ts encrypt(): AES-256-GCM with the panel's
// secret.key), so they travel with the registry backup and follow the app to
// any server. Write-only: the API, panel and MCP only ever see path, size, a
// sha256 prefix and the time of the last change. Before every deploy,
// rollback and start/restart the core sends the whole list to the app's
// server (agent: secret-files.ts), which mounts each file read-only at its
// path in the app's containers (the app, its workers and cron jobs).

import crypto from 'node:crypto';
import { agent } from '../lib/agent.ts';
import { audit, db, type User } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import { DEFAULT_LOCALE, t } from '../lib/i18n.ts';
import { decrypt, encrypt } from '../users/security.ts';
import type { App } from './apps.ts';

export const MAX_SECRET_FILES = 20;
export const MAX_SECRET_FILE_BYTES = 256 * 1024;

const PATH_RE = /^(\/[A-Za-z0-9._@+=-]+)+$/;
const SYSTEM_TREES = ['/proc', '/sys', '/dev'];
const SYSTEM_FILES = new Set([
  '/etc/hosts',
  '/etc/hostname',
  '/etc/resolv.conf',
  '/etc/mtab',
  '/etc/passwd',
  '/etc/group',
  '/etc/shadow',
  '/.dockerenv',
]);
const SYSTEM_DIRS = new Set([
  '/bin',
  '/boot',
  '/etc',
  '/home',
  '/lib',
  '/lib32',
  '/lib64',
  '/libx32',
  '/media',
  '/mnt',
  '/opt',
  '/root',
  '/run',
  '/sbin',
  '/srv',
  '/tmp',
  '/usr',
  '/var',
  '/usr/bin',
  '/usr/lib',
  '/usr/local',
  '/usr/sbin',
  '/usr/share',
  '/var/lib',
  '/var/run',
  '/etc/ssl',
  '/etc/ssl/certs',
]);

/** A path in a container that is safe to mount something at. */
export const mountable = (p: string) =>
  p.length <= 255 &&
  PATH_RE.test(p) &&
  !p.split('/').some((s) => s === '.' || s === '..') &&
  !SYSTEM_TREES.some((t) => p === t || p.startsWith(`${t}/`)) &&
  !SYSTEM_FILES.has(p) &&
  !SYSTEM_DIRS.has(p);

// API messages in English; the panel translates them by key (apps:secretFiles.*).
export const APPLY_NOTE = t(DEFAULT_LOCALE, 'apps:secretFiles.applyNote');

export function checkSecretPath(raw: unknown): string {
  const p = typeof raw === 'string' ? raw : '';
  if (!p) throw new HttpError(400, 'SECRET_FILE_PATH_REQUIRED');
  if (p.length > 255) throw new HttpError(400, 'SECRET_FILE_PATH_TOO_LONG');
  if (!PATH_RE.test(p)) throw new HttpError(400, 'SECRET_FILE_PATH_INVALID');
  if (p.split('/').some((s) => s === '.' || s === '..')) throw new HttpError(400, 'SECRET_FILE_PATH_DOTS');
  if (SYSTEM_TREES.some((t) => p === t || p.startsWith(`${t}/`)) || SYSTEM_FILES.has(p) || SYSTEM_DIRS.has(p))
    throw new HttpError(400, 'SECRET_FILE_PATH_SYSTEM', { path: p });
  return p;
}

type Row = { app_id: number; path: string; content_enc: string; size: number; sha256: string; updated_at: string };

export function listSecretFiles(a: Pick<App, 'id'>) {
  return (
    db
      .prepare('SELECT path, size, sha256, updated_at FROM app_secret_files WHERE app_id = ? ORDER BY path')
      .all(a.id) as Row[]
  ).map((r) => ({
    path: r.path,
    size: r.size,
    sha256: r.sha256.slice(0, 12),
    updatedAt: r.updated_at,
  }));
}

/** Path and content of every file: what a deployed version was started with. */
export function secretFilesHash(a: Pick<App, 'id'>): string {
  const rows = db.prepare('SELECT path, sha256 FROM app_secret_files WHERE app_id = ? ORDER BY path').all(a.id) as {
    path: string;
    sha256: string;
  }[];
  return rows.length
    ? crypto
        .createHash('sha256')
        .update(JSON.stringify(rows.map((r) => [r.path, r.sha256])))
        .digest('hex')
        .slice(0, 24)
    : '';
}

/** Files changed since the live version was deployed (it does not have them yet). */
export function secretFilesPending(a: Pick<App, 'id' | 'live_deployment_id' | 'files_live_hash'>): boolean {
  if (!a.live_deployment_id) return false;
  const d = db.prepare('SELECT static FROM deployments WHERE id = ?').get(a.live_deployment_id) as
    { static: number } | undefined;
  if (!d || d.static === 1) return false;
  return secretFilesHash(a) !== (a.files_live_hash ?? '');
}

function decode(content: unknown, encoding: unknown): Buffer {
  if (typeof content !== 'string') throw new HttpError(400, 'SECRET_FILE_CONTENT_REQUIRED');
  let buf: Buffer;
  if (encoding === 'base64') {
    const b = content.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b) || b.length % 4 !== 0) throw new HttpError(400, 'SECRET_FILE_BASE64_INVALID');
    buf = Buffer.from(b, 'base64');
  } else if (
    encoding === undefined ||
    encoding === null ||
    encoding === '' ||
    encoding === 'text' ||
    encoding === 'utf8'
  )
    buf = Buffer.from(content, 'utf8');
  else throw new HttpError(400, 'SECRET_FILE_ENCODING_INVALID');
  if (!buf.length) throw new HttpError(400, 'SECRET_FILE_EMPTY');
  if (buf.length > MAX_SECRET_FILE_BYTES) throw new HttpError(400, 'SECRET_FILE_TOO_LARGE');
  return buf;
}

/** Add or replace one file. */
export function setSecretFile(user: User, a: App, input: { path?: unknown; content?: unknown; encoding?: unknown }) {
  const p = checkSecretPath(input.path);
  const buf = decode(input.content, input.encoding);
  const others = (db.prepare('SELECT path FROM app_secret_files WHERE app_id = ?').all(a.id) as { path: string }[])
    .map((r) => r.path)
    .filter((x) => x !== p);
  const clash = others.find((o) => o.startsWith(`${p}/`) || p.startsWith(`${o}/`));
  if (clash) throw new HttpError(400, 'SECRET_FILE_PATH_NESTED', { path: p, other: clash });
  const existed =
    others.length !==
    (db.prepare('SELECT COUNT(*) AS n FROM app_secret_files WHERE app_id = ?').get(a.id) as { n: number }).n;
  if (!existed && others.length >= MAX_SECRET_FILES)
    throw new HttpError(400, 'SECRET_FILES_TOO_MANY', { max: MAX_SECRET_FILES });
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  db.prepare(
    `INSERT INTO app_secret_files (app_id, path, content_enc, size, sha256, updated_at) VALUES (?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(app_id, path) DO UPDATE SET content_enc = excluded.content_enc, size = excluded.size, sha256 = excluded.sha256, updated_at = excluded.updated_at`,
  ).run(a.id, p, encrypt(buf.toString('base64')), buf.length, sha256);
  audit(user.id, 'app.secret_file.set', a.slug, `${p} (${buf.length} B${existed ? ', changed' : ', new'})`);
  return {
    files: listSecretFiles(a),
    restartEnough: existed,
    message: existed ? APPLY_NOTE : t(DEFAULT_LOCALE, 'apps:secretFiles.newFileApplies'),
  };
}

export function deleteSecretFile(user: User, a: App, rawPath: unknown) {
  const p = typeof rawPath === 'string' ? rawPath : '';
  if (!db.prepare('DELETE FROM app_secret_files WHERE app_id = ? AND path = ?').run(a.id, p).changes)
    throw new HttpError(404, 'SECRET_FILE_NOT_FOUND');
  audit(user.id, 'app.secret_file.delete', a.slug, p);
  return {
    files: listSecretFiles(a),
    restartEnough: false,
    message: t(DEFAULT_LOCALE, 'apps:secretFiles.removedOnDeploy'),
  };
}

/** The app's files with their content (base64), for its server. */
export function secretFiles(a: Pick<App, 'id'>) {
  const rows = db
    .prepare('SELECT path, content_enc FROM app_secret_files WHERE app_id = ? ORDER BY path')
    .all(a.id) as Pick<Row, 'path' | 'content_enc'>[];
  return rows.map((r) => ({ path: r.path, content: decrypt(r.content_enc) }));
}

/**
 * Send the app's files to its server before a container starts. With no
 * files an older agent (404) is fine; with files a failure stops the deploy
 * (the app would start without them).
 */
export async function pushSecretFiles(a: Pick<App, 'id' | 'slug'>): Promise<string> {
  const hash = secretFilesHash(a);
  const files = secretFiles(a);
  try {
    await agent('PUT', `/apps/${a.slug}/secret-files`, { files }, 5 * 60_000);
  } catch (e) {
    if (!files.length && (e as { status?: number }).status === 404) return hash;
    throw new HttpError(500, 'SECRET_FILES_PUSH_FAILED', { detail: (e as Error).message });
  }
  return hash;
}
