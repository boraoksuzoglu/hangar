// Which of two paired servers may run a protected group (an app with the
// services and the project it uses). Never both, whatever fails; when it is
// unclear, neither.
//
// Two kinds of records in the bucket, changed only with conditional writes
// (failover/bucket.ts):
//   _failover/lease/<server>  the server is alive; `sync` says which groups
//                             have a complete live copy on the other server
//   _failover/owner/<group>   which server runs the group
//
// A server runs a group only while `owner` names it AND it has a permission
// that has not run out, from either
//   - its lease, renewed in the bucket, or
//   - the other server's promise not to take over.
// So the bucket being down stops nothing, and the other server being down
// stops nothing. Without both it stops everything before the other server
// may start it:
//
//   0 s     the last successful renewal was SENT
//   60 s    protected containers are stopped, 85 s: killed
//   120 s   the other server takes over, counted from when it SAW the last
//           renewal (later than it was sent) on its own clock
//
// Two versions of this file work together: after an update the other server
// follows minutes later, or not at all if its update fails. So what a record
// or a question means never changes; new fields are optional, and one that a
// server has to understand before it may take over raises NEEDS.
//
// Clocks are never compared between servers; `now` is the time since boot,
// suspend included, so a machine that was frozen knows it on waking up.
//
// This file only decides. Containers, the link between the servers and the
// bucket come in through Deps, which is how the test runs it through
// thousands of failures in simulated time.

import { randomUUID } from 'node:crypto';
import type { Records, Stored } from './bucket.ts';

export const STOP_MS = 60_000;
export const KILL_MS = 85_000;
export const TAKE_MS = 120_000;
/** Longest pause a server may announce (an update, a planned reboot). */
export const MAX_HOLD_MS = 15 * 60_000;
/** What this version understands, and what the other server has to understand to take over from it. */
export const PROTOCOL = 1;
export const NEEDS = 1;
// Only a server that is itself well connected takes over.
const HEALTHY_MS = 40_000;

export type Lease = {
  server: string;
  epoch: number;
  nonce: string; // every write is a new version, even with the same content
  // active: renewed by its server. fencing: the other server is taking the
  // groups in `taking`. fenced: it is done; the server may start again with
  // a new epoch and what `owner` still gives it. retired: the pair ended, its
  // server goes on without permissions.
  state: 'active' | 'fencing' | 'fenced' | 'retired';
  // Group -> the owner epoch its live copy is complete for. An epoch, not a
  // flag: a leftover from an earlier time never counts.
  sync: Record<string, number>;
  holdMs?: number;
  /** The least PROTOCOL of a server that takes over from this one (none: 1). */
  needs?: number;
  // Group -> version of its owner record when the takeover began. Only that
  // version may be taken.
  taking?: Record<string, string>;
};

export type Owner = {
  group: string;
  server: string;
  epoch: number;
  nonce: string;
  // Visitors and jobs may be let in. Until then nothing confirmed can exist
  // only here, and the server it came from is still complete.
  open: boolean;
  from?: string;
};

export type Group = { id: string; data: boolean; home: string };

/**
 * What survives a restart of the guard. The times are only valid for the same
 * boot: when the newest permission was asked for, and the newest lease.
 */
export type Saved = {
  ok?: number;
  leaseOk?: number;
  epoch?: number;
  refused?: number;
  takeover?: { epoch: number; etag: string; taking: Record<string, string> };
};

export type GuardEvent =
  | { type: 'took-over'; groups: string[] }
  // The other server is gone, but nothing here is complete, or this version of Hangar is too old for it.
  | { type: 'not-taken'; groups: string[]; tooOld?: boolean }
  | { type: 'fenced' }
  | { type: 'reclaimed' };

export type Deps = {
  me: string;
  peer: string;
  groups: () => Group[];
  now: () => number;
  records: Records;
  /** Ask the other server not to take over from lease `epoch`. */
  askPeer: (epoch: number) => Promise<boolean>;
  /** The copy of this group on THIS server could be started (image, room, address...). */
  ready: (group: string) => boolean;
  running: () => string[];
  /** Called every second for a group that may run here: starts what of it is not running. */
  start: (group: string) => void;
  stop: (groups: string[], how: 'stop' | 'kill') => void;
  load: () => Saved;
  save: (s: Saved) => void; // on disk when it returns
  event?: (e: GuardEvent) => void;
  /** The other server has given its record a new epoch; it owned the group all along. */
  renewed?: (group: string, was: number, now: number) => void;
};

/** Owner of a group that is no longer protected: nobody takes it over, nobody stops it. */
export const NOBODY = '-';

const leaseKey = (server: string) => `_failover/lease/${server}`;
const ownerKey = (group: string) => `_failover/owner/${group}`;

/** One job at a time; a failed one does not stop the next. */
function queue() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = last.then(fn, fn);
    last = next.catch(() => {});
    return next;
  };
}

export class Guard {
  private readonly d: Deps;
  private saved: Saved;
  private readonly startedAt: number;
  // When the last permission that arrived was asked for.
  private leaseAt = -Infinity;
  private promiseAt = -Infinity;
  private lease: Stored<Lease> | null = null;
  // The epoch of its last confirmed lease. Kept while the bucket is down: the
  // other server's promise is for it.
  private epoch: number | null = null;
  // Groups this server owns, confirmed by a write of its own since it started.
  private owned = new Map<string, Stored<Owner>>();
  private owners = new Map<string, Stored<Owner>>();
  private notHere = new Set<string>(); // `owner` was read and names the other server
  // The lease was lost: the other server may have taken what still runs here.
  // Until `owner` is read, only what is confirmed may go on.
  private unsure = false;
  private retired = false;
  private peerSeen: { etag: string; since: number } | null = null;
  private promisedAt = -Infinity;
  private fencingSince: number | null = null;
  private reported = '';
  private readonly onLease = queue();
  private readonly onOwners = queue();

  constructor(d: Deps) {
    this.d = d;
    this.saved = d.load();
    this.startedAt = d.now();
    // A restarted guard finds containers running: they keep the time that
    // was left. After a reboot `load` gives none, and nothing runs.
    const { ok, leaseOk, epoch } = this.saved;
    if (ok !== undefined && ok <= this.startedAt) {
      this.promiseAt = ok;
      if (leaseOk !== undefined && leaseOk <= ok) this.leaseAt = leaseOk;
      // With the bucket down, the other server's promise keeps things going.
      this.epoch = epoch ?? null;
    }
    this.unsure = this.age() >= STOP_MS;
  }

  private keep(change: Partial<Saved>) {
    const next = { ...this.saved, ...change };
    this.d.save(next); // throws on a full disk: then nothing is built on it
    this.saved = next;
  }

  /** Time since the newest permission was asked for. */
  private age() {
    return this.d.now() - Math.max(this.leaseAt, this.promiseAt);
  }

  mayRun(group: string) {
    return this.age() < STOP_MS && this.owned.has(group);
  }

  /** Every second: starts what may run here, stops what may not. */
  enforce() {
    const running = this.d.running();
    const age = this.age();
    const foreign = running.filter((g) => this.notHere.has(g));
    if (foreign.length) this.d.stop(foreign, 'kill');
    const mine = running.filter((g) => !this.notHere.has(g) && this.owner(g)?.server !== NOBODY);
    if (age >= STOP_MS) {
      if (mine.length) this.d.stop(mine, age >= KILL_MS ? 'kill' : 'stop');
      return;
    }
    if (this.unsure) {
      const unclear = mine.filter((g) => !this.owned.has(g));
      if (unclear.length) this.d.stop(unclear, 'kill');
    }
    for (const g of this.d.groups()) if (this.owned.has(g.id)) this.d.start(g.id);
  }

  // ---------------- this server's lease ----------------

  private lost() {
    this.leaseAt = -Infinity;
    this.promiseAt = -Infinity;
    this.epoch = null;
    this.owned.clear();
    this.unsure = true;
    this.keep({ ok: undefined, leaseOk: undefined, epoch: undefined });
  }

  /** Every 20 s. Throws when the bucket did not answer clearly. */
  renew() {
    return this.onLease(() => (this.retired ? Promise.resolve(false) : this.writeLease((l) => l)));
  }

  /**
   * The pair ends: from here on the other server never takes over from this
   * one, whatever it still believes. Only `true` says so.
   */
  retire() {
    return this.onLease(async () => {
      if (!(await this.writeLease((l) => l))) return false;
      const own = this.lease!;
      this.lease = null; // until the answer is clear
      const done = await this.d.records.put<Lease>(
        leaseKey(this.d.me),
        { ...own.body, epoch: own.body.epoch + 1, state: 'retired', sync: {}, nonce: randomUUID() },
        { etag: own.etag },
      );
      this.retired = done !== null;
      return this.retired;
    });
  }

  /**
   * A pause is coming (an update, a planned reboot): the other server waits
   * that much longer. 0 when it is over.
   */
  hold(ms: number) {
    const holdMs = Math.min(Math.max(ms, 0), MAX_HOLD_MS);
    return this.onLease(() => this.writeLease((l) => ({ ...l, holdMs })));
  }

  /**
   * The live copy of a group this server runs is complete, or no longer.
   * Returns whether that is on record. `false` first has to be on record
   * before the database goes on alone; `true` is written only after the
   * database confirms nothing without the copy any more, and that must stay
   * so until `false` is on record.
   */
  setSync(group: string, complete: boolean) {
    return this.onLease(() => {
      const own = this.owned.get(group);
      if (!own) return Promise.resolve(false);
      return this.writeLease((l) => {
        const { [group]: _, ...rest } = l.sync;
        return { ...l, sync: complete ? { ...rest, [group]: own.body.epoch } : rest };
      });
    });
  }

  /** What the lease says about it; null: not clear right now. */
  synced(group: string): boolean | null {
    const own = this.owned.get(group);
    return own && this.lease ? this.lease.body.sync[group] === own.body.epoch : null;
  }

  private async writeLease(change: (l: Lease) => Lease): Promise<boolean> {
    const { me, records } = this.d;
    // Twice: after a refusal the record is read, and may be this server's
    // own earlier write whose answer was lost.
    for (let i = 0; i < 2; i++) {
      const known = this.lease ?? (await records.get<Lease>(leaseKey(me)));
      const state = known?.body.state;
      if (known && state !== 'active') {
        if (this.leaseAt !== -Infinity || this.promiseAt !== -Infinity) this.d.event?.({ type: 'fenced' });
        this.lost();
        if (state === 'fencing') {
          this.fencingSince ??= this.d.now();
          // Normally done in a moment. If the other server died over it, this
          // one goes on with what it still owns: readOwners gives those
          // groups a new version first, so a late write takes none of them.
          if (this.d.now() - this.fencingSince < TAKE_MS) return false;
          this.d.event?.({ type: 'reclaimed' });
        }
      }
      this.fencingSince = null;
      const next: Lease = !known
        ? { server: me, epoch: 1, nonce: '', state: 'active', sync: {} }
        : state === 'active'
          ? known.body
          : { server: me, epoch: known.body.epoch + 1, nonce: '', state: 'active', sync: {} };
      const sent = this.d.now();
      // Forgotten until the answer is clear: next time it is read again.
      this.lease = null;
      const done = await records.put<Lease>(
        leaseKey(me),
        { ...change(next), needs: NEEDS > 1 ? NEEDS : undefined, nonce: randomUUID() },
        known ? { etag: known.etag } : { absent: true },
      );
      if (done) {
        this.lease = done;
        this.epoch = done.body.epoch;
        this.leaseAt = Math.max(this.leaseAt, sent);
        this.keep({ ok: Math.max(this.leaseAt, this.promiseAt), leaseOk: this.leaseAt, epoch: this.epoch });
        return true;
      }
    }
    return false;
  }

  // ---------------- the other server's promise ----------------

  /** Every 20 s, over the link. */
  async ask() {
    const epoch = this.epoch;
    if (epoch === null) return false;
    const asked = this.d.now();
    if (!(await this.d.askPeer(epoch))) return false;
    // The lease may have been lost, or be of another epoch, by now.
    if (this.epoch !== epoch) return false;
    this.promiseAt = Math.max(this.promiseAt, asked);
    this.keep({ ok: Math.max(this.leaseAt, this.promiseAt) });
    return true;
  }

  /** The other server asks: does this one promise not to take over for now? */
  promise(epoch: number): boolean {
    if (this.saved.takeover || epoch <= (this.saved.refused ?? 0)) return false;
    this.promisedAt = this.d.now();
    return true;
  }

  // ---------------- who owns the groups ----------------

  private async stamp(o: Stored<Owner>, change: Partial<Owner>) {
    return this.d.records.put<Owner>(
      ownerKey(o.body.group),
      { ...o.body, ...change, epoch: o.body.epoch + 1, nonce: randomUUID() },
      { etag: o.etag },
    );
  }

  /** Every 20 s: reads who owns the groups. */
  readOwners() {
    return this.onOwners(async () => {
      const { me, records } = this.d;
      const groups = this.d.groups();
      for (const id of this.owned.keys()) if (!groups.some((g) => g.id === id)) this.owned.delete(id);
      // Only a full reading that began after the lease was lost counts.
      const epoch = this.epoch;
      for (const g of groups) {
        let o = await records.get<Owner>(ownerKey(g.id));
        if (!o && g.home === me)
          o = await records.put<Owner>(
            ownerKey(g.id),
            { group: g.id, server: me, epoch: 1, nonce: randomUUID(), open: true },
            { absent: true },
          );
        if (!o) continue;
        const was = this.owner(g.id);
        this.owners.set(g.id, o);
        // This server cannot have owned it in between: only its own writes
        // do that, and they change `owners`.
        if (was?.server === this.d.peer && o.body.server === this.d.peer && was.epoch !== o.body.epoch)
          this.d.renewed?.(g.id, was.epoch, o.body.epoch);
        if (o.body.server === NOBODY) {
          this.owned.delete(g.id);
          this.notHere.delete(g.id);
          continue;
        }
        if (o.body.server !== me) {
          this.owned.delete(g.id);
          this.notHere.add(g.id);
          continue;
        }
        this.notHere.delete(g.id);
        if (this.owned.get(g.id)?.etag === o.etag) continue;
        // Named here, but not by a write of this guard: an older write (a
        // hand-over whose answer was lost, a takeover) could still arrive. A
        // new version makes it fail. Only with a lease: a server that is
        // being taken over must not get in the way.
        this.owned.delete(g.id);
        if (this.epoch === null) continue;
        const mine = await this.stamp(o, {});
        if (mine) this.took(mine);
      }
      if (epoch !== null && this.epoch === epoch) this.unsure = false;
    });
  }

  private took(o: Stored<Owner>) {
    this.owners.set(o.body.group, o);
    this.owned.set(o.body.group, o);
    this.notHere.delete(o.body.group);
  }

  owner(group: string): Owner | undefined {
    return this.owners.get(group)?.body;
  }

  /**
   * Before visitors and jobs are let in on this server. Only `true` allows it.
   */
  open(group: string) {
    return this.onOwners(async () => {
      const own = this.owned.get(group);
      if (!own || !this.mayRun(group)) return false;
      if (own.body.open) return true;
      this.owned.delete(group); // until the answer is clear; readOwners finds out
      const done = await this.d.records.put<Owner>(
        ownerKey(group),
        { ...own.body, open: true, nonce: randomUUID() },
        { etag: own.etag },
      );
      if (!done) return false;
      this.took(done);
      return true;
    });
  }

  /**
   * Planned switch: the group is stopped here and the other server has
   * everything. `false`: still here. Throws when it is unclear; then this
   * server does not start it before readOwners knows.
   */
  handOver(group: string) {
    return this.onOwners(async () => {
      const own = this.owned.get(group);
      if (!own) return false;
      this.owned.delete(group);
      const done = await this.stamp(own, { server: this.d.peer, from: this.d.me, open: false });
      if (!done) return false;
      this.owners.set(group, done);
      this.notHere.add(group);
      return true;
    });
  }

  /** The group stays where it is and is no longer protected. */
  release(group: string) {
    return this.onOwners(async () => {
      const own = this.owned.get(group);
      if (!own) return this.owner(group)?.server === NOBODY;
      this.owned.delete(group);
      const done = await this.stamp(own, { server: NOBODY, open: true });
      if (done) this.owners.set(group, done);
      return done !== null;
    });
  }

  /** How long ago each permission was asked for (null: none), for the panel. */
  health() {
    const since = (t: number) => (t === -Infinity ? null : this.d.now() - t);
    return { lease: since(this.leaseAt), promise: since(this.promiseAt), peerSilent: this.silence() };
  }

  private silence() {
    if (!this.peerSeen) return null;
    return this.d.now() - Math.max(this.peerSeen.since, this.promisedAt);
  }

  // ---------------- taking over ----------------

  private complete(g: Group, o: Owner, lease: Lease) {
    return !g.data || lease.sync[g.id] === o.epoch || (!o.open && o.from === this.d.me);
  }

  /** Every 10 s: is the other server alive? Takes over when it is not. */
  async watch() {
    if (this.saved.takeover) return this.takeOver();
    const { peer, records } = this.d;
    let r: Stored<Lease> | null;
    try {
      r = await records.get<Lease>(leaseKey(peer));
    } catch (e) {
      // Silence only counts while it can be heard: after an outage of the
      // bucket the other server gets its time to renew first.
      this.peerSeen = null;
      throw e;
    }
    if (!r) {
      this.peerSeen = null;
      return;
    }
    if (this.peerSeen?.etag !== r.etag) this.peerSeen = { etag: r.etag, since: this.d.now() };
    // Fenced and still not back: groups that could not be started here then
    // may be ready by now.
    if (r.body.state !== 'active' && r.body.state !== 'fenced') return;
    const silent = () => this.d.now() - Math.max(this.peerSeen?.since ?? Infinity, this.promisedAt, this.startedAt);
    const needed = TAKE_MS + Math.min(r.body.holdMs ?? 0, MAX_HOLD_MS);
    if (silent() < needed) {
      this.reported = '';
      return;
    }
    await this.readOwners();
    const theirs = this.d.groups().filter((g) => this.owner(g.id)?.server === peer);
    const tooOld = (r.body.needs ?? 1) > PROTOCOL;
    const taking = tooOld
      ? []
      : theirs.filter((g) => this.d.ready(g.id) && this.complete(g, this.owner(g.id)!, r.body));
    if (!taking.length) {
      // Its lease is left alone: when it comes back it simply goes on.
      if (theirs.length && this.reported !== r.etag)
        this.d.event?.({ type: 'not-taken', groups: theirs.map((g) => g.id), ...(tooOld ? { tooOld } : {}) });
      this.reported = r.etag;
      return;
    }
    // Checked again after the reads, and from here on no promise is given.
    if (silent() < needed || this.d.now() - this.leaseAt > HEALTHY_MS) return;
    this.keep({
      takeover: {
        epoch: r.body.epoch,
        etag: r.etag,
        taking: Object.fromEntries(taking.map((g) => [g.id, this.owners.get(g.id)!.etag])),
      },
    });
    return this.takeOver();
  }

  /** Repeatable: goes on where it was after a restart or an unclear answer. */
  private takeOver() {
    return this.onOwners(async () => {
      const t = this.saved.takeover;
      if (!t) return;
      const { me, peer, records } = this.d;
      let l = await records.get<Lease>(leaseKey(peer));
      if (l?.etag === t.etag) {
        // From here the old server can never renew that lease again.
        l = await records.put<Lease>(
          leaseKey(peer),
          { ...l.body, epoch: t.epoch + 1, state: 'fencing', taking: t.taking, nonce: randomUUID() },
          { etag: t.etag },
        );
        if (!l) l = await records.get<Lease>(leaseKey(peer));
      }
      if (l?.body.state !== 'fencing' || l.body.epoch !== t.epoch + 1) {
        // It renewed in time, or took its groups back: a write with the old
        // version can no longer succeed.
        this.keep({ takeover: undefined });
        this.peerSeen = null;
        return;
      }
      this.keep({ refused: l.body.epoch });
      const got: string[] = [];
      for (const [group, etag] of Object.entries(t.taking)) {
        const o = await records.get<Owner>(ownerKey(group));
        if (o && o.etag !== etag) {
          if (o.body.server === me) got.push(group); // before a restart of this guard
          continue;
        }
        if (!o) continue;
        const done = await this.stamp(o, { server: me, from: peer, open: false });
        if (!done) continue; // taken back meanwhile
        this.took(done);
        got.push(group);
      }
      const end = await records.put<Lease>(
        leaseKey(peer),
        { ...l.body, epoch: l.body.epoch + 1, state: 'fenced', taking: undefined, nonce: randomUUID() },
        { etag: l.etag },
      );
      if (end) this.keep({ refused: end.body.epoch });
      this.keep({ takeover: undefined });
      this.peerSeen = null;
      if (got.length) this.d.event?.({ type: 'took-over', groups: got });
    });
  }
}
