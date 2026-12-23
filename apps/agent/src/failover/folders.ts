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

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export type Kind = 'f' | 'd' | 'l' | 'q'; // file, folder, link, SQLite database
export type Extra = { t: Kind; m: number; u: number; g: number; l?: string };
export type LiveEntry = [file: string, size: number, mtime: number, ctime: number, x: Extra];

const BESIDE = ['-wal', '-shm', '-journal'];
const MAGIC = 'SQLite format 3\0';
export const MAX_FILES = 300_000; // each of them is held in memory while two folders are compared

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
  const folder = await hold(root, await folderInside(root, file, own));
  try {
    await fs.rename(from, path.join(folder.at, path.basename(file)));
  } finally {
    await folder.close();
  }
}

/** Opens a folder in `root`. `at` stays the folder that was checked, whatever its name leads to later. */
async function hold(root: string, folder: string) {
  const open = await fs.open(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const held = `/proc/self/fd/${open.fd}`;
    const real = await fs.readlink(held).catch(() => null); // (macOS: development only)
    const inside = await fs.realpath(root);
    if (real !== null && real !== inside && !real.startsWith(`${inside}/`)) throw new Error('not in the folder');
    return { at: real === null ? folder : held, close: () => open.close() };
  } catch (e) {
    await open.close();
    throw e;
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
export async function* walkLive(
  root: string,
  still: boolean,
  skip: string[],
  at = '',
  seen = { n: 0 },
): AsyncGenerator<LiveEntry> {
  // A link or gone by now: the next time.
  const folder = await unless(hold(root, path.join(root, at))).catch((e) => {
    if (at && (e as NodeJS.ErrnoException).code === 'ELOOP') return null;
    throw e;
  });
  if (!folder) {
    if (at) return;
    throw new Error('the folder is missing');
  }
  try {
    const all: string[] = [];
    for await (const e of await fs.opendir(folder.at)) {
      if (++seen.n > MAX_FILES) throw new Error(`more than ${MAX_FILES} files in one folder`);
      all.push(e.name);
    }
    const names = new Set(all);
    const databases = new Map<string, boolean>();
    const database = async (name: string) => {
      if (!databases.has(name)) {
        const s = await unless(fs.lstat(path.join(folder.at, name)));
        const file = at ? `${at}/${name}` : name;
        databases.set(name, !!s?.isFile() && (await isDatabase(root, file, s.size)));
      }
      return databases.get(name)!;
    };
    for (const name of all) {
      const file = at ? `${at}/${name}` : name;
      if (skip.includes(file)) continue;
      const s = await unless(fs.lstat(path.join(folder.at, name)));
      if (!s) continue;
      const x = (t: Kind, l?: string): Extra => ({ t, m: s.mode & 0o7777, u: s.uid, g: s.gid, ...(l ? { l } : {}) });
      const times = [Math.floor(s.mtimeMs), Math.floor(s.ctimeMs)] as const;
      if (s.isDirectory()) {
        yield [file, 0, ...times, x('d')];
        yield* walkLive(root, still, skip, file, seen);
      } else if (s.isSymbolicLink()) {
        const to = await unless(fs.readlink(path.join(folder.at, name)));
        if (to) yield [file, 0, ...times, x('l', to)];
      } else if (s.isFile()) {
        const end = BESIDE.find((b) => name.endsWith(b));
        const of = end && name.slice(0, -end.length);
        if (of && names.has(of) && (await database(of))) {
          // Shared memory means nothing without the processes that use it.
          if (!still || end === '-shm') continue;
        }
        if (still || !(await database(name))) yield [file, s.size, ...times, x('f')];
        else {
          // New changes are in the log beside it at first.
          const wal = await unless(fs.lstat(path.join(folder.at, `${name}-wal`)));
          const last = wal?.size ? Math.max(s.mtimeMs, wal.mtimeMs) : s.mtimeMs;
          yield [file, s.size, Math.floor(last), times[1], x('q')];
        }
      }
      // Sockets, pipes and devices mean nothing on another server.
    }
  } finally {
    await folder.close();
  }
}

const STUCK_MS = 60_000;

/** A snapshot of a database that is in use, in a file of its own. */
export async function snapshot(root: string, file: string, to: string, stuckMs = STUCK_MS) {
  const open = await openInside(root, file);
  if (!open) return false;
  const { size } = await open.stat();
  await open.close();
  await mustFit(path.dirname(to), size);
  const script = path.join(import.meta.dirname, 'snapshot.ts');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, root, file, to], {
    env: {},
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let said = '';
  child.stderr.on('data', (d) => (said = (said + d).slice(-4_000)));
  // It may take long, but not without anything being written.
  let [last, since] = [-1, Date.now()];
  const watch = setInterval(async () => {
    const now = (await fs.stat(to).catch(() => null))?.size ?? 0;
    if (now !== last) [last, since] = [now, Date.now()];
    else if (Date.now() - since >= stuckMs) child.kill('SIGKILL');
  }, stuckMs / 10);
  try {
    const [code] = (await once(child, 'close')) as [number | null];
    if (code === null) throw new Error(`${file}: SQLite does not get on with it`);
    if (code) throw new Error(`${file}: ${/^\w*Error.*: (.+)$/m.exec(said)?.[1] ?? 'SQLite failed'}`);
    return true;
  } finally {
    clearInterval(watch);
  }
}

/** A file can claim to be larger than any disk: it must not fill this one. */
export async function mustFit(dir: string, size: number) {
  if (size < 1024 * 1024) return;
  const s = await fs.statfs(dir);
  if (s.bavail * s.bsize < size + Math.min(1024 ** 3, (s.blocks * s.bsize) / 20))
    throw new Error('not enough free space on the disk');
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
