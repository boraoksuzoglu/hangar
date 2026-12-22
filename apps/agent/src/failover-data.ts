// The databases of protected groups on this server (failover). Each is one
// of these:
//   primary  the database itself. Also after its server was lost: it may have
//            what the other one never got, so it never runs here again before
//            it was wound back.
//   handed   it was: stopped cleanly, and the other server has all of it.
//   standby  the live copy of the one on the other server. Its container
//            runs all the time.
//   empty    nothing yet.
//
// Where the group runs (failover-guard.ts decides): the copy becomes the
// database, and it is watched whether the other server's copy is complete.
// Only a complete one is ever taken over, so while it is not, that has to be
// on record BEFORE the database confirms anything without it.
//
// Everywhere else: whatever is here becomes a copy again, by itself.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import type { Guard } from './failover-guard.ts';
import { join } from './failover-link.ts';
import * as realPg from './failover-pg.ts';
import type { DbMode, FailoverConfig, FailoverGroup, FailoverStore } from './failover-store.ts';
import { log } from './log.ts';

export type Pg = Pick<
  typeof realPg,
  | 'state'
  | 'setWaits'
  | 'settle'
  | 'makeSlot'
  | 'renewSlot'
  | 'promote'
  | 'copy'
  | 'rewind'
  | 'follow'
  | 'endOf'
  | 'hasAll'
  | 'pgPassword'
>;

export type DataDeps = {
  store: FailoverStore;
  guard: () => Guard;
  config: () => FailoverConfig;
  now: () => number;
  pg?: Pg;
  start: (container: string) => Promise<unknown>;
  running: (container: string) => boolean;
  exists: (container: string) => boolean;
  /** To the database of the other server. */
  tunnel: (db: string) => Promise<Duplex | null>;
  ask: <T>(name: string, body: object, timeoutMs?: number) => Promise<T>;
  event: (type: string, group: string, detail: string) => void;
};

/** The copy may be away this long before the database goes on without it. */
const ALONE_MS = 10_000;
/** One that is connected but does not get there. */
const STUCK_MS = 60_000;
const RETRY_MS = 15_000;
/** How often a database with a complete copy is looked at. */
const GOOD_MS = 2_500;
/** A copy that receives nothing for so long, with the other server there, is made anew. */
const DEAF_MS = 5 * 60_000;
/** One that does not even start may still be working through its log. */
const DEAD_MS = 15 * 60_000;

type Watch = {
  busy: boolean; // something is being done with it
  next: number; // not before
  mine: boolean;
  mark: string | null; // the log when commits began to wait for the copy
  pid: number; // the connection it was seen complete on
  good: boolean;
  badSince: number | null;
  up: boolean; // where the group runs: it takes writes
  receiving: boolean;
  deafSince: number | null;
  error: string | null;
};

export class Databases {
  private readonly d: DataDeps;
  private readonly pg: Pg;
  private readonly watched = new Map<string, Watch>();
  private readonly doors = new Map<string, net.Server>();
  private readonly recording = new Set<string>();
  private readonly told = new Map<string, string>();

  constructor(d: DataDeps) {
    this.d = d;
    this.pg = d.pg ?? realPg;
  }

  private of(id: string): Watch {
    let w = this.watched.get(id);
    if (!w) {
      w = {
        busy: false,
        next: -Infinity,
        mine: false,
        mark: null,
        pid: 0,
        good: false,
        badSince: null,
        up: false,
        receiving: false,
        deafSince: null,
        error: null,
      };
      this.watched.set(id, w);
    }
    return w;
  }

  private password(id: string) {
    return this.pg.pgPassword(this.d.config().key, id);
  }

  container(id: string) {
    return this.d.store.database(id)?.pg.container ?? null;
  }

  /** Its containers that must not run while the other server has the group. */
  live(g: FailoverGroup): string[] {
    return g.dbs.flatMap((id) => {
      const db = this.d.store.database(id);
      return db && db.mode !== 'standby' && this.d.running(db.pg.container) ? [db.pg.container] : [];
    });
  }

  /** Why the group could not start here. */
  missing(g: FailoverGroup): string[] {
    return g.dbs.flatMap((id) => {
      const db = this.d.store.database(id);
      if (!db) return [`${id}: no copy here yet`];
      if (!this.d.exists(db.pg.container)) return [`${id}: ${db.pg.container} is missing`];
      if (db.mode === 'empty') return [`${id}: its data is being copied`];
      // What was the database itself only starts again as such where it
      // belongs. After a hand-over it still has everything until visitors are
      // let in on the other server.
      const mine = this.d.guard().owner(g.id)?.server === this.d.config().me;
      return db.mode !== 'primary' || mine ? [] : [`${id}: it is becoming a copy again`];
    });
  }

  /** All its databases take writes here: the apps can start. */
  up(g: FailoverGroup) {
    return g.dbs.every((id) => this.of(id).up);
  }

  /** The other server's copies are complete, and that is on record. */
  synced(g: FailoverGroup) {
    return g.dbs.every((id) => this.of(id).good) && this.d.guard().synced(g.id) === true;
  }

  /** A copy here that receives everything (asked before a planned switch). */
  following(g: FailoverGroup) {
    return g.dbs.every((id) => this.d.store.database(id)?.mode === 'standby' && this.of(id).receiving);
  }

  status(g: FailoverGroup) {
    // Not on record yet: the other server would not take over.
    const known = this.d.guard().synced(g.id) !== false;
    return g.dbs.map((id) => {
      const w = this.of(id);
      const { mode } = this.d.store.database(id) ?? {};
      return { id, mode: mode ?? null, complete: w.good && known, receiving: w.receiving, error: w.error };
    });
  }

  private set(id: string, mode: DbMode) {
    const db = this.d.store.database(id);
    if (db && db.mode !== mode) this.d.store.saveMode(id, mode);
  }

  /** Every second. `mine`: the group may run here. `theirs`: it belongs to the other server. */
  tick(g: FailoverGroup, mine: boolean, theirs: boolean) {
    for (const id of g.dbs) {
      this.door(id);
      const w = this.of(id);
      if (w.mine !== mine) w.next = -Infinity; // it has just come here, or left
      w.mine = mine;
      if (!mine) {
        w.up = false;
        w.good = false;
        w.mark = null;
        w.badSince = null;
      }
      if (w.busy || this.d.now() < w.next || !(mine || theirs)) continue;
      w.busy = true;
      void (mine ? this.own(g, id, w) : this.beCopy(g, id, w))
        .then(
          () => (w.error = null),
          (e: Error) => {
            if (w.error !== e.message) log.warn('failover', `${id}: ${e.message}`);
            w.error = e.message;
            // The one that runs is looked at every second, whatever happens.
            if (!mine) w.next = this.d.now() + RETRY_MS;
          },
        )
        .finally(() => (w.busy = false));
    }
    if (mine && g.dbs.length) void this.record(g);
  }

  // ---------------- where the group runs ----------------

  private async own(g: FailoverGroup, id: string, w: Watch) {
    const db = this.d.store.database(id);
    if (!db) return;
    // Not an answer: not up, and its copy cannot be known to be complete.
    const bad = () => {
      w.good = false;
      w.mark = null;
      w.badSince ??= this.d.now();
    };
    if (!this.d.running(db.pg.container)) {
      bad();
      if (db.mode === 'empty') throw new Error('there is no data here');
      await this.d.start(db.pg.container);
      return;
    }
    let s: realPg.PgState;
    try {
      s = await this.pg.state(db.pg, w.mark ?? undefined);
    } catch (e) {
      bad();
      throw e;
    }
    if (!this.d.guard().mayRun(g.id)) return;
    if (s.recovery || db.mode !== 'primary') {
      // On disk first: from here on it may have what the other one does not.
      this.set(id, 'primary');
      bad();
      await this.pg.promote(db.pg);
      log.info('failover', `${id}: the copy is the database now`);
      w.up = true;
      return;
    }
    if (!w.up) {
      await this.pg.makeSlot(db.pg);
      w.up = true;
    }
    // Twice on the same connection: one that went another way looks fine for
    // a moment while it keeps reconnecting.
    const same = !!s.copy && s.copy.pid === w.pid;
    w.pid = s.copy?.pid ?? 0;
    if (!s.waits) {
      bad();
      w.badSince = -Infinity; // nobody waits: that has to be on record at once
      if (!s.copy?.near || !same) return;
      // From the next look on every commit waits, and `mark` is taken then.
      await this.pg.setWaits(db.pg, true);
      w.badSince = this.d.now();
      return;
    }
    if (w.mark !== null && s.copy?.sync && s.copy.has && same) {
      w.good = true;
      w.badSince = null;
      w.next = this.d.now() + GOOD_MS;
      return;
    }
    w.good = false;
    w.badSince ??= this.d.now();
    // Goes on alone, once "no longer complete" is on record. Only here, where
    // `good` is decided too, and never while something else is being written.
    if (
      this.d.now() - w.badSince >= (s.copy ? STUCK_MS : ALONE_MS) &&
      this.d.guard().synced(g.id) === false &&
      !this.recording.has(g.id)
    ) {
      await this.pg.setWaits(db.pg, false);
      w.mark = null;
      return;
    }
    if (w.mark === null && s.copy) {
      await this.pg.settle(db.pg);
      w.mark = (await this.pg.state(db.pg)).at;
    }
  }

  /** Puts on record whether the copies are complete. */
  private async record(g: FailoverGroup) {
    if (this.recording.has(g.id)) return;
    this.recording.add(g.id);
    try {
      const guard = this.d.guard();
      const known = guard.synced(g.id);
      const all = g.dbs.map((id) => ({ id, w: this.of(id) }));
      if (all.every((x) => x.w.good)) {
        if (known !== true && (await guard.setSync(g.id, true))) this.tell('protected', g.id, '');
        return;
      }
      const gone = all.filter((x) => x.w.badSince !== null && this.d.now() - x.w.badSince >= ALONE_MS);
      if (gone.length && known !== false && (await guard.setSync(g.id, false)))
        this.tell('alone', g.id, gone.map((x) => x.id).join(', '));
    } catch (e) {
      log.warn('failover', `${g.id}: ${(e as Error).message}`);
    } finally {
      this.recording.delete(g.id);
    }
  }

  private tell(type: string, group: string, detail: string) {
    if (this.told.get(group) === type) return;
    this.told.set(group, type);
    this.d.event(type, group, detail);
  }

  // ---------------- everywhere else ----------------

  private async beCopy(g: FailoverGroup, id: string, w: Watch) {
    const db = this.d.store.database(id);
    if (!db || !this.d.exists(db.pg.container)) return;
    const running = this.d.running(db.pg.container);
    if (db.mode === 'standby') {
      w.next = this.d.now() + 5_000;
      const s = running ? await this.pg.state(db.pg).catch((e: Error) => e) : null;
      w.receiving = !!s && !(s instanceof Error) && s.receiving;
      if (w.receiving) return void (w.deafSince = null);
      const failed = running
        ? s
        : await this.d.start(db.pg.container).then(
            () => null,
            (e: Error) => e,
          );
      const other = await this.d
        .ask<{ up: boolean; lost: boolean }>('database', { group: g.id, db: id })
        .catch((e: Error) => {
          w.deafSince = null;
          throw e;
        });
      if (!other.up) return void (w.deafSince = null);
      w.deafSince ??= this.d.now();
      const limit = s && !(s instanceof Error) ? DEAF_MS : DEAD_MS;
      if (!other.lost && this.d.now() - w.deafSince < limit) {
        if (failed instanceof Error) throw failed;
        return;
      }
      log.warn('failover', `${id}: the copy cannot catch up any more and is made anew`);
      w.deafSince = null;
      this.set(id, 'empty');
      return;
    }
    w.receiving = false;
    // The guard ends it first.
    if (running) return;
    const owner = this.d.guard().owner(g.id);
    // Until visitors are let in there the group may still come back here.
    if (db.mode === 'primary' && !owner?.open) return;
    const other = await this.d.ask<{ up: boolean }>('database', { group: g.id, db: id });
    if (!other.up) return;
    const password = this.password(id);
    const here = () => this.d.guard().owner(g.id)?.server === this.d.config().peer;
    if (!here()) return;
    if (db.mode === 'handed') {
      await this.pg.follow(db.pg, password);
    } else {
      let fresh = db.mode === 'empty';
      if (!fresh)
        await this.pg.rewind(db.pg, password).catch((e: Error) => {
          log.warn('failover', `${id}: it could not be wound back (${e.message}); copying it anew`);
          fresh = true;
        });
      if (fresh) {
        this.set(id, 'empty');
        await this.d.ask('new-slot', { group: g.id, db: id }, 40_000);
        await this.pg.copy(db.pg, password);
      }
    }
    this.set(id, 'standby');
    log.info('failover', `${id}: a copy of the other server's database`);
    if (here()) await this.d.start(db.pg.container);
  }

  // ---------------- a planned switch ----------------

  /** After its containers were stopped: does the other server have everything? */
  async allThere(g: FailoverGroup): Promise<boolean> {
    for (const id of g.dbs) {
      const db = this.d.store.database(id)!;
      const end = await this.pg.endOf(db.pg);
      if (!end.clean) return false;
      const has = async () =>
        (await this.d.ask<{ all: boolean }>('has-all', { group: g.id, db: id, end: end.at }).catch(() => null))?.all;
      for (const until = this.d.now() + 15_000; !(await has()); await new Promise((ok) => setTimeout(ok, 300)))
        if (this.d.now() > until) return false;
    }
    return true;
  }

  /** It was handed over with everything: no winding back needed. */
  handed(g: FailoverGroup) {
    for (const id of g.dbs) this.set(id, 'handed');
  }

  /** What the other server asks about a database. */
  async answer(name: string, g: FailoverGroup, body: Record<string, unknown>) {
    const id = String(body.db);
    const db = g.dbs.includes(id) ? this.d.store.database(id) : null;
    if (!db) throw new Error(`no database ${id}`);
    if (name === 'has-all') return { all: db.mode === 'standby' && (await this.pg.hasAll(db.pg, String(body.end))) };
    if (name === 'database') {
      const up = this.d.guard().mayRun(g.id) && this.of(id).up;
      return { up, lost: up && (await this.pg.state(db.pg)).lost };
    }
    if (name === 'new-slot') {
      if (!this.d.guard().mayRun(g.id) || !this.of(id).up) throw new Error(`${id} is not up`);
      await this.pg.renewSlot(db.pg);
      return { ok: true };
    }
    throw new Error('unknown request');
  }

  // ---------------- the way to the other database ----------------

  /** The copy connects to a socket in a folder of its container; from there it goes over the link. */
  private door(id: string) {
    if (this.doors.has(id)) return;
    const file = path.join(this.d.store.socketDir(id), '.s.PGSQL.5432');
    fs.rmSync(file, { force: true });
    const server = net.createServer({ allowHalfOpen: true }, async (s) => {
      s.on('error', () => s.destroy());
      const to = await this.d.tunnel(id).catch(() => null);
      if (!to || s.destroyed) return void (to?.destroy(), s.destroy());
      join(s, to);
    });
    this.doors.set(id, server);
    server.on('error', (e) => {
      log.error('failover', `${id}: ${e.message}`);
      this.doors.delete(id);
    });
    server.listen(file, () => fs.chmodSync(file, 0o666)); // the password is what protects it
  }

  /** Databases that are no longer protected. */
  forget(groups: FailoverGroup[]) {
    const ids = new Set(groups.flatMap((g) => g.dbs));
    for (const [id, server] of this.doors)
      if (!ids.has(id)) {
        server.close();
        this.doors.delete(id);
        this.watched.delete(id);
      }
  }

  close() {
    for (const s of this.doors.values()) s.close();
  }
}
