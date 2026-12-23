// Folders whose files change in place (the persistent folders of an app, the
// files of WordPress), for their copy on the other server. What to compare
// and when is decided in failover/files.ts; here is how one entry is listed,
// read and written.
//
// - Owner, rights, empty folders and links are part of the copy.
// - A SQLite database is written to all the time and lies in several files.
//   Its copy is a snapshot SQLite makes itself, so it is never half a change.
// - The app can put anything into its folder, links included, and this runs
//   as root: nothing outside the folder is ever read or written.

import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

export type Kind = 'f' | 'd' | 'l' | 'q'; // file, folder, link, SQLite database
export type Extra = { t: Kind; m: number; u: number; g: number; l?: string };
export type LiveEntry = [file: string, size: number, mtime: number, ctime: number, x: Extra];

const BESIDE = ['-wal', '-shm', '-journal'];
const MAGIC = 'SQLite format 3\0';

/** null only when it is not there. Any other error must not pass for a deleted file. */
export const unless = <T>(work: Promise<T>) =>
  work.catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  });

/**
 * Opened only if it really is in the folder: a link on the way there would
 * lead out of it. Without waiting: it may be a pipe by now, that nobody ever
 * writes to.
 */
export async function openInside(root: string, file: string) {
  const open = await unless(
    fs.open(path.join(root, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
  ).catch((e) => {
    if ((e as NodeJS.ErrnoException).code === 'ELOOP') return null; // a link by now
    throw e;
  });
  if (!open) return null;
  try {
    // What was opened, not what the name says now. (macOS: development only.)
    const real = await fs.readlink(`/proc/self/fd/${open.fd}`).catch(() => fs.realpath(path.join(root, file)));
    const inside = await fs.realpath(root);
    if (!real.startsWith(`${inside}/`) || !(await open.stat()).isFile()) throw new Error('not in the folder');
    return open;
  } catch (e) {
    await open.close();
    throw e;
  }
}

/** The folder a file is about to be written into, made if needed; never through a link. */
export async function folderInside(root: string, file: string, own?: { u: number; g: number }) {
  let at = root;
  for (const part of path
    .dirname(file)
    .split('/')
    .filter((x) => x !== '.')) {
    at = path.join(at, part);
    const s = await unless(fs.lstat(at));
    if (s && !s.isDirectory()) throw new Error(`${path.relative(root, at)} is not a folder`);
    if (s) continue;
    // Another file of the same folder may have been first.
    const made = await fs.mkdir(at, { recursive: true });
    if (made && own) await fs.lchown(at, own.u, own.g);
  }
  return at;
}

/** Puts a finished file in its place, while the app may be running and changing folders for links. */
export async function putInside(root: string, file: string, from: string, own?: { u: number; g: number }) {
  const folder = await folderInside(root, file, own);
  const open = await fs.open(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    // By the folder that was opened, not by its name. (macOS: development only.)
    const held = `/proc/self/fd/${open.fd}`;
    const real = await fs.readlink(held).catch(() => null);
    const inside = await fs.realpath(root);
    if (real !== null && real !== inside && !real.startsWith(`${inside}/`)) throw new Error('not in the folder');
    await fs.rename(from, path.join(real === null ? folder : held, path.basename(file)));
  } finally {
    await open.close();
  }
}

async function isDatabase(root: string, file: string, size: number) {
  if (size < 512 || size % 512) return false;
  const open = await openInside(root, file).catch(() => null);
  if (!open) return false;
  try {
    const { buffer, bytesRead } = await open.read(Buffer.alloc(16), 0, 16, 0);
    return bytesRead === 16 && buffer.toString('latin1') === MAGIC;
  } finally {
    await open.close();
  }
}

/**
 * Everything in a folder, each folder before what is in it. `still`: nothing
 * writes to it any more, so databases are plain files with what lies beside them.
 */
export async function* walkLive(root: string, still: boolean, skip: string[], at = ''): AsyncGenerator<LiveEntry> {
  const all = at
    ? ((await unless(fs.readdir(path.join(root, at), { withFileTypes: true }))) ?? [])
    : await fs.readdir(root, { withFileTypes: true });
  const names = new Set(all.map((e) => e.name));
  const databases = new Map<string, boolean>();
  const database = async (name: string) => {
    if (!databases.has(name)) {
      const file = at ? `${at}/${name}` : name;
      const s = await unless(fs.lstat(path.join(root, file)));
      databases.set(name, !!s?.isFile() && (await isDatabase(root, file, s.size)));
    }
    return databases.get(name)!;
  };
  for (const e of all) {
    const file = at ? `${at}/${e.name}` : e.name;
    if (skip.includes(file)) continue;
    const s = await unless(fs.lstat(path.join(root, file)));
    if (!s) continue;
    const x = (t: Kind, l?: string): Extra => ({ t, m: s.mode & 0o7777, u: s.uid, g: s.gid, ...(l ? { l } : {}) });
    const times = [Math.floor(s.mtimeMs), Math.floor(s.ctimeMs)] as const;
    if (s.isDirectory()) {
      yield [file, 0, ...times, x('d')];
      yield* walkLive(root, still, skip, file);
    } else if (s.isSymbolicLink()) {
      const to = await unless(fs.readlink(path.join(root, file)));
      if (to) yield [file, 0, ...times, x('l', to)];
    } else if (s.isFile()) {
      const end = BESIDE.find((b) => e.name.endsWith(b));
      const of = end && e.name.slice(0, -end.length);
      if (of && names.has(of) && (await database(of))) {
        // Shared memory means nothing without the processes that use it.
        if (!still || end === '-shm') continue;
      }
      if (still || !(await database(e.name))) yield [file, s.size, ...times, x('f')];
      else {
        // New changes are in the log beside it at first.
        const wal = await unless(fs.lstat(path.join(root, `${file}-wal`)));
        const last = wal?.size ? Math.max(s.mtimeMs, wal.mtimeMs) : s.mtimeMs;
        yield [file, s.size, Math.floor(last), times[1], x('q')];
      }
    }
    // Sockets, pipes and devices mean nothing on another server.
  }
}

/** SQLite opens by name: the app may have put a link there since it was checked. */
async function openedInside(root: string, db: DatabaseSync) {
  // Links are followed first, and the last part is never opened through one.
  const { file } = db.prepare('PRAGMA database_list').get() as { file: string };
  if (!file.startsWith(`${await fs.realpath(root)}/`)) return false;
  const fds = await fs.readdir('/proc/self/fd').catch(() => null); // (macOS: development only)
  if (!fds) return true;
  const open = await Promise.all(fds.map((fd) => fs.readlink(`/proc/self/fd/${fd}`).catch(() => '')));
  return open.includes(file);
}

/** A snapshot of a database that is in use, in a file of its own. */
export async function snapshot(root: string, file: string, to: string) {
  const open = await openInside(root, file);
  if (!open) return false;
  await open.close();
  // As the owner of the file SQLite makes what lies beside it, if it has to.
  const db = new DatabaseSync(path.join(root, file), { readOnly: true, timeout: 5_000 });
  try {
    if (!(await openedInside(root, db))) throw new Error('not in the folder');
    // In one go: it would start over with every write in between.
    await backup(db, to, { rate: 1_000_000_000 });
    return true;
  } finally {
    db.close();
  }
}

/** Of the folder itself. */
export async function rights(root: string): Promise<Extra> {
  const s = await fs.lstat(root);
  return { t: 'd', m: s.mode & 0o7777, u: s.uid, g: s.gid };
}

/** Rights and owner, if they are different. The owner first: it takes some of the rights away. */
export async function setRights(file: string, x: Extra) {
  const s = await fs.lstat(file);
  const other = s.uid !== x.u || s.gid !== x.g;
  if (other) await fs.lchown(file, x.u, x.g);
  if (x.t !== 'l' && (other || (s.mode & 0o7777) !== x.m)) await fs.chmod(file, x.m);
}

/** A folder or a link, as it is on the other server. `aside` takes away what is in its place. */
export async function putSimple(root: string, [file, , , , x]: LiveEntry, aside: (file: string) => Promise<void>) {
  await folderInside(root, file);
  const to = path.join(root, file);
  const s = await unless(fs.lstat(to));
  const fits = x.t === 'd' ? s?.isDirectory() : s?.isSymbolicLink() && (await fs.readlink(to)) === x.l;
  if (s && !fits) await aside(file);
  if (!fits) await (x.t === 'd' ? fs.mkdir(to) : fs.symlink(x.l!, to));
  await setRights(to, x);
}

/** Before a new database takes its place: an old log beside it would be read into it. */
export async function dropBeside(root: string, file: string, aside: (file: string) => Promise<void>) {
  for (const b of BESIDE) if (await unless(fs.lstat(path.join(root, file + b)))) await aside(file + b);
}

/** Moves a file out of the folder into `kept`, also to another disk. */
export async function moveTo(root: string, file: string, kept: string) {
  const [from, to] = [path.join(root, file), path.join(kept, file)];
  await fs.mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
  await fs.rm(to, { recursive: true, force: true });
  await fs.rename(from, to).catch(async (e: NodeJS.ErrnoException) => {
    if (e.code !== 'EXDEV') throw e;
    await fs.cp(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    await fs.rm(from, { recursive: true, force: true });
  });
}
