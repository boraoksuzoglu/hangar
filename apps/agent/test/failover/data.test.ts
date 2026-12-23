// The databases of a group on two servers. PostgreSQL is a stand-in here: a
// list of commits that flows to the copy while both are connected. (The real
// one is tests/ci/failover-pg.mjs.)

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { Databases } from '../../src/failover/data.ts';
import type { Engine } from '../../src/failover/engine.ts';
import type { Guard } from '../../src/failover/guard.ts';
import { withoutFailover } from '../../src/failover/pg.ts';
import { failoverStore, type FailoverConfig, type FailoverGroup } from '../../src/failover/store.ts';

const dir = fs.mkdtempSync('/tmp/hangar-fd-'); // short: a socket's path has a limit
const closing: (() => unknown)[] = [];
after(() => {
  closing.forEach((f) => f());
  fs.rmSync(dir, { recursive: true, force: true });
});

type Name = 'a' | 'b';
const ID = 'svc-db';
const group: FailoverGroup = { id: 'g1', home: 'a', data: true, apps: [], dbs: [ID], domains: [] };
const other = (n: Name): Name => (n === 'a' ? 'b' : 'a');
let worlds = 0;

type Kind = 'postgres' | 'mariadb' | 'redis';
function world(random: () => number = () => 0, slow = false, kind: Kind = 'postgres') {
  const base = path.join(dir, String(++worlds));
  const w = {
    now: 1_000_000,
    link: true,
    bucket: true,
    owner: 'a' as Name,
    open: true,
    sync: false,
    steps: [] as string[],
    confirmed: [] as number[],
    pending: [] as number[],
    commits: 0,
    pids: 1,
    stall: false,
    fail: '' as string,
    answering: null as (() => Promise<void>) | null, // while the next look is under way
    broken: '' as string, // until it is copied anew
    blind: kind === 'mariadb', // the database cannot tell where its copy is (MariaDB)
    late: kind === 'redis', // confirms before the copy has it (Redis)
  };
  const make = (me: Name) => {
    const store = failoverStore(path.join(base, me), () => 'boot');
    const pg = { id: ID, container: 'hangar-svc-db', user: 'app', database: 'app', dataDir: '/data' };
    store.saveDatabase(ID, { pg });
    store.saveMode(ID, me === 'a' ? 'primary' : 'empty');
    return {
      store,
      up: true, // the server itself
      box: me === 'a',
      log: [] as number[],
      recovery: false,
      // What is set, and what sessions go by (the checkpointer passes it on later).
      waits: false,
      waiting: false,
      pid: 0,
      clean: false,
      closed: false,
      joined: true,
    };
  };
  const s = { a: make('a'), b: make('b') };
  const fits = (me: Name) => s[me].log.every((x, i) => s[other(me)].log[i] === x);
  const flows = (from: Name) => {
    const to = s[other(from)];
    return (
      to.joined &&
      w.link &&
      s[from].up &&
      s[from].box &&
      !s[from].recovery &&
      to.up &&
      to.box &&
      to.recovery &&
      // It went another way: it only reconnects.
      fits(other(from))
    );
  };
  const step = (text: string) => void w.steps.push(text);
  const act = async (me: Name, what: string) => {
    step(`${me} ${what}`);
    if (w.fail === `${me} ${what}`) throw new Error(`${what} failed`);
  };
  // A real database answers in its own time, and then with what was true before.
  const late = async () => {
    if (!slow || random() > 0.15) return;
    const until = w.now + 1_000 * Math.ceil(random() * 4);
    // Not for ever: the clock stands still once the test is over.
    for (let i = 0, at = w.now; w.now < until && i < 500; i++) {
      await new Promise((ok) => setImmediate(ok));
      if (w.now !== at) [i, at] = [0, w.now];
    }
  };
  const engineOf = (me: Name): Engine => ({
    port: 5432,
    lossless: !w.late,
    door: '.s.PGSQL.5432',
    async state(_db, mark) {
      const x = s[me];
      if (!x.up || !x.box) throw new Error('not running');
      const to = s[other(me)];
      const on = flows(me);
      const seen = {
        recovery: x.recovery,
        waits: x.waits,
        at: String(x.log.length),
        copy: on
          ? w.blind
            ? { pid: x.pid, near: null, sync: x.waiting, has: null }
            : { pid: x.pid, near: true, sync: x.waiting, has: to.log.length >= Number(mark ?? x.log.length) }
          : null,
        lost: false,
        receiving: x.recovery && x.joined && flows(other(me)),
        broken: w.blind && x.recovery && x.joined && w.link && !fits(me),
        closed: x.closed,
        prepared: true,
      };
      const hook = w.answering;
      w.answering = null;
      await hook?.();
      await late();
      return seen;
    },
    async setWaits(_db, on) {
      await act(me, `waits ${on}`);
      s[me].waits = on;
      if (!on) s[me].waiting = false;
      return '';
    },
    async settle() {
      await act(me, 'settle');
      s[me].waiting = s[me].waits;
      return '';
    },
    open: async () => void (s[me].closed = false),
    renew: () => act(me, 'slot'),
    async promote() {
      await act(me, 'promote');
      Object.assign(s[me], { recovery: false, waits: false, waiting: false });
    },
    async copy() {
      await act(me, 'copy');
      if (!w.link) throw new Error('no link');
      Object.assign(s[me], { log: [...s[other(me)].log], recovery: true });
      if (w.broken === me) w.broken = '';
    },
    ...(w.blind || w.late
      ? {
          attach: async () => {
            await act(me, 'attach');
            Object.assign(s[me], { recovery: true, joined: true });
            // Redis takes over everything the other one has.
            if (w.late) s[me].log = [...s[other(me)].log];
          },
        }
      : {}),
    async rewind() {
      await act(me, 'rewind');
      if (w.blind || w.late) return;
      if (!w.link) throw new Error('no link');
      Object.assign(s[me], { log: [...s[other(me)].log], recovery: true });
    },
    async follow() {
      await act(me, 'follow');
      s[me].recovery = !w.blind && !w.late;
      return '';
    },
    endOf: async () => ({ clean: s[me].clean, at: String(s[me].log.length) }),
    hasAll: async (_db, end) => s[me].log.length >= Number(end),
  });
  const guardOf = (me: Name) =>
    ({
      mayRun: () => w.owner === me && s[me].up,
      owner: () => ({ server: w.owner, open: w.open }),
      synced: () => w.sync,
      async setSync(_g: string, on: boolean) {
        const { owner } = w;
        await late();
        if (!w.bucket || w.owner !== owner) return false;
        step(`sync ${on}`);
        w.sync = on;
        return true;
      },
    }) as unknown as Guard;
  const dbs = {} as Record<Name, Databases>;
  for (const me of ['a', 'b'] as const) {
    dbs[me] = new Databases({
      store: s[me].store,
      guard: () => guardOf(me),
      config: () => ({ me, peer: other(me), key: '' }) as FailoverConfig,
      now: () => w.now,
      engine: () => engineOf(me),
      bridge: async () => {},
      start: async () => {
        if (w.broken === me) throw new Error('it ended at once');
        Object.assign(s[me], { box: true, pid: ++w.pids, closed: w.blind, joined: !w.blind && !w.late });
        if (w.blind) Object.assign(s[me], { waits: true, waiting: true });
        // Redis has forgotten that it was a copy.
        if (w.late) s[me].recovery = false;
      },
      running: () => s[me].box,
      exists: () => true,
      tunnel: async () => null,
      ask: async <T>(name: string, body: object) => {
        if (!w.link || !s[other(me)].up) throw new Error('no answer');
        return (await dbs[other(me)].answer(name, group, body as Record<string, unknown>)) as T;
      },
      event: (type) => step(`event ${type}`),
    });
    closing.push(() => dbs[me].close());
  }
  /** What is confirmed: what the copy has, or everything when nobody waits for it. */
  const settleCommits = () => {
    const x = s[w.owner];
    if (!x.up || !x.box || x.recovery) return;
    const to = s[other(w.owner)];
    w.pending = w.pending.filter((c) => {
      const ok = !x.waiting || (flows(w.owner) && to.log.includes(c));
      if (ok) w.confirmed.push(c);
      return !ok;
    });
  };
  const flow = () => {
    for (const from of ['a', 'b'] as const) {
      if (!flows(from)) {
        s[from].pid = 0;
        continue;
      }
      s[from].pid ||= ++w.pids;
      if (w.stall || random() > 0.6) continue; // it lags behind
      const to = s[other(from)];
      const n = to.log.length + Math.ceil((s[from].log.length - to.log.length) * (1 - random()));
      to.log = s[from].log.slice(0, n);
    }
    settleCommits();
  };
  return {
    ...{ s, dbs, flows, flow },
    w,
    commit() {
      const x = s[w.owner];
      if (!x.up || !x.box || x.recovery || x.closed) return;
      x.log.push(++w.commits);
      w.pending.push(w.commits);
      settleCommits();
    },
    async tick(n = 1) {
      for (let i = 0; i < n; i++) {
        w.now += 1_000;
        for (const me of ['a', 'b'] as const) {
          if (!s[me].up) continue;
          if (w.broken === me) s[me].box = false;
          // As the guard does: what was the database never runs beside the other one.
          if (w.owner !== me && s[me].box && s[me].store.database(ID)!.mode !== 'standby') s[me].box = false;
          dbs[me].tick(group, w.owner === me, w.owner !== me);
        }
        flow();
        for (let j = 0; j < 12; j++) await new Promise((ok) => setImmediate(ok));
        const x = s[w.owner];
        if (w.sync && x.up && x.box && !x.recovery && !x.closed && !w.late)
          assert.ok(x.waits, 'on record as complete, and nobody waits');
      }
    },
    mode: (me: Name) => s[me].store.database(ID)!.mode,
    /** Since the last call. */
    steps: () => w.steps.splice(0),
  };
}

test('a first copy is made, commits wait for it, and only then it counts', async () => {
  const x = world();
  assert.deepEqual(x.dbs.b.missing(group), ['svc-db: its data is being copied']);
  x.commit();
  assert.deepEqual(x.w.confirmed, [1], 'without a copy nobody waits');
  await x.tick(40);
  assert.equal(x.mode('b'), 'standby');
  const steps = x.steps();
  assert.deepEqual(
    steps.filter((t) => t !== 'sync false'),
    ['a slot', 'b copy', 'a waits true', 'a settle', 'sync true', 'event protected'],
  );
  assert.ok(x.dbs.a.synced(group) && x.dbs.a.up(group));
  assert.deepEqual(x.dbs.b.missing(group), []);
  assert.ok(x.dbs.b.following(group));
  assert.deepEqual(x.dbs.b.live(group), [], 'a copy may run beside the database');
  assert.deepEqual(x.dbs.a.live(group), ['hangar-svc-db']);
});

test('the copy is gone: on record first, and only then the database goes on alone', async () => {
  const x = world();
  await x.tick(40);
  x.steps();
  x.w.link = false;
  x.commit();
  await x.tick(5);
  assert.deepEqual(x.w.confirmed, [], 'not confirmed: only this server has it');
  assert.ok(x.w.sync);
  x.w.bucket = false; // cannot be put on record
  await x.tick(30);
  assert.deepEqual(x.w.confirmed, []);
  x.w.bucket = true;
  await x.tick(3);
  assert.deepEqual(x.steps(), ['sync false', 'event alone', 'a waits false']);
  x.commit();
  assert.deepEqual(x.w.confirmed, [1, 2]);
  x.w.link = true;
  await x.tick(20);
  assert.deepEqual(x.steps(), ['a waits true', 'a settle', 'sync true', 'event protected']);
});

test('a copy that is connected but behind does not count', async () => {
  const x = world();
  await x.tick(40);
  x.w.link = false;
  await x.tick(15);
  x.commit(); // confirmed: the database is alone
  assert.deepEqual([x.w.sync, x.w.confirmed], [false, [1]]);
  await x.tick();
  Object.assign(x.w, { link: true, stall: true });
  await x.tick(20);
  assert.ok(!x.s.a.waits && !x.w.sync, 'nobody waits for one that is behind');
  x.w.stall = false;
  await x.tick(5);
  assert.ok(x.w.sync);
});

test('the server is lost: the copy takes over, and the old database becomes a copy', async () => {
  const x = world();
  await x.tick(40);
  x.commit();
  x.steps();
  x.s.a.up = x.s.a.box = false;
  x.w.pending = [];
  Object.assign(x.w, { owner: 'b', open: false, sync: false });
  await x.tick(2);
  assert.equal(x.mode('b'), 'primary');
  assert.ok(x.dbs.b.up(group));
  assert.deepEqual(x.dbs.b.live(group), ['hangar-svc-db']);
  // The old one comes back.
  x.s.a.up = true;
  await x.tick(40);
  assert.equal(x.mode('a'), 'primary', 'kept as it is until visitors are let in over there');
  assert.equal(x.s.a.box, false);
  assert.deepEqual(x.dbs.a.missing(group), ['svc-db: it is becoming a copy again']);
  x.w.open = true;
  x.commit();
  await x.tick(40);
  assert.equal(x.mode('a'), 'standby');
  const steps = x.steps();
  assert.ok(steps.includes('a rewind') && !steps.includes('a copy'), steps.join(', '));
  assert.ok(x.dbs.b.synced(group));
  assert.deepEqual([x.s.a.log, x.w.confirmed], [[2], [2]], 'the first was never confirmed to anyone');
});

test('a database that cannot be wound back is copied anew', async () => {
  const x = world();
  await x.tick(40);
  x.w.fail = 'a rewind';
  Object.assign(x.w, { owner: 'b', sync: false });
  x.steps();
  await x.tick(40);
  assert.deepEqual(
    x.steps().filter((t) => t.startsWith('a')),
    ['a rewind', 'a copy'],
  );
  assert.equal(x.mode('a'), 'standby');
});

test('it goes away while it is being looked at: the record never says more than is true', async () => {
  const x = world();
  await x.tick(40);
  x.w.link = false;
  await x.tick(10);
  x.w.link = true;
  x.flow();
  x.w.bucket = false;
  await x.tick(2);
  // This look still finds it complete, and answers when it is long gone.
  let answer = () => {};
  x.w.bucket = true;
  x.s.a.pid = 77;
  await x.tick();
  x.w.link = false;
  await x.tick(9);
  x.w.link = true;
  x.flow();
  await x.tick();
  x.w.answering = () => {
    x.w.link = false;
    return new Promise((ok) => (answer = ok));
  };
  await x.tick();
  answer();
  await x.tick(30);
  assert.deepEqual([x.w.sync, x.s.a.waits], [false, false]);
});

test('a copy that does not start any more is made anew', async () => {
  const x = world();
  await x.tick(40);
  x.w.broken = 'b';
  x.steps();
  await x.tick(14 * 60);
  assert.equal(x.mode('b'), 'standby', 'it may still be working through its log');
  assert.ok(!x.dbs.b.following(group));
  await x.tick(3 * 60);
  assert.ok(x.steps().includes('b copy'));
  await x.tick(40);
  assert.ok(x.dbs.a.synced(group));
});

test('nobody waits any more, for whatever reason: that goes on record before anything else', async () => {
  const x = world();
  await x.tick(40);
  assert.ok(x.w.sync);
  x.steps();
  x.w.bucket = false;
  Object.assign(x.s.a, { waits: false, waiting: false });
  // Confirmed after the look that found the copy complete, and before they wait again.
  x.w.answering = async () => {
    x.w.stall = true;
    x.commit();
  };
  await x.tick(3);
  assert.deepEqual([x.w.confirmed, x.s.a.waits], [[1], true]);
  x.w.bucket = true;
  await x.tick(3);
  assert.equal(x.w.sync, false);
  x.w.stall = false;
  await x.tick(40);
  assert.deepEqual([x.w.sync, x.s.a.waits], [true, true]);
});

test('a copy that is connected but never gets there does not hold up the database', async () => {
  const x = world();
  await x.tick(40);
  x.w.link = false;
  await x.tick(15);
  x.commit();
  x.w.link = true;
  while (!x.s.a.waits) await x.tick();
  // Just before they begin to wait for it.
  x.w.stall = true;
  x.commit();
  await x.tick(2);
  x.commit();
  await x.tick(40);
  assert.deepEqual([x.w.sync, x.w.confirmed], [false, [1, 2]]);
  await x.tick(40);
  assert.deepEqual([x.w.sync, x.w.confirmed], [false, [1, 2, 3]]);
});

for (const kind of ['postgres', 'mariadb'] as const)
  test(`a slow line (${kind}): a complete copy that falls far behind does not hold up the database`, async () => {
    const x = world(undefined, false, kind);
    await x.tick(40);
    assert.ok(x.dbs.a.caughtUp(group) && (await x.dbs.a.arrives(group, -1)));
    x.steps();
    x.w.stall = true;
    x.commit();
    await x.tick(8);
    assert.deepEqual([x.w.sync, x.w.confirmed], [true, []]);
    assert.ok(!x.dbs.a.caughtUp(group), 'no switch now');
    assert.equal(await x.dbs.a.arrives(group, -1), false);
    x.steps();
    await x.tick(8);
    assert.deepEqual([x.w.sync, x.w.confirmed], [false, [1]]);
    assert.deepEqual(x.steps(), ['sync false', 'event alone', 'a waits false']);
    x.commit();
    await x.tick(60);
    assert.deepEqual([x.steps(), x.w.confirmed], [[], [1, 2]], 'and nobody waits until it is near again');
    x.w.stall = false;
    await x.tick(10);
    assert.ok(x.w.sync && x.dbs.a.caughtUp(group));
  });

test('a planned switch: handed over only when everything is there, and nothing is wound back', async () => {
  const x = world();
  await x.tick(40);
  x.commit();
  x.flow();
  x.s.a.box = false;
  assert.equal(await x.dbs.a.allThere(group), false, 'killed, not shut down');
  x.s.a.clean = true;
  assert.equal(await x.dbs.a.allThere(group), true);
  x.dbs.a.handed(group);
  Object.assign(x.w, { owner: 'b', open: false, sync: false });
  assert.deepEqual(x.dbs.a.missing(group), [], 'it could go back at once');
  x.steps();
  await x.tick(40);
  const steps = x.steps();
  assert.ok(steps.includes('a follow') && !steps.includes('a rewind'), steps.join(', '));
  assert.ok(x.dbs.b.synced(group));
});

test('one that cannot say where its copy is asks the copy', async () => {
  const x = world(undefined, false, 'mariadb');
  await x.tick(40);
  assert.ok(x.w.sync);
  x.commit();
  await x.tick(2);
  assert.deepEqual(x.w.confirmed, [1]);
  // Started again by something else: closed, until the guard has seen it.
  Object.assign(x.s.a, { closed: true, waits: true, waiting: true });
  x.commit();
  assert.equal(x.s.a.log.length, 1);
  await x.tick(4);
  assert.ok(!x.s.a.closed && x.w.sync);
});

test('Redis: nobody waits, and complete means connected', async () => {
  const x = world(undefined, false, 'redis');
  x.commit();
  await x.tick(40);
  assert.ok(x.w.sync && x.dbs.b.following(group));
  assert.deepEqual(x.s.b.log, [1]);
  x.steps();
  x.w.link = false;
  x.commit();
  await x.tick(5);
  assert.deepEqual([x.w.sync, x.w.confirmed], [true, [1, 2]], 'a moment is allowed');
  await x.tick(15);
  assert.deepEqual(x.steps(), ['sync false', 'event alone']);
  x.w.link = true;
  // The copy was started again: it has to be told that it is one.
  x.s.b.box = false;
  await x.tick(30);
  assert.ok(x.w.sync);
  assert.deepEqual(x.s.b.log, [1, 2]);
});

for (const kind of ['postgres', 'mariadb'] as const)
  test(`whatever goes wrong (${kind}): what was confirmed is on the server that takes over`, async () => {
    let taken = 0;
    const from = Number(process.env.SEED ?? 1);
    for (let seed = from; seed < from + Number(process.env.SEEDS ?? 40); seed++) {
      let n = seed * 2654435761;
      const random = () => (n = (n * 1664525 + 1013904223) >>> 0) / 2 ** 32;
      const x = world(random, true, kind);
      let last: Name = 'a';
      for (let i = 0; i < 250; i++) {
        const r = random();
        const [own, copy] = [x.s[x.w.owner], x.s[other(x.w.owner)]];
        if (r < 0.4) x.commit();
        else if (r < 0.43) x.w.link = !x.w.link;
        else if (r < 0.45) x.w.bucket = !x.w.bucket;
        else if (r < 0.46) copy.up = !copy.up;
        else if (r < 0.47) copy.box = false;
        else if (r < 0.48) own.box = false;
        else if (r < 0.5 && x.w.sync && copy.up) {
          // Lost, and the record says the copy is complete.
          const to = other(x.w.owner);
          assert.ok(['standby', 'handed'].includes(x.mode(to)), `seed ${seed}: ${to} is ${x.mode(to)}`);
          const gone = x.w.confirmed.filter((c) => !copy.log.includes(c));
          assert.deepEqual(gone, [], `seed ${seed}, step ${i}: lost`);
          own.up = own.box = false;
          x.w.pending = [];
          Object.assign(x.w, { owner: to, open: false, sync: false });
          await x.tick(2);
          x.w.open = true;
          last = to;
          taken++;
        } else if (r < 0.53) x.s.a.up = x.s.b.up = true;
        else if (r < 0.55) x.w.link = x.w.bucket = true;
        if (random() < 0.5) await x.tick();
        x.flow();
      }
      Object.assign(x.w, { link: true, bucket: true });
      x.s.a.up = x.s.b.up = true;
      await x.tick(400);
      assert.ok(x.dbs[last].synced(group), `seed ${seed}: protected again at the end`);
      assert.deepEqual(x.s.a.log, x.s.b.log, `seed ${seed}`);
    }
    assert.ok(taken > 20, `only ${taken} takeovers`);
  });

test('a new database made of the files of a protected one does not wait for a copy', () => {
  const conf = [
    '# Do not edit this file manually!',
    "archive_mode = 'on'",
    "hba_file = '/var/lib/postgresql/data/hangar_hba.conf'",
    "wal_log_hints = 'on'",
    "synchronous_standby_names = 'hangar_standby'",
    "primary_conninfo = 'host=/x user=hangar_failover password=y'",
    "statement_timeout = '5s'",
    '',
  ].join('\n');
  assert.equal(
    withoutFailover(conf),
    "# Do not edit this file manually!\narchive_mode = 'on'\nstatement_timeout = '5s'\n",
  );
});
