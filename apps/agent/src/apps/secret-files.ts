// Secret files of an app (an Apple .p8 key, a Google service-account JSON…):
// the core keeps them encrypted and sends the whole list before a deploy,
// a rollback or a start/restart; here they are written to
//
//   $HANGAR_HOME/apps/<slug>/files/            0700 root
//   $HANGAR_HOME/apps/<slug>/files/<id>        0444 (a non-root container user can read it)
//   $HANGAR_HOME/apps/<slug>/files/manifest.json  path -> id, size, sha256
//
// and every container of the app (the app itself, its workers and cron jobs)
// gets each one bind-mounted read-only at its path. Files are replaced with a
// rename (new inode): a running container keeps what it was started with; a
// restart picks up new content, a new or removed path needs a new container
// (a deploy). Files that left the list stay on disk until the next deploy is
// live (activate), so an older container can still be restarted.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AgentError } from '../supabase/projects.ts';
import { appDir } from './apps.ts';

export const MAX_SECRET_FILES = 20;
export const MAX_SECRET_FILE_BYTES = 256 * 1024;

// Characters that are safe in `docker --mount type=bind,...` (no comma, colon,
// quotes or spaces) and in a path anyone would choose.
const PATH_RE = /^(\/[A-Za-z0-9._@+=-]+)+$/;
// Mounting a file over these breaks the container (or Docker's own files).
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

/** Why a container path cannot hold a secret file ('' = it can). */
export function secretPathProblem(p: unknown): string {
  if (typeof p !== 'string' || !p) return 'path required';
  if (p.length > 255) return 'path too long (max 255)';
  if (!PATH_RE.test(p)) return 'path must be absolute and use only letters, digits and . _ @ + = -';
  if (p.split('/').some((s) => s === '.' || s === '..')) return 'path must not contain . or .. segments';
  if (SYSTEM_TREES.some((t) => p === t || p.startsWith(`${t}/`)) || SYSTEM_FILES.has(p) || SYSTEM_DIRS.has(p))
    return `${p} is a system path`;
  return '';
}

/** Paths nested in each other cannot both be files. */
export function nestedPaths(paths: string[]): [string, string] | null {
  for (const a of paths) for (const b of paths) if (a !== b && b.startsWith(`${a}/`)) return [a, b];
  return null;
}

type Entry = { path: string; name: string; size: number; sha256: string };

const filesDir = (slug: string) => path.join(appDir(slug), 'files');
const nameOf = (p: string) => crypto.createHash('sha256').update(p).digest('hex').slice(0, 32);

async function manifest(slug: string): Promise<Entry[]> {
  try {
    const m = JSON.parse(await fs.readFile(path.join(filesDir(slug), 'manifest.json'), 'utf8'));
    return Array.isArray(m?.files) ? m.files : [];
  } catch {
    return [];
  }
}

/** Replace the app's secret files with this list ({path, content: base64}). */
export async function writeSecretFiles(slug: string, body: { files?: unknown }) {
  const list = body.files ?? [];
  if (!Array.isArray(list) || list.length > MAX_SECRET_FILES)
    throw new AgentError(400, `files: a list of at most ${MAX_SECRET_FILES}`);
  const items = list.map((f: any) => {
    const problem = secretPathProblem(f?.path);
    if (problem) throw new AgentError(400, problem);
    if (typeof f.content !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(f.content))
      throw new AgentError(400, `${f.path}: content must be base64`);
    const buf = Buffer.from(f.content, 'base64');
    if (!buf.length || buf.length > MAX_SECRET_FILE_BYTES) throw new AgentError(400, `${f.path}: 1 byte to 256 KB`);
    return { path: f.path as string, buf };
  });
  const paths = items.map((x) => x.path);
  if (new Set(paths).size !== paths.length) throw new AgentError(400, 'duplicate path');
  const nested = nestedPaths(paths);
  if (nested) throw new AgentError(400, `${nested[1]} is inside ${nested[0]}`);

  const dir = filesDir(slug);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(path.dirname(dir), 0o700);
  await fs.chmod(dir, 0o700);
  const before = new Map((await manifest(slug)).map((e) => [e.name, e]));
  const entries: Entry[] = [];
  for (const it of items) {
    const name = nameOf(it.path);
    const sha256 = crypto.createHash('sha256').update(it.buf).digest('hex');
    const file = path.join(dir, name);
    const same = before.get(name)?.sha256 === sha256 && (await fs.stat(file).catch(() => null))?.size === it.buf.length;
    if (!same) {
      const tmp = path.join(dir, `.${name}.tmp-${process.pid}`);
      await fs.writeFile(tmp, it.buf, { mode: 0o444 });
      await fs.chmod(tmp, 0o444);
      await fs.rename(tmp, file);
    }
    entries.push({ path: it.path, name, size: it.buf.length, sha256 });
  }
  const tmp = path.join(dir, `.manifest.tmp-${process.pid}`);
  await fs.writeFile(tmp, JSON.stringify({ files: entries }, null, 1) + '\n', { mode: 0o600 });
  await fs.rename(tmp, path.join(dir, 'manifest.json'));
  return { count: entries.length, hash: await secretFilesHash(slug) };
}

/** What is on disk (never the content). */
export async function listSecretFiles(slug: string) {
  return { files: (await manifest(slug)).map((e) => ({ path: e.path, size: e.size, sha256: e.sha256.slice(0, 12) })) };
}

/** `docker create` arguments: each file read-only at its path. */
export async function secretMounts(slug: string): Promise<string[]> {
  const args: string[] = [];
  for (const e of await manifest(slug)) {
    // The manifest is ours, but check again: these go on a command line.
    if (secretPathProblem(e.path) || !/^[0-9a-f]{32}$/.test(e.name))
      throw new AgentError(500, `invalid secret file entry ${e.path}`);
    const file = path.join(filesDir(slug), e.name);
    if (!(await fs.stat(file).catch(() => null))?.isFile())
      throw new AgentError(409, `secret file ${e.path} is missing on this server; deploy again`);
    args.push('--mount', `type=bind,source=${file},target=${e.path},readonly`);
  }
  return args;
}

/** Changes when the list or any content changes (worker specs, labels). */
export async function secretFilesHash(slug: string) {
  const m = await manifest(slug);
  if (!m.length) return '';
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(m.map((e) => [e.path, e.sha256])))
    .digest('hex')
    .slice(0, 16);
}

/** After a deploy is live: drop files that left the list. */
export async function pruneSecretFiles(slug: string) {
  const keep = new Set((await manifest(slug)).map((e) => e.name));
  const dir = filesDir(slug);
  for (const f of await fs.readdir(dir).catch(() => [] as string[])) {
    if (f === 'manifest.json' || keep.has(f)) continue;
    await fs.rm(path.join(dir, f), { force: true });
  }
}
