// The Storage files of a protected Supabase project that keeps them on the
// server's disk. A file there never changes once it is uploaded (a new
// version is a new file), so the standby simply fetches what it does not have
// and removes what is gone.
//
// - Every 15 s the standby compares. In a planned switch it compares once
//   more after everything has stopped, so nothing is missing.
// - After a crash, files uploaded in the last seconds may exist on the lost
//   server only. When it returns, the new owner fetches them first ("rescue").
//   Until that is done the other side removes nothing: it gets no list.
// - The standby counts as complete for the time (epoch) in which it finished a
//   comparison. Only then may it take the group over.

import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Transform, type Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { run } from './exec.ts';
import type { FailoverGroup, FailoverStore } from './failover-store.ts';

const EVERY_MS = 15_000;
const SETTLED_MS = 5_000; // its type is written a moment after the file itself
const AT_ONCE = 6;
const TMP = '.hangar-copy';
const HEAD_MAX = 256 * 1024;

type Entry = [file: string, size: number, mtime: number, ctime: number];
type Deps = {
  store: FailoverStore;
  root: (app: string) => string;
  now: () => number;
  epoch: (group: string) => number;
  /** The other server owns the group. */
  theirs: (group: string) => boolean;
  mine: (group: string) => boolean;
  stream: (name: string) => Promise<Readable>;
  settledMs?: number;
  event: (type: string, group: string, detail?: string) => void;
};

const safe = (file: string) =>
  !!file && !file.includes('\0') && !file.split('/').some((x) => x === '' || x === '.' || x === '..');

/** null only when it is not there. Any other error must not pass for a deleted file. */
const unless = <T>(work: Promise<T>) =>
  work.catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  });
const same = (s: { size: number; mtime: number }, size: number, mtime: number) =>
  // A time that was set comes back up to a millisecond off.
  s.size === size && Math.abs(s.mtime - mtime) < 2;

async function* walk(root: string, at = ''): AsyncGenerator<Entry> {
  // One that was just emptied. The root itself has to be there: without it
  // (a disk that is not mounted) everything would look deleted.
  const all = at
    ? ((await unless(fs.readdir(path.join(root, at), { withFileTypes: true }))) ?? [])
    : await fs.readdir(root, { withFileTypes: true });
  for (const e of all) {
    const file = at ? `${at}/${e.name}` : e.name;
    if (file === TMP) continue;
    if (e.isDirectory()) yield* walk(root, file);
    else if (e.isFile()) {
      const s = await unless(fs.lstat(path.join(root, file)));
      if (s?.isFile()) yield [file, s.size, Math.floor(s.mtimeMs), Math.floor(s.ctimeMs)];
    }
  }
}

export class Files {
  private readonly d: Deps;
  private readonly busy = new Map<string, Promise<void>>();
  private readonly next = new Map<string, number>();
  readonly problems = new Map<string, string>();
  private readonly settled: number;

  constructor(d: Deps) {
    this.d = d;
    this.settled = d.settledMs ?? SETTLED_MS;
  }

  /** The apps of the group whose files are kept the same here. */
  private of(g: FailoverGroup) {
    return g.apps.map((a) => a.slug).filter((slug) => this.d.store.desired(slug)?.files);
  }

  /** Everything was here at some moment since the other server owns the group. */
  complete(g: FailoverGroup) {
    return !this.behind(g).length;
  }
  private behind(g: FailoverGroup) {
    return this.of(g).filter((app) => this.d.store.files(app)?.epoch !== this.d.epoch(g.id));
  }

  missing(g: FailoverGroup) {
    if (!this.d.theirs(g.id)) return [];
    return this.behind(g).map((app) => `${app}: not all of its files are here yet`);
  }

  /**
   * This server has just handed the group over: until then it had everything,
   * so it can take it back at once if the other one is lost. `at`: the time
   * there, when it had the last files.
   */
  handed(g: FailoverGroup, at?: number) {
    if (at === undefined || !this.d.theirs(g.id)) return;
    for (const app of this.of(g)) this.d.store.saveFiles(app, { epoch: this.d.epoch(g.id), at });
  }

  /** Called when this server took the group over from one that is lost. */
  tookOver(g: FailoverGroup) {
    for (const app of this.of(g)) {
      const s = this.d.store.files(app);
      if (!s) continue;
      this.d.store.saveFiles(app, { ...s, rescue: true });
      this.d.event('files-until', g.id, new Date(s.at).toISOString());
    }
  }

  /** Every second; compares when it is time to. */
  tick(g: FailoverGroup) {
    for (const app of this.of(g)) {
      if (this.busy.has(app) || this.d.now() < (this.next.get(app) ?? -Infinity)) continue;
      const rescue = this.d.mine(g.id) && this.d.store.files(app)?.rescue;
      if (!rescue && !this.d.theirs(g.id)) continue;
      const from = this.d.now();
      void this.alone(app, () => (rescue ? this.rescue(g, app) : this.mirror(g, app, false)))
        .then(
          () => void this.problems.delete(app),
          (e: Error) => void this.problems.set(app, e.message),
        )
        .finally(() => {
          // Many files take a while to compare: not all the time then.
          this.next.set(app, this.d.now() + Math.max(EVERY_MS, 10 * (this.d.now() - from)));
        });
    }
  }

  /** The other server has stopped the group: the rest of its files. */
  async last(g: FailoverGroup) {
    for (const app of this.of(g)) {
      while (this.busy.has(app)) await this.busy.get(app);
      await this.alone(app, () => this.mirror(g, app, true));
    }
  }

  private alone(app: string, fn: () => Promise<void>) {
    const work = fn();
    const done = work.catch(() => {}).then(() => void this.busy.delete(app));
    this.busy.set(app, done);
    return done.then(() => work);
  }

  private async mirror(g: FailoverGroup, app: string, last: boolean) {
    const epoch = this.d.epoch(g.id);
    const still = () => {
      if (!this.d.theirs(g.id) || this.d.epoch(g.id) !== epoch) throw new Error('the group has moved');
    };
    const root = this.d.root(app);
    const here = new Map<string, Entry>();
    for await (const e of walk(root)) here.set(e[0], e);
    let young = false;
    const at = await this.each(`files:${app}`, still, async (e, now) => {
      const mine = here.get(e[0]);
      here.delete(e[0]);
      if (mine && same({ size: mine[1], mtime: mine[2] }, e[1], e[2])) return;
      if (!last && now - e[3] < this.settled) return void (young = true); // the next time
      if (!(await this.fetch(app, e, still)) && last) throw new Error(`${e[0]} could not be read there`);
    });
    // Only after a whole list: what it does not name is gone there.
    for (const file of here.keys()) {
      still();
      await fs.rm(path.join(root, file), { force: true });
    }
    await fs.rm(path.join(root, TMP), { recursive: true, force: true });
    still();
    // With some still being written there, "until" is a little earlier.
    this.d.store.saveFiles(app, { epoch, at: young ? at - this.settled : at });
  }

  /** What was uploaded on the lost server after the last comparison. */
  private async rescue(g: FailoverGroup, app: string) {
    const s = this.d.store.files(app)!;
    const epoch = this.d.epoch(g.id);
    const still = () => {
      if (!this.d.mine(g.id) || this.d.epoch(g.id) !== epoch) throw new Error('the group has moved');
    };
    const root = this.d.root(app);
    let n = 0;
    await this.each(`rescue:${app}`, still, async (e) => {
      // Older ones were here: if one is not, it was deleted since.
      if (e[3] < s.at - this.settled) return;
      // Here only in part, if its upload was still going on.
      const mine = await unless(fs.lstat(path.join(root, e[0])));
      if (mine && same({ size: mine.size, mtime: mine.mtimeMs }, e[1], e[2])) return;
      if (!(await this.fetch(app, e, still))) throw new Error(`${e[0]} could not be read there`);
      n++;
    });
    still();
    this.d.store.saveFiles(app, { epoch: s.epoch, at: s.at });
    if (n) this.d.event('files-rescued', g.id, String(n));
  }

  /** The other server's list, some at a time. Returns the time there when it was made. */
  private async each(name: string, still: () => void, work: (e: Entry, now: number) => Promise<unknown>) {
    const from = await this.d.stream(name);
    const running = new Set<Promise<void>>();
    let failed: { e: unknown } | null = null;
    let now = 0;
    let whole = false;
    try {
      const lines = createInterface({ input: from, crlfDelay: Infinity });
      // readline does not pass on that the connection broke; `whole` tells.
      from.on('error', () => lines.close());
      for await (const line of lines) {
        if (failed) break;
        const x = JSON.parse(line) as { now?: number; end?: true } | Entry;
        if (!Array.isArray(x)) {
          now = x.now ?? now;
          whole = x.end === true;
          continue;
        }
        if (!safe(x[0])) throw new Error('invalid file name');
        still();
        const p: Promise<void> = Promise.resolve(work(x, now))
          .then(() => {})
          .catch((e) => void (failed ??= { e }))
          .finally(() => running.delete(p));
        running.add(p);
        if (running.size >= AT_ONCE) await Promise.race(running);
      }
    } finally {
      await Promise.all(running);
      from.destroy();
    }
    if (failed) throw (failed as { e: unknown }).e;
    if (!whole) throw new Error('the list of files broke off');
    return now;
  }

  /** false: it is no longer there. In place only when it is whole. */
  private async fetch(app: string, [file, size, mtime]: Entry, still: () => void) {
    const root = this.d.root(app);
    const tmp = path.join(root, TMP, `${process.pid}-${++count}`);
    await fs.mkdir(path.dirname(tmp), { recursive: true });
    const from = await this.d.stream(`file:${app}:${file}`).catch((e: Error) => {
      if (e.message === GONE) return null;
      throw e;
    });
    if (!from) return false;
    try {
      const head = new Head();
      await pipeline(from, head, createWriteStream(tmp, { mode: 0o644 }));
      if (!head.text) throw new Error(`${file} broke off`);
      const { attributes, end } = JSON.parse(head.text) as { attributes: string; end: number };
      const got = (await fs.stat(tmp)).size;
      if (got !== end) throw new Error(`${file} broke off`);
      if (got !== size) return false; // still being written: the next time
      if (attributes) await setAttributes(tmp, attributes);
      await fs.utimes(tmp, new Date(), new Date(mtime));
      still();
      const to = path.join(root, file);
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.rename(tmp, to);
      return true;
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  // ---------------- for the other server ----------------

  /** Answers `files:`, `rescue:` and `file:`; false: it is something else. */
  async send(name: string, groups: FailoverGroup[], out: Writable): Promise<boolean> {
    const [, what, app, file] = /^(files|rescue|file):(sb\.[a-z0-9-]+)(?::([^]+))?$/.exec(name) ?? [];
    if (!what) return false;
    const g = groups.find((x) => this.of(x).includes(app));
    if (!g) throw new Error('unknown request');
    const root = this.d.root(app);
    if (what === 'file') {
      if (!file || !safe(file)) throw new Error('unknown request');
      await sendFile(path.join(root, file), out);
      return true;
    }
    if (what === 'files' && !this.d.mine(g.id)) throw new Error('it does not run here');
    // The other side would remove what only it has.
    if (what === 'files' && this.d.store.files(app)?.rescue) throw new Error('files of the other server come first');
    if (what === 'rescue' && !this.d.theirs(g.id)) throw new Error('it was not taken over');
    await pipeline(async function* () {
      yield `${JSON.stringify({ now: Date.now() })}\n`;
      for await (const e of walk(root)) yield `${JSON.stringify(e)}\n`;
      yield `${JSON.stringify({ end: true })}\n`;
    }, out);
    return true;
  }

  status(g: FailoverGroup) {
    const apps = this.of(g);
    if (!apps.length) return null;
    const complete = this.d.mine(g.id) ? null : this.complete(g);
    return { complete, error: apps.map((a) => this.problems.get(a)).find(Boolean) ?? null };
  }
}

const GONE = 'no such file';
let count = 0;

/** A line of JSON, then the file as it is. */
async function sendFile(file: string, out: Writable) {
  if (!(await unless(fs.lstat(file)))?.isFile()) throw new Error(GONE);
  // Open, it can be read to the end even if it is deleted meanwhile.
  const open = await unless(fs.open(file, 'r'));
  if (!open) throw new Error(GONE);
  try {
    const { size } = await open.stat();
    const attributes = await readAttributes(file).catch(async (e) => {
      throw (await unless(fs.lstat(file))) ? e : new Error(GONE);
    });
    out.write(`${JSON.stringify({ attributes, end: size })}\n`);
    await pipeline(size ? open.createReadStream({ end: size - 1 }) : [], out);
  } finally {
    await open.close();
  }
}

/** The type, cache and encoding Storage keeps with a file, as `setfattr --restore` takes them. */
async function readAttributes(file: string) {
  const r = await run('getfattr', ['-d', '-e', 'base64', '--absolute-names', '--', file], { timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error(`the type of a file could not be read: ${r.stderr.trim().slice(-200)}`);
  return r.stdout
    .split('\n')
    .filter((l) => l.startsWith('user.'))
    .join('\n');
}

async function setAttributes(file: string, attributes: string) {
  if (attributes.split('\n').some((l) => !l.startsWith('user.'))) throw new Error('invalid attributes');
  const r = await run('setfattr', ['--restore=-'], { input: `# file: ${file}\n${attributes}\n`, timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error(`the type of a file could not be written: ${r.stderr.trim().slice(-200)}`);
}

/** Takes the first line off a stream. */
class Head extends Transform {
  text = '';
  private parts: Buffer[] | null = [];
  override _transform(chunk: Buffer, _enc: string, done: (e?: Error | null, d?: Buffer) => void) {
    if (!this.parts) return done(null, chunk);
    const at = chunk.indexOf(10);
    this.parts.push(at < 0 ? chunk : chunk.subarray(0, at));
    if (this.parts.reduce((n, p) => n + p.length, 0) > HEAD_MAX) return done(new Error('invalid file'));
    if (at < 0) return done();
    this.text = Buffer.concat(this.parts).toString();
    this.parts = null;
    done(null, chunk.subarray(at + 1));
  }
}
