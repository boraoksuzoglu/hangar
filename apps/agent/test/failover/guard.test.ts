// Two guards, a bucket and a link in simulated time. Every run makes its own
// failures (servers killed, frozen or cut off, the bucket gone, answers lost,
// guards restarted, planned switches in between) and checks every second:
//   - no group is live on both servers;
//   - a copy that starts has every write that was ever confirmed;
//   - once everything works again, every group runs, on one server.
// FAILOVER_SEEDS=5000 runs more of them, FAILOVER_SEED=7 one with its story.
// FAILOVER_OLD=/path/to/guard.ts: server b runs that one (of another release).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Condition, Records, Stored } from '../../src/failover/bucket.ts';
import {
  Guard,
  KILL_MS,
  PROTOCOL,
  TAKE_MS,
  type Group,
  type GuardEvent,
  type Lease,
  type Owner,
  type Saved,
} from '../../src/failover/guard.ts';

const Old = process.env.FAILOVER_OLD
  ? ((await import(process.env.FAILOVER_OLD)) as { Guard: typeof Guard }).Guard
  : Guard;

const GROUPS: Group[] = [
  { id: 'shop', data: true, home: 'a' },
  { id: 'site', data: false, home: 'a' },
  { id: 'blog', data: true, home: 'b' },
];

function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class World {
  time = 0;
  private events: { at: number; n: number; fn: () => void }[] = [];
  private n = 0;
  rand: () => number;
  story: string[] = [];
  problems: string[] = [];
  objects = new Map<string, Stored<unknown>>();
  bucketUp: Record<string, boolean> = { a: true, b: true };
  linkUp = true;
  loseAnswers = 0;
  failTakeovers = 0;
  confirmed: Record<string, number> = {}; // group -> the last write a client was told about
  servers: Record<string, Server> = {};

  constructor(seed: number) {
    this.rand = random(seed);
    for (const g of GROUPS) this.confirmed[g.id] = 0;
    // Each server's clock starts somewhere else.
    this.servers = { a: new Server(this, 'a', 'b', 1000), b: new Server(this, 'b', 'a', 9_000_000) };
  }
  at(ms: number, fn: () => void) {
    this.events.push({ at: this.time + ms, n: this.n++, fn });
  }
  wait(ms: number) {
    return new Promise<void>((r) => this.at(ms, r));
  }
  tell(s: string) {
    this.story.push(`${(this.time / 1000).toFixed(1).padStart(7)} ${s}`);
  }
  problem(s: string) {
    this.tell(`PROBLEM ${s}`);
    this.problems.push(s);
  }
  async run(ms: number) {
    const end = this.time + ms;
    for (;;) {
      await new Promise((r) => setImmediate(r));
      let next = -1;
      this.events.forEach((e, i) => {
        const b = this.events[next];
        if (!b || e.at < b.at || (e.at === b.at && e.n < b.n)) next = i;
      });
      if (next < 0 || this.events[next].at > end) break;
      const [e] = this.events.splice(next, 1);
      this.time = Math.max(this.time, e.at);
      e.fn();
    }
    this.time = end;
  }

  records(me: string): Records {
    const trip = () => this.wait(20 + this.rand() * (this.rand() < 0.05 ? 6000 : 200));
    const reach = () => {
      if (!this.bucketUp[me]) throw new Error('no answer');
    };
    return {
      get: async <T>(key: string) => {
        await trip();
        reach();
        const o = this.objects.get(key);
        await trip();
        reach();
        return o ? (structuredClone(o) as Stored<T>) : null;
      },
      put: async <T>(key: string, body: T, only: Condition) => {
        const write = () => {
          const now = this.objects.get(key);
          if ('etag' in only ? now?.etag !== only.etag : now) return null;
          const o = { etag: `v${this.n++}`, body: structuredClone(body) };
          this.objects.set(key, o);
          return structuredClone(o);
        };
        await trip();
        reach();
        if (this.rand() < this.loseAnswers) {
          // Lost on the way back, or stuck on the way there: it happens later.
          if (this.rand() < 0.5) write();
          else this.at(this.rand() * 90_000, write);
          await trip();
          throw new Error('timeout');
        }
        const done = write();
        // The most delicate moment: it began to take over, and dies or freezes.
        if (done && (body as Partial<Lease>).state === 'fencing' && this.rand() < this.failTakeovers) {
          const s = this.servers[me];
          const ms = this.rand() * 500_000;
          this.at(this.rand() * 1500, () => (this.rand() < 0.5 ? s.dieFor(ms) : s.freezeFor(ms)));
        }
        await trip();
        reach();
        return done;
      },
    };
  }
}

/** One machine: its guard, its containers and its copies of the data. */
class Server {
  w: World;
  me: string;
  peer: string;
  alive = true;
  frozen = false;
  life = 0; // a new one after every guard restart or reboot: old timers stop
  bootAt: number;
  disk: Saved = {};
  diskFull = false;
  guard!: Guard;
  running = new Map<string, { letIn: boolean; alone: boolean; busy: boolean; badFor: number }>();
  stopping = new Set<string>();
  copy: Record<string, number> = {};
  events: GuardEvent[] = [];
  switching = new Set<string>();
  thawed = false;
  notReady = new Set<string>();

  constructor(w: World, me: string, peer: string, clock: number) {
    this.w = w;
    this.me = me;
    this.peer = peer;
    this.bootAt = -clock;
    for (const g of GROUPS) this.copy[g.id] = 0;
  }
  live(g: string) {
    return this.alive && !this.frozen && !this.thawed && this.running.has(g);
  }
  boot() {
    this.alive = true;
    this.frozen = false;
    this.running.clear();
    this.stopping.clear();
    this.disk = { ...this.disk, ok: undefined };
    this.bootAt = this.w.time;
    this.startGuard();
  }
  die() {
    this.alive = false;
    this.life++;
    this.running.clear();
  }
  dieFor(ms: number) {
    if (!this.alive) return;
    this.w.tell(`${this.me}: dies for ${(ms / 1000).toFixed(0)} s`);
    this.die();
    const { life } = this;
    this.w.at(ms, () => this.life === life && this.boot());
  }
  freezeFor(ms: number) {
    if (!this.alive || this.frozen) return;
    this.w.tell(`${this.me}: freezes for ${(ms / 1000).toFixed(0)} s`);
    const { life } = this;
    this.frozen = true;
    this.w.at(ms, () => {
      if (this.life !== life) return;
      this.frozen = false;
      this.thawed = true; // until its guard looked at the clock, within a second
    });
  }
  startGuard() {
    const { w } = this;
    const life = ++this.life;
    this.switching.clear();
    for (const r of this.running.values()) r.busy = false; // its questions died with it
    // Waits for its own time to come, and longer while the machine is frozen.
    const pause = async (ms: number) => {
      await w.wait(ms);
      while (this.frozen && this.life === life) await w.wait(200);
      if (this.life !== life) await new Promise(() => {});
    };
    const guarded = <T>(p: Promise<T>) =>
      p.then(
        async (v) => {
          await pause(0);
          return v;
        },
        async (e) => {
          await pause(0);
          throw e;
        },
      );
    const raw = w.records(this.me);
    const guard = new (this.me === 'b' ? Old : Guard)({
      me: this.me,
      peer: this.peer,
      groups: () => GROUPS,
      now: () => w.time - this.bootAt,
      records: { get: (k) => guarded(raw.get(k)), put: (k, b, c) => guarded(raw.put(k, b, c)) },
      askPeer: async (epoch) => {
        await guarded(w.wait(5));
        const p = w.servers[this.peer];
        if (!w.linkUp || !p.alive || p.frozen) throw new Error('no link');
        const yes = p.guard.promise(epoch);
        await guarded(w.wait(5 + w.rand() * 50));
        if (!w.linkUp) throw new Error('no link');
        return yes;
      },
      ready: (g) => !this.notReady.has(g),
      running: () => [...this.running.keys()],
      start: (g) => this.start(g),
      stop: (gs, how) => {
        for (const g of gs) {
          if (how === 'kill') this.running.delete(g);
          else if (!this.stopping.has(g)) {
            this.stopping.add(g);
            const run = this.running.get(g);
            w.at(w.rand() * 10_000, () => {
              this.stopping.delete(g);
              if (!this.frozen && this.running.get(g) === run) this.running.delete(g);
            });
          }
        }
      },
      load: () => structuredClone(this.disk),
      save: (s) => {
        if (this.diskFull) throw new Error('no space left on device');
        this.disk = structuredClone(s);
      },
      event: (e) => {
        this.events.push(e);
        w.tell(`${this.me}: ${JSON.stringify(e)}`);
      },
    });
    this.guard = guard;
    const every = async (ms: number, fn: () => unknown) => {
      for (;;) {
        try {
          await fn();
        } catch {}
        await pause(ms);
      }
    };
    void every(20_000, () => guard.renew());
    void every(20_000, () => guard.ask());
    void every(20_000, () => guard.readOwners());
    void every(10_000, () => guard.watch());
    void every(1000, () => {
      guard.enforce();
      this.thawed = false;
      this.serve();
    });
  }
  start(g: string) {
    if (this.running.has(g) || this.stopping.has(g) || this.switching.has(g)) return;
    const { w } = this;
    const other = w.servers[this.peer];
    if (other.live(g)) w.problem(`${g} started on ${this.me} while live on ${this.peer}`);
    if (GROUPS.find((x) => x.id === g)!.data && this.copy[g] < w.confirmed[g])
      w.problem(`${g} started on ${this.me} without ${w.confirmed[g] - this.copy[g]} confirmed writes`);
    w.tell(`${this.me}: starts ${g}`);
    this.running.set(g, { letIn: false, alone: false, busy: false, badFor: 0 });
  }
  /** What the database and its supervisor do, once a second. */
  serve() {
    const { w } = this;
    const other = w.servers[this.peer];
    for (const [g, r] of this.running) {
      if (this.stopping.has(g)) continue;
      const data = GROUPS.find((x) => x.id === g)!.data;
      const once = (p: Promise<boolean>, then: (ok: boolean) => void) => {
        r.busy = true;
        p.then(
          (ok) => this.running.get(g) === r && then(ok),
          () => {},
        ).finally(() => (r.busy = false));
      };
      if (!r.letIn) {
        if (!r.busy) once(this.guard.open(g), (ok) => (r.letIn = ok));
        continue;
      }
      if (!data) continue;
      const follows = w.linkUp && other.alive && !other.frozen && !other.running.has(g);
      const write = ++w.confirmed[g];
      if (follows) {
        // The copy follows; confirmed when it is on both.
        this.copy[g] = other.copy[g] = write;
        r.badFor = 0;
        r.alone = false;
        const own = this.guard.owner(g);
        const lease = w.objects.get(`_failover/lease/${this.me}`)?.body as Lease | undefined;
        if (!r.busy && own && lease?.sync[g] !== own.epoch) once(this.guard.setSync(g, true), () => {});
      } else if (r.alone) this.copy[g] = write;
      else {
        w.confirmed[g]--; // the commit waits
        // ...but it is on this server's disk
        if (++r.badFor > 10 && !r.busy) once(this.guard.setSync(g, false), (ok) => (r.alone = ok));
      }
    }
  }
  /** Planned switch of one group, as the runner will do it. */
  async switchTo(g: string) {
    const { w } = this;
    const other = w.servers[this.peer];
    const r = this.running.get(g);
    if (!r?.letIn || r.alone || this.stopping.has(g) || !w.linkUp || !other.alive || other.frozen) return;
    if (GROUPS.find((x) => x.id === g)!.data && other.copy[g] < w.confirmed[g]) return;
    w.tell(`${this.me}: hands ${g} over`);
    this.switching.add(g);
    this.running.delete(g);
    try {
      await this.guard.handOver(g);
    } catch {}
    this.switching.delete(g);
  }
}

const settle = (p: Promise<unknown>) => void p.catch(() => {});

async function scenario(seed: number) {
  const w = new World(seed);
  const { a, b } = w.servers;
  const check = () => {
    for (const g of GROUPS) if (a.live(g.id) && b.live(g.id)) w.problem(`${g.id} is live on both`);
    w.at(500, check);
  };
  check();
  a.boot();
  b.boot();
  await w.run(60_000);
  assert.deepEqual([...a.running.keys()].sort(), ['shop', 'site'], 'both start what is theirs');
  assert.deepEqual([...b.running.keys()], ['blog']);

  const pick = <T>(xs: T[]) => xs[Math.floor(w.rand() * xs.length)];
  w.failTakeovers = seed % 2 ? 0.7 : 0;
  const long = () => 5_000 + w.rand() ** 2 * 600_000;
  for (let i = 0; i < 12; i++) {
    const s = pick([a, b]);
    const ms = long();
    const kind = pick([
      'die',
      'freeze',
      'link',
      'bucket',
      'bucket-all',
      'answers',
      'guard',
      'switch',
      'switch',
      'cut-off',
      'disk',
    ]);
    w.tell(`-- ${kind} ${s.me} ${(ms / 1000).toFixed(0)} s`);
    if (kind === 'die') s.dieFor(ms);
    else if (kind === 'freeze') s.freezeFor(ms);
    else if (kind === 'link' || kind === 'cut-off') {
      w.linkUp = false;
      w.at(ms, () => (w.linkUp = true));
    }
    if (kind === 'bucket' || kind === 'cut-off') {
      w.bucketUp[s.me] = false;
      w.at(ms, () => (w.bucketUp[s.me] = true));
    } else if (kind === 'bucket-all') {
      w.bucketUp = { a: false, b: false };
      w.at(ms, () => (w.bucketUp = { a: true, b: true }));
    } else if (kind === 'answers') {
      w.loseAnswers = 0.4;
      w.at(ms, () => (w.loseAnswers = 0));
    } else if (kind === 'disk') {
      s.diskFull = true;
      w.at(ms, () => (s.diskFull = false));
    } else if (kind === 'guard' && s.alive && !s.frozen) s.startGuard();
    else if (kind === 'switch') {
      const g = pick(GROUPS).id;
      settle(a.switchTo(g));
      settle(b.switchTo(g));
    }
    // Often the next failure comes while this one lasts.
    await w.run(w.rand() < 0.5 ? w.rand() * 30_000 : w.rand() * 400_000);
  }
  await w.run(700_000); // the last ones end
  w.tell('-- everything works again');
  w.linkUp = true;
  w.bucketUp = { a: true, b: true };
  w.loseAnswers = 0;
  w.failTakeovers = 0;
  for (const s of [a, b]) {
    s.diskFull = false;
    if (!s.alive || s.frozen) s.boot();
  }
  await w.run(600_000);
  for (const g of GROUPS) {
    const on = [a, b].filter((s) => s.live(g.id));
    if (on.length !== 1) w.problem(`${g.id} runs on ${on.length} servers in the end`);
    else if (!on[0].running.get(g.id)!.letIn) w.problem(`${g.id} is never opened`);
    else if (g.data && on[0].copy[g.id] < w.confirmed[g.id]) w.problem(`${g.id} lost confirmed writes`);
  }
  return w;
}

test('whatever fails: never two live copies, no confirmed write lost, nothing down for ever', async () => {
  const one = process.env.FAILOVER_SEED;
  const seeds = one ? [Number(one)] : Array.from({ length: Number(process.env.FAILOVER_SEEDS ?? 60) }, (_, i) => i + 1);
  let taken = 0;
  let next = 0;
  const bad: string[] = [];
  const worker = async () => {
    while (next < seeds.length) {
      const seed = seeds[next++];
      const w = await scenario(seed);
      if (one) console.log(w.story.join('\n'));
      taken += [...w.servers.a.events, ...w.servers.b.events].filter((e) => e.type === 'took-over').length;
      if (w.problems.length) bad.push(`seed ${seed}: ${w.problems[0]}`);
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  if (process.env.FAILOVER_SEEDS) console.log(`${seeds.length} runs, ${taken} takeovers, ${bad.length} bad`);
  assert.deepEqual(bad.slice(0, 5), [], `${bad.length} of ${seeds.length} runs`);
  if (!one) assert.ok(taken > seeds.length / 4, `only ${taken} takeovers: the failures are too mild to prove anything`);
});

async function calm() {
  const w = new World(1);
  const { a, b } = w.servers;
  a.boot();
  b.boot();
  await w.run(120_000);
  return { w, a, b };
}
const owner = (w: World, g: string) => (w.objects.get(`_failover/owner/${g}`)!.body as Owner).server;

test('a server that dies is replaced after the wait, not before, and comes back as the other one', async () => {
  const { w, a, b } = await calm();
  a.die();
  await w.run(TAKE_MS - 21_000);
  assert.equal(b.running.has('shop'), false, 'too early');
  await w.run(60_000);
  assert.ok(b.running.get('shop')?.letIn && b.running.has('site'));
  a.boot();
  await w.run(180_000);
  assert.deepEqual([...a.running.keys()], []);
  assert.equal(owner(w, 'shop'), 'b');
  // and the way back
  settle(b.switchTo('shop')); // time only passes in run()
  await w.run(60_000);
  assert.ok(a.running.get('shop')?.letIn);
  assert.equal(b.running.has('shop'), false);
  assert.deepEqual(w.problems, []);
});

test('the bucket alone, or the link alone, being down stops nothing', async () => {
  const { w, a, b } = await calm();
  w.bucketUp = { a: false, b: false };
  await w.run(900_000);
  assert.deepEqual([a.running.size, b.running.size], [2, 1]);
  w.bucketUp = { a: true, b: true };
  await w.run(120_000);
  w.linkUp = false;
  await w.run(900_000);
  assert.deepEqual([a.running.size, b.running.size], [2, 1]);
  assert.deepEqual([...a.events, ...b.events], []);
});

test('a server cut off from both has stopped before the other one starts', async () => {
  const { w, a, b } = await calm();
  w.linkUp = false;
  w.bucketUp.a = false;
  await w.run(KILL_MS + 1000);
  assert.equal(a.running.size, 0);
  assert.equal(b.running.has('shop'), false);
  await w.run(90_000);
  assert.ok(b.running.has('shop') && b.running.has('site'));
});

test('a copy that is not complete is not started; the server that comes back goes on', async () => {
  const { w, a, b } = await calm();
  w.linkUp = false;
  await w.run(60_000); // the shop goes on alone, on record
  a.die();
  await w.run(300_000);
  assert.ok(b.running.has('site'));
  assert.equal(b.running.has('shop'), false);
  w.linkUp = true;
  a.boot();
  await w.run(180_000);
  assert.ok(a.running.get('shop')?.letIn);
  assert.equal(a.running.has('site'), false);
  assert.deepEqual(w.problems, []);
});

test('a server without room on its disk goes on, and takes nothing over', async () => {
  const { w, a, b } = await calm();
  a.diskFull = b.diskFull = true;
  await w.run(900_000);
  assert.deepEqual([a.running.size, b.running.size], [2, 1]);
  assert.deepEqual([...a.events, ...b.events], []);
  a.die();
  await w.run(400_000);
  assert.equal(b.running.has('shop'), false, 'it could not remember it after a restart');
  b.diskFull = false;
  await w.run(60_000);
  assert.ok(b.running.get('shop')?.letIn && b.running.has('site'));
  assert.deepEqual(w.problems, []);
});

test('what a server runs that asks for a newer guard is not taken over by an older one', async () => {
  const { w, a, b } = await calm();
  a.die();
  (w.objects.get('_failover/lease/a') as Stored<Lease>).body.needs = PROTOCOL + 1;
  await w.run(400_000);
  assert.equal(b.running.has('site'), false);
  assert.deepEqual(b.events, [{ type: 'not-taken', groups: ['shop', 'site'], tooOld: true }]);
  a.boot();
  await w.run(120_000);
  assert.ok(a.running.get('shop')?.letIn);
});

test('an announced pause is waited for', async () => {
  const { w, a, b } = await calm();
  settle(a.guard.hold(10 * 60_000));
  await w.run(5_000);
  a.die();
  await w.run(9 * 60_000);
  assert.equal(b.running.has('shop'), false);
  a.boot();
  await w.run(120_000);
  assert.ok(a.running.has('shop'));
});

test('a takeover whose server dies in the middle: the first one takes its groups back', async () => {
  const { w, a, b } = await calm();
  a.die();
  w.failTakeovers = 1;
  while (b.alive && !b.frozen) await w.run(100);
  b.die();
  a.boot();
  await w.run(TAKE_MS + 90_000);
  assert.ok(a.running.get('shop')?.letIn && a.running.has('site'));
  // What the dead one still wanted to write no longer works when it is back.
  w.failTakeovers = 0;
  b.boot();
  await w.run(120_000);
  assert.deepEqual([[...a.running.keys()].sort(), [...b.running.keys()]], [['shop', 'site'], ['blog']]);
  assert.deepEqual(w.problems, []);
});

test('a takeover whose server dies in the middle: it goes on when it is back', async () => {
  const { w, a, b } = await calm();
  a.die();
  w.failTakeovers = 1;
  while (b.alive && !b.frozen) await w.run(100);
  b.die();
  w.failTakeovers = 0;
  b.boot();
  await w.run(90_000);
  assert.ok(b.running.get('shop')?.letIn && b.running.has('site'));
  assert.deepEqual(w.problems, []);
});

test('a complete copy counts only for the time it was reported for', async () => {
  const { w, a, b } = await calm();
  const lease = w.objects.get('_failover/lease/a') as Stored<Lease>;
  a.die();
  lease.body.sync.shop--; // from before the group last changed hands
  await w.run(300_000);
  assert.ok(b.running.has('site'));
  assert.equal(b.running.has('shop'), false);
});

test('after an outage of everything the other server gets its time to renew first', async () => {
  const { w, a, b } = await calm();
  w.linkUp = false;
  w.bucketUp = { a: false, b: false };
  await w.run(600_000);
  assert.deepEqual([a.running.size, b.running.size], [0, 0]);
  w.bucketUp.b = true;
  await w.run(70_000);
  w.bucketUp.a = true;
  await w.run(120_000);
  assert.deepEqual([[...a.running.keys()].sort(), [...b.running.keys()]], [['shop', 'site'], ['blog']]);
  assert.deepEqual([...a.events, ...b.events], []);
});

test('a group that was not ready then is taken over when it is', async () => {
  const { w, a, b } = await calm();
  for (const g of ['site', 'shop']) b.notReady.add(g);
  a.die();
  await w.run(200_000);
  b.notReady.delete('site');
  await w.run(200_000);
  assert.deepEqual([b.running.has('site'), b.running.has('shop')], [true, false]);
  b.notReady.delete('shop'); // its copy was complete when the server was lost
  await w.run(200_000);
  assert.ok(b.running.get('shop')?.letIn);
  a.boot();
  await w.run(180_000);
  assert.equal(a.running.size, 0);
  assert.deepEqual(w.problems, []);
});

test('a guard that is restarted while the bucket is down goes on with the promise', async () => {
  const { w, a, b } = await calm();
  w.bucketUp = { a: false, b: false };
  await w.run(30_000);
  a.startGuard();
  await w.run(900_000);
  assert.deepEqual([a.running.size, b.running.size], [2, 1]);
  assert.deepEqual(w.problems, []);
});

test('a lease that was lost: what still runs is ended before anything new is read', async () => {
  const objects = new Map<string, Stored<unknown>>();
  let n = 0;
  const put = (key: string, body: unknown) => {
    const o = { etag: `v${n++}`, body };
    objects.set(key, o);
    return structuredClone(o);
  };
  const stopped: string[] = [];
  let now = 1_000_000;
  const guard = new Guard({
    me: 'a',
    peer: 'b',
    groups: () => [{ id: 'shop', data: false, home: 'a' }],
    now: () => now,
    records: {
      get: async <T>(key: string) => structuredClone(objects.get(key) ?? null) as Stored<T> | null,
      put: async <T>(key: string, body: T, only: Condition) => {
        const cur = objects.get(key);
        return ('etag' in only ? cur?.etag !== only.etag : cur) ? null : (put(key, body) as Stored<T>);
      },
    },
    askPeer: async () => false,
    ready: () => true,
    running: () => ['shop'],
    start: () => {},
    stop: (groups, how) => stopped.push(...groups.map((g) => `${how} ${g}`)),
    load: () => ({}),
    save: () => {},
  });
  await guard.renew();
  await guard.readOwners();
  guard.enforce();
  assert.deepEqual([guard.mayRun('shop'), stopped], [true, []]);
  // Frozen for a while. On waking up the lease is renewed before the clock is looked at.
  now += 300_000;
  const lease = objects.get('_failover/lease/a')!.body as Lease;
  put('_failover/lease/a', { ...lease, epoch: lease.epoch + 2, state: 'fenced' });
  put('_failover/owner/shop', { ...(objects.get('_failover/owner/shop')!.body as Owner), server: 'b', epoch: 9 });
  assert.equal(await guard.renew(), true);
  guard.enforce();
  assert.deepEqual(stopped, ['kill shop']);
  // Nobody's any more: an ordinary app, never stopped.
  put('_failover/owner/shop', { group: 'shop', server: '-', epoch: 10, nonce: '', open: true });
  await guard.readOwners();
  now += 300_000;
  guard.enforce();
  assert.deepEqual(stopped, ['kill shop']);
});
