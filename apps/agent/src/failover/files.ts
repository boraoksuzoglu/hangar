// Files on a server's disk that belong to something protected, for the copy on
// the other server:
//   - the Storage of a Supabase project. A file there never changes once it is
//     uploaded (a new version is a new file);
//   - persistent folders, whose files change in place (failover/folders.ts).
// The standby fetches what is different and removes what is gone.
//
// - Every 15 s the standby compares. In a planned switch it compares once
//   more after everything has stopped, so nothing is missing.
// - After a crash, files uploaded in the last seconds may exist on the lost
//   server only. When it returns, the new owner fetches them first ("rescue").
//   Until that is done the other side removes nothing: it gets no list.
//   In a persistent folder that is only done for uploads. Whatever else is
//   different on the lost server is not mixed in: it is put aside there for
//   14 days ("kept"), and the admin is told.
// - The standby counts as complete for the time (epoch) in which it finished a
//   comparison. Only then may it take the group over.

import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Transform, type Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { run } from '../lib/exec.ts';
import { applyRedo, BLOCK, difference, hashes, saveRedo } from './blocks.ts';
import {
  dropBeside,
  folderInside,
  MAX_FILES,
  moveTo,
  openInside,
  putInside,
  putSimple,
  rights,
  mustFit,
  setRights,
  snapshot,
  unless,
  walkLive,
  type Extra,
  type LiveEntry,
} from './folders.ts';
import type { FailoverGroup, FailoverStore } from './store.ts';

const EVERY_MS = 15_000;
const SETTLED_MS = 5_000; // its type is written a moment after the file itself
const AT_ONCE = 6;
const SAME_TICK_MS = 20; // clocks of file systems are coarse
/**
 * What is being copied. Beside a persistent folder, not in it: the app could
 * put something there itself. (Only the panel's is no volume, and no app's.)
 */
const TMP = '.hangar-copy';
const workOf = ({ root, live, inside }: Place) => path.join(live && !inside ? path.dirname(root) : root, TMP);
const HEAD_MAX = 256 * 1024;

const KEEP_DAYS = 14;

type Entry = [file: string, size: number, mtime: number, ctime: number, x?: Extra];
/** A folder that is kept the same. `live`: a persistent one. `rescue`: where new files are uploads. */
type Set = { key: string; root: string; live: boolean; inside?: true; rescue?: string; skip: string[]; every: number };
type Place = Pick<Set, 'root' | 'live' | 'inside'>;
type Deps = {
  store: FailoverStore;
  root: (app: string) => string;
  now: () => number;
  epoch: (group: string) => number;
  /** The other server owns the group. */
  theirs: (group: string) => boolean;
  mine: (group: string) => boolean;
  stream: (name: string, have?: Buffer) => Promise<Readable>;
  settledMs?: number;
  event: (type: string, group: string, detail?: string) => void;
};

const safe = (file: string) =>
  !!file && !file.includes('\0') && !file.split('/').some((x) => x === '' || x === '.' || x === '..');

const same = (s: { size: number; mtime: number }, size: number, mtime: number) =>
  // A time that was set comes back up to a millisecond off.
  s.size === size && Math.abs(s.mtime - mtime) < 2;

async function* walk(root: string, at = '', seen = { n: 0 }): AsyncGenerator<Entry> {
  // One that was just emptied. The root itself has to be there: without it
  // (a disk that is not mounted) everything would look deleted.
  const all = at
    ? ((await unless(fs.readdir(path.join(root, at), { withFileTypes: true }))) ?? [])
    : await fs.readdir(root, { withFileTypes: true });
  for (const e of all) {
    const file = at ? `${at}/${e.name}` : e.name;
    if (file === TMP) continue;
    if (++seen.n > MAX_FILES) throw new Error(`more than ${MAX_FILES} files in one folder`);
    if (e.isDirectory()) yield* walk(root, file, seen);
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
  /** Files being put in their place right now: what uses them must not start yet. */
  private readonly placing = new Map<string, number>();
  private readonly checked = new Map<string, Promise<void> | true>();
  /** Files that were being written to when they were read there. */
  private readonly again = new Set<string>();
  private readonly retry = 15_000;

  constructor(d: Deps) {
    this.d = d;
    this.settled = d.settledMs ?? SETTLED_MS;
  }

  /** The folders of the group that are kept the same here. */
  private of(g: FailoverGroup): Set[] {
    return g.apps.flatMap(({ slug }) => {
      const d = this.d.store.desired(slug);
      return [
        ...(d?.files
          ? [{ key: slug, root: this.d.root(slug), live: false, rescue: '', skip: [TMP], every: EVERY_MS }]
          : []),
        ...(d?.folders ?? []).map((f) => ({
          key: `${slug}@${f.id}`,
          root: f.path,
          live: true,
          inside: f.inside,
          rescue: f.rescue,
          skip: [TMP, ...(f.skip ?? [])],
          every: f.every ?? EVERY_MS,
        })),
      ];
    });
  }

  /** Everything was here at some moment since the other server owns the group. */
  complete(g: FailoverGroup) {
    return !this.behind(g).length;
  }
  private behind(g: FailoverGroup) {
    return this.of(g).filter(
      ({ key, live }) =>
        this.d.store.files(key)?.epoch !== this.d.epoch(g.id) ||
        // Something may still be half written since the last start.
        (live && this.checked.get(key) !== true),
    );
  }

  /** `planned`: a switch on purpose waits for files that are on their way (last), so they are no reason against it. */
  missing(g: FailoverGroup, planned = false) {
    if (!this.d.theirs(g.id)) return [];
    const late = this.behind(g);
    // A database that is being written into right now is neither the old nor the new one.
    const now = planned
      ? []
      : this.of(g).filter((s) => s.live && this.placing.get(s.key) && !late.some((x) => x.key === s.key));
    return [...late, ...now].map(({ key }) => `${key.split('@')[0]}: not all of its files are here yet`);
  }

  /**
   * Nothing is being written into its folders any more. The first time after
   * a start: what was cut off is finished before anything may use it.
   */
  settledDown(g: FailoverGroup) {
    let ok = true;
    for (const set of this.of(g)) {
      const { key, root, live, inside } = set;
      if (this.placing.get(key)) ok = false;
      if (live && this.d.mine(g.id) && this.d.store.files(key)?.epoch === DAMAGED) {
        this.problems.set(key, 'a database was cut off while it was copied');
        ok = false;
      }
      if (!live || this.checked.get(key) === true) continue;
      ok = false;
      if (this.checked.has(key)) continue;
      this.checked.set(
        key,
        redoAll(root, workOf(set))
          .then(async (all) => {
            // Left by an older version, in the folder: not to be trusted, so everything comes again.
            const old = !inside && !this.d.mine(g.id) && (await unless(fs.lstat(path.join(root, TMP)))) !== null;
            const whole = all && !old;
            // In use here, there is no other one to fetch: better not started than on damaged data.
            if (!whole && this.d.mine(g.id)) throw new Error('a database was cut off while it was copied');
            if (!whole) this.damaged(key);
            await clear(set);
            this.checked.set(key, true);
          })
          .catch((e: Error) => {
            this.problems.set(key, e.message);
            setTimeout(() => this.checked.delete(key), this.retry).unref(); // tried again
          }),
      );
    }
    return ok;
  }

  /**
   * This server has just handed the group over: until then it had everything,
   * so it can take it back at once if the other one is lost. `at`: the time
   * there, when it had the last files.
   */
  handed(g: FailoverGroup, at?: number) {
    if (at === undefined || !this.d.theirs(g.id)) return;
    for (const { key } of this.of(g)) this.d.store.saveFiles(key, { epoch: this.d.epoch(g.id), at });
  }

  /**
   * The other server owned it all along: what was complete still is. It may
   * be lost before there is another comparison.
   */
  renewed(g: FailoverGroup, was: number, now: number) {
    for (const { key } of this.of(g)) {
      const s = this.d.store.files(key);
      if (s?.epoch === was) this.d.store.saveFiles(key, { ...s, epoch: now });
    }
  }

  /** Called when this server took the group over from one that is lost. */
  tookOver(g: FailoverGroup) {
    for (const set of this.of(g)) {
      const { key, live, rescue } = set;
      // Half a file, if one was just on its way; never what a cut off copy is finished with.
      if (!this.placing.get(key) && (!live || this.checked.get(key) === true)) void clear(set).catch(() => {});
      const s = this.d.store.files(key);
      if (!s) continue;
      if (rescue !== undefined) this.d.store.saveFiles(key, { ...s, rescue: true });
      this.d.event(rescue === undefined ? 'folders-until' : 'files-until', g.id, new Date(s.at).toISOString());
    }
  }

  /** Every second; compares when it is time to. */
  tick(g: FailoverGroup) {
    if (!this.settledDown(g)) return;
    for (const set of this.of(g)) {
      const { key } = set;
      const mine = this.d.mine(g.id);
      const s = this.d.store.files(key);
      // If this server is lost now, what it has and the other one does not is kept.
      if (mine && set.live && !s?.owned) this.d.store.saveFiles(key, { epoch: 0, at: 0, ...s, owned: true });
      if (this.busy.has(key) || this.d.now() < (this.next.get(key) ?? -Infinity)) continue;
      const rescue = mine && s?.rescue;
      if (!rescue && !this.d.theirs(g.id)) continue;
      const from = this.d.now();
      void this.alone(key, () => (rescue ? this.rescue(g, set) : this.mirror(g, set, false)))
        .then(
          () => void this.problems.delete(key),
          (e: Error) => void this.problems.set(key, e.message),
        )
        .finally(() => {
          // Many files take a while to compare: not all the time then.
          this.next.set(key, this.d.now() + Math.max(set.every, 10 * (this.d.now() - from)));
        });
    }
  }

  /** The other server has stopped the group: the rest of its files. */
  async last(g: FailoverGroup) {
    for (const until = Date.now() + 30_000; !this.settledDown(g); await new Promise((ok) => setTimeout(ok, 50)))
      if (Date.now() > until) throw new Error('an earlier copy could not be finished');
    for (const set of this.of(g)) {
      while (this.busy.has(set.key)) await this.busy.get(set.key);
      await this.alone(set.key, () => this.mirror(g, set, true));
    }
  }

  private alone(app: string, fn: () => Promise<void>) {
    const work = fn();
    const done = work.catch(() => {}).then(() => void this.busy.delete(app));
    this.busy.set(app, done);
    return done.then(() => work);
  }

  private async mirror(g: FailoverGroup, set: Set, last: boolean) {
    const { key, root, live, skip } = set;
    const epoch = this.d.epoch(g.id);
    const still = () => {
      if (!this.d.theirs(g.id) || this.d.epoch(g.id) !== epoch) throw new Error('the group has moved');
    };
    // The first comparison after this server was lost: what is different here is kept.
    const owned = this.d.store.files(key)?.owned === true;
    let kept = 0;
    const aside = async (file: string) => {
      // It went with the folder it was in.
      if (!(await unless(fs.lstat(path.join(root, file))))) return;
      if (!owned) return void (await fs.rm(path.join(root, file), { recursive: true, force: true }));
      kept++;
      await moveTo(root, file, this.keptAt(key, epoch));
    };
    const here = new Map<string, Entry>();
    for await (const e of live ? walkLive(root, true, skip) : walk(root)) here.set(e[0], e);
    let young = false;
    const at = await this.each(
      `files${live && last ? '!' : ''}:${key}`,
      still,
      async (e, now) => {
        const mine = here.get(e[0]);
        here.delete(e[0]);
        const x = e[4];
        if (live !== !!x) throw new Error('invalid list');
        if (x && x.t !== 'f' && x.t !== 'q') return putSimple(root, e as LiveEntry, aside);
        const there = mine && mine[4]?.t !== 'd' && mine[4]?.t !== 'l';
        // A snapshot has a size of its own.
        const again = this.again.delete(`${key}:${e[0]}`);
        if (there && !again && same({ size: x?.t === 'q' ? e[1] : mine[1], mtime: mine[2] }, e[1], e[2]))
          return x && setRights(path.join(root, e[0]), x);
        if (!live && !last && now - e[3] < this.settled) return void (young = true); // the next time
        if (there && x?.t === 'q' && !owned && (await this.update(set, e, still))) return;
        if (await this.fetch(set, e, still, last, mine ? aside : null)) return;
        // Without a database, or with half of one, the folder is of no use.
        if (last || x?.t === 'q') throw new Error(`${e[0]} could not be read there`);
        young = true;
      },
      (x) => setRights(root, x),
    );
    // Only after a whole list: what it does not name is gone there. What is in a folder goes before it.
    for (const file of [...here.keys()].reverse()) {
      still();
      const [, , , , x] = here.get(file)!;
      if (x?.t === 'd') await fs.rmdir(path.join(root, file)).catch(() => {});
      else await aside(file);
    }
    await clear(set);
    still();
    // With some still being written there, "until" is a little earlier.
    this.d.store.saveFiles(key, { epoch, at: young ? at - this.settled : at });
    if (kept) this.d.event('files-kept', g.id, `${kept}, ${this.keptAt(key, epoch)}`);
    await this.dropKept();
  }

  private keptAt = (key: string, epoch: number) => path.join(this.d.store.dir, 'kept', `${key}-${epoch}`);
  private async dropKept() {
    const dir = path.join(this.d.store.dir, 'kept');
    for (const name of (await unless(fs.readdir(dir))) ?? []) {
      const s = await unless(fs.stat(path.join(dir, name)));
      if (s && Date.now() - s.mtimeMs > KEEP_DAYS * 86400_000)
        await fs.rm(path.join(dir, name), { recursive: true, force: true });
    }
  }

  /** What was uploaded on the lost server after the last comparison. */
  private async rescue(g: FailoverGroup, set: Set) {
    const { key, root, live } = set;
    const s = this.d.store.files(key)!;
    const epoch = this.d.epoch(g.id);
    const still = () => {
      if (!this.d.mine(g.id) || this.d.epoch(g.id) !== epoch) throw new Error('the group has moved');
    };
    let n = 0;
    await this.each(`rescue:${key}`, still, async (e) => {
      // Older ones were here: if one is not, it was deleted since.
      if (e[3] < s.at - this.settled) return;
      if (live && (e[4]?.t !== 'f' || !e[0].startsWith(set.rescue!))) return;
      // Here only in part, if its upload was still going on.
      const mine = await unless(fs.lstat(path.join(root, e[0])));
      if (mine && (live || same({ size: mine.size, mtime: mine.mtimeMs }, e[1], e[2]))) return;
      if (!(await this.fetch(set, e, still, true, null))) throw new Error(`${e[0]} could not be read there`);
      n++;
    });
    await clear(set);
    still();
    this.d.store.saveFiles(key, { epoch: s.epoch, at: s.at });
    if (n) this.d.event('files-rescued', g.id, String(n));
  }

  /** The other server's list, some at a time. Returns the time there when it was made. */
  private async each(
    name: string,
    still: () => void,
    work: (e: Entry, now: number) => Promise<unknown>,
    top?: (x: Extra) => Promise<unknown>,
  ) {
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
        const x = JSON.parse(line) as { now?: number; end?: true; top?: Extra } | Entry;
        if (!Array.isArray(x)) {
          now = x.now ?? now;
          if (x.top) await top?.(x.top);
          whole = x.end === true;
          continue;
        }
        if (!safe(x[0])) throw new Error('invalid file name');
        still();
        // What is in a folder comes after it.
        if (x[4]?.t === 'd' || x[4]?.t === 'l') {
          await work(x, now);
          continue;
        }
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

  /**
   * false: it is no longer there, or changes too fast to be read. In place
   * only when it is whole. `aside` takes away the one that is there.
   */
  private async fetch(
    set: Set,
    [file, size, mtime, , x]: Entry,
    still: () => void,
    last: boolean,
    aside: ((file: string) => Promise<void>) | null,
  ) {
    const { key, root, live } = set;
    const tmp = path.join(workOf(set), `${process.pid}-${++count}`);
    await fs.mkdir(path.dirname(tmp), { recursive: true });
    await mustFit(path.dirname(tmp), size);
    const from = await this.d.stream(`file${live && last ? '!' : ''}:${key}:${file}`).catch((e: Error) => {
      if (e.message === GONE) return null;
      throw e;
    });
    if (!from) return false;
    try {
      const head = new Head();
      await pipeline(from, head, createWriteStream(tmp, { mode: 0o644 }));
      if (!head.text) throw new Error(`${file} broke off`);
      const h = JSON.parse(head.text) as { attributes: string; end: number; mtime?: number; fresh?: true };
      if (h.fresh) this.again.add(`${key}:${file}`);
      const got = (await fs.stat(tmp)).size;
      if (got !== h.end) throw new Error(`${file} broke off`);
      if (!live && got !== size) return false; // still being written: the next time
      if (h.attributes) await setAttributes(tmp, h.attributes);
      if (x) await setRights(tmp, x);
      // Its time when it was read: if it was written to since, it comes again.
      await fs.utimes(tmp, new Date(), new Date(h.mtime ?? mtime));
      return await this.place(key, async () => {
        still();
        if (x?.t === 'q')
          await dropBeside(root, file, aside ?? (async (f) => fs.rm(path.join(root, f), { force: true })));
        if (aside && live) await aside(file);
        await putInside(root, file, tmp, x);
        return true;
      });
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  /** Not to be used before it has come as a whole again. */
  private damaged(key: string) {
    this.d.store.saveFiles(key, { at: 0, ...this.d.store.files(key), epoch: DAMAGED });
  }

  /** A database that is here already: only what changed in it. false: it has to come as a whole. */
  private async update(set: Set, [file, , , , x]: Entry, still: () => void) {
    const { key, root } = set;
    const to = path.join(await folderInside(root, file, x), path.basename(file));
    const { size: old } = await fs.stat(to);
    if (old < 4 * BLOCK || old > 32 * 1024 ** 3) return false;
    const redo = path.join(workOf(set), `${REDO}${process.pid}-${++count}`);
    await fs.mkdir(path.dirname(redo), { recursive: true });
    const from = await this.d.stream(`file:${key}:${file}`, await hashes(to)).catch((e: Error) => {
      if (e.message === GONE) return null;
      throw e;
    });
    if (!from) return false;
    const part = `${redo}.part`;
    try {
      const head = new Head();
      await saveRedo(from, [head], part);
      const h = JSON.parse(head.text) as { end: number; mtime: number; blocks?: true; fresh?: true };
      if (!h.blocks) throw new Error('invalid answer');
      if (h.fresh) this.again.add(`${key}:${file}`);
      return await this.place(key, async () => {
        still();
        await fs.writeFile(`${redo}.json`, JSON.stringify({ file, size: h.end, mtime: h.mtime }), { flush: true });
        await syncFolder(path.dirname(redo));
        await fs.rename(part, redo);
        await syncFolder(path.dirname(redo));
        // From here on it is finished even if this machine stops (redoAll).
        await dropBeside(root, file, async (f) => fs.rm(path.join(root, f), { force: true }));
        const whole = await applyRedo(redo, to, h.end, h.mtime).catch((e) => {
          this.damaged(key); // no space, for example
          throw e;
        });
        if (!whole) this.damaged(key);
        await fs.rm(redo, { force: true });
        await fs.rm(`${redo}.json`, { force: true });
        if (whole && x) await setRights(to, x);
        return whole;
      });
    } finally {
      await fs.rm(part, { force: true });
    }
  }

  private async place<T>(key: string, fn: () => Promise<T>): Promise<T> {
    this.placing.set(key, (this.placing.get(key) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      this.placing.set(key, this.placing.get(key)! - 1);
    }
  }

  // ---------------- for the other server ----------------

  /**
   * Answers `files:`, `rescue:` and `file:`; false: it is something else.
   * With "!" nothing writes to the folder any more.
   */
  async send(name: string, groups: FailoverGroup[], out: Writable, have?: Buffer): Promise<boolean> {
    const [, what, stopped, key, file] =
      /^(files|rescue|file)(!?):([a-z0-9.-]+(?:@[a-z0-9]+)?)(?::([^]+))?$/.exec(name) ?? [];
    if (!what) return false;
    const g = groups.find((x) => this.of(x).some((s) => s.key === key));
    const set = g && this.of(g).find((s) => s.key === key);
    if (!g || !set) throw new Error('unknown request');
    const { root, live, skip } = set;
    if (what === 'file') {
      if (!file || !safe(file) || skip.includes(file.split('/')[0])) throw new Error('unknown request');
      await (live ? this.sendLive(root, file, !!stopped, out, have) : sendFile(path.join(root, file), out));
      return true;
    }
    if (what === 'files' && !this.d.mine(g.id)) throw new Error('it does not run here');
    // The other side would remove what only it has.
    if (what === 'files' && this.d.store.files(key)?.rescue) throw new Error('files of the other server come first');
    if (what === 'rescue' && !this.d.theirs(g.id)) throw new Error('it was not taken over');
    const top = live ? await rights(root) : undefined;
    const entries = live ? walkLive(root, !!stopped || what === 'rescue', skip) : walk(root);
    await pipeline(async function* () {
      yield `${JSON.stringify({ now: Date.now(), top })}\n`;
      for await (const e of entries) yield `${JSON.stringify(e)}\n`;
      yield `${JSON.stringify({ end: true })}\n`;
    }, out);
    return true;
  }

  private async sendLive(root: string, file: string, stopped: boolean, out: Writable, have?: Buffer) {
    const s = await unless(fs.lstat(path.join(root, file)));
    if (!s?.isFile()) throw new Error(GONE);
    let open = await openInside(root, file);
    if (!open) throw new Error(GONE);
    let made: string | null = null;
    try {
      const first = Buffer.alloc(16);
      await open.read(first, 0, 16, 0);
      let { mtimeMs: mtime } = await open.stat();
      if (!stopped && first.toString('latin1').startsWith('SQLite format 3')) {
        const wal = await unless(fs.lstat(path.join(root, `${file}-wal`)));
        if (wal?.size) mtime = Math.max(mtime, wal.mtimeMs);
        const dir = path.join(this.d.store.dir, 'tmp');
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        made = path.join(dir, `${process.pid}-${++count}`);
        await open.close();
        open = null;
        if (!(await snapshot(root, file, made))) throw new Error(GONE);
        open = await fs.open(made, 'r');
      }
      // Written to a moment ago: one more write could get the same time and
      // never be noticed. The other side compares it once more.
      const fresh = !stopped && Date.now() - mtime < SAME_TICK_MS;
      const { size } = await open.stat();
      if (have) {
        if (!made) throw new Error(GONE); // no database any more
        out.write(`${JSON.stringify({ blocks: true, end: size, mtime: Math.floor(mtime), fresh })}\n`);
        return await pipeline(difference(made, have), out);
      }
      out.write(`${JSON.stringify({ attributes: '', end: size, mtime: Math.floor(mtime), fresh })}\n`);
      await pipeline(size ? open.createReadStream({ end: size - 1 }) : [], out);
    } finally {
      await open?.close();
      if (made) await fs.rm(made, { force: true });
    }
  }

  status(g: FailoverGroup) {
    const sets = this.of(g);
    if (!sets.length) return null;
    const complete = this.d.mine(g.id) ? null : this.complete(g);
    return { complete, error: sets.map((x) => this.problems.get(x.key)).find(Boolean) ?? null };
  }
}

/** Finishes what a stop of the machine cut off (failover/blocks.ts). */
async function redoAll(root: string, dir: string): Promise<boolean> {
  let whole = true;
  for (const name of (await unless(fs.readdir(dir))) ?? []) {
    if (!name.startsWith(REDO) || name.includes('.')) continue;
    const redo = path.join(dir, name);
    const { file, size, mtime } = JSON.parse(await fs.readFile(`${redo}.json`, 'utf8')) as Record<string, never>;
    const to = path.join(await folderInside(root, file), path.basename(file));
    await dropBeside(root, file, async (f) => fs.rm(path.join(root, f), { force: true }));
    whole = (await applyRedo(redo, to, size, mtime)) && whole;
  }
  return whole;
}

async function clear(set: Place) {
  await fs.rm(workOf(set), { recursive: true, force: true });
  if (set.live) await fs.rm(path.join(set.root, TMP), { recursive: true, force: true });
}

async function syncFolder(dir: string) {
  const open = await fs.open(dir, 'r');
  await open.sync().finally(() => open.close());
}

const DAMAGED = -1; // as the epoch of a folder
const REDO = 'redo-';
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
