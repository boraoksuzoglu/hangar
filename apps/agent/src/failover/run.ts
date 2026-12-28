// The guard at work: failover/guard.ts decides who may run what, this file
// does it. It starts and stops the containers of protected apps, answers the
// other server, lets visitors through who arrive at the server that does not
// run the app, and points the addresses at the one that does.
//
// On the server that does NOT run an app, the guard itself listens on the
// app's port. The proxy there needs no change: a visitor who still comes to
// the old address is passed on over the link, and during a planned switch
// waits a moment instead of getting an error.

import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { Records } from './bucket.ts';
import { dnsClient } from './dns.ts';
import { processStart, type Box, type Docker } from './docker.ts';
import { Databases, type DataDeps } from './data.ts';
import { engineOf } from './engine.ts';
import { Files } from './files.ts';
import { Guard, NEEDS, NOBODY, PROTOCOL } from './guard.ts';
import { join, linkClient, linkServer, type Link } from './link.ts';
import type { Desired, FailoverApp, FailoverConfig, FailoverGroup, FailoverStore } from './store.ts';
import { log } from '../lib/log.ts';

export type RunnerDeps = {
  store: FailoverStore;
  docker: Docker;
  records: Records;
  now: () => number;
  /** Sends an image to the other server. */
  sendImage?: (image: string, out: NodeJS.WritableStream) => Promise<void>;
  dns?: (domain: string, to: FailoverConfig['ips'], dry: boolean) => Promise<boolean>;
  engine?: DataDeps['engine'];
  /** Where an app keeps its files on this server. */
  filesOf?: (app: string) => string;
  /** Why a copy cannot use what the other server has, e.g. an older version. */
  unfit?: (app: string, d: Desired) => string | null;
  tickMs?: number;
  healthMs?: number;
};

const HOLD_VISITOR_MS = 60_000;
const HEALTH_MS = 120_000;
const STOP_GRACE_S = 10; // permission lost: 25 s are left before everything is killed
const SWITCH_GRACE_S = 30; // planned: nobody is waiting for the time to run out
const SYNC_WAIT_MS = 30_000;
const SURE_MS = 15_000; // for a copy that is a little behind, or a guard that has just started
const LAST_FILES_MS = 5 * 60_000; // most came before: only what is seconds old
const DNS_CHECK_MS = 5 * 60_000;
const DNS_DRY_MS = 3600_000; // could the server that stands by do it?
const TOO_OLD = 'it has an older version of Hangar: update it';
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

export class FailoverError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

type PeerGroup = { runs: boolean; open: boolean; ready: boolean };

export class Runner {
  readonly guard: Guard;
  readonly data: Databases;
  readonly files: Files;
  private readonly d: RunnerDeps;
  private config: FailoverConfig;
  private readonly link: Link;
  private boxes: Box[] = [];
  private dockerDownSince: number | null = null;
  private pids = new Map<string, { pid: number; start: string | null }>();
  private readonly stopping = new Map<string, number>();
  private readonly starting = new Map<string, string>(); // container -> group
  private readonly crashes = new Map<string, { fails: number; from: number; next: number }>();
  private readonly paused = new Map<string, number>(); // app -> until: a deploy is changing its containers
  private readonly frozen = new Set<string>(); // groups on their way to the other server
  private readonly opening = new Set<string>();
  private readonly planned = new Set<string>(); // groups the other server handed over just now
  private readonly doors = new Map<number, { server: net.Server; group: string; app: string }>();
  private readonly passedOn = new Map<string, Set<Duplex>>(); // group -> its visitors' connections to the other server
  private readonly dnsAt = new Map<string, { at: number; dry: boolean }>();
  private readonly problems = new Map<string, string>();
  private readonly timers: NodeJS.Timeout[] = [];
  private server: ReturnType<typeof linkServer> | null = null;
  private peerState: { at: number; groups: Record<string, PeerGroup> } = { at: -Infinity, groups: {} };
  private stopped = false;
  private readonly point: NonNullable<RunnerDeps['dns']>;

  constructor(d: RunnerDeps) {
    this.d = d;
    const c = d.store.config();
    if (!c) throw new Error('this server is not paired');
    this.config = c;
    const key = { me: c.me, peer: c.peer, key: Buffer.from(c.key, 'base64') };
    this.link = linkClient(key, c.to);
    this.point =
      d.dns ??
      ((domain, to, dry) => {
        if (!this.config.dns) throw new Error('no Cloudflare token: change the DNS record by hand');
        return dnsClient(this.config.dns).point(domain, to, dry);
      });
    this.data = new Databases({
      store: d.store,
      guard: () => this.guard,
      config: () => this.config,
      now: d.now,
      engine: d.engine,
      start: (name) => d.docker.start(name),
      running: (name) => this.boxes.some((b) => b.name === name && b.running),
      exists: (name) => this.boxes.some((b) => b.name === name),
      tunnel: (id) => this.link.tunnel(`db:${id}`),
      // Short: a server that was just lost must not hold up the takeover.
      ask: (name, body, ms = 5_000) => this.link.ask(name, body, ms),
      stream: (name) => this.link.stream(name),
      event: (type, group, detail) => this.event(type, [group], detail || undefined),
    });
    this.files = new Files({
      store: d.store,
      root: d.filesOf ?? (() => '/nonexistent'),
      now: d.now,
      epoch: (id) => this.guard.owner(id)?.epoch ?? 0,
      theirs: (id) => this.guard.owner(id)?.server === this.config.peer,
      mine: (id) => this.guard.mayRun(id),
      stream: (name, have) => this.link.stream(name, have),
      event: (type, group, detail) => this.event(type, [group], detail),
    });
    this.guard = new Guard({
      me: c.me,
      peer: c.peer,
      groups: () => this.config.groups,
      now: d.now,
      records: d.records,
      askPeer: async (epoch) => (await this.link.ask<{ yes: boolean }>('promise', { epoch })).yes === true,
      ready: (g) => this.dockerDownSince === null && this.missing(this.group(g)).length === 0,
      running: () => this.config.groups.filter((g) => this.boxesOf(g).some((b) => b.running)).map((g) => g.id),
      start: (g) => this.start(this.group(g)),
      stop: (groups, how) => groups.forEach((g) => this.stop(this.group(g), how)),
      load: d.store.state,
      save: d.store.saveState,
      renewed: (g, was, now) => this.files.renewed(this.group(g), was, now),
      event: (e) => {
        if (e.type === 'took-over')
          for (const id of e.groups) {
            this.planned.delete(id);
            const g = this.config.groups.find((x) => x.id === id);
            if (g) this.files.tookOver(g);
          }
        const why = (id: string) => this.missing(this.group(id)).join('; ') || `${id}: its copy was not complete`;
        this.event(
          e.type,
          'groups' in e ? e.groups : [],
          e.type !== 'not-taken' ? undefined : e.tooOld ? TOO_OLD : e.groups.map(why).join('; '),
        );
      },
    });
    this.server = linkServer(key, {
      ask: (name, body) => this.answer(name, (body ?? {}) as Record<string, unknown>),
      stream: async (name, out, have) => {
        if (await this.files.send(name, this.config.groups, out, have)) return;
        const dump = /^dump:([a-z0-9-]+)$/.exec(name)?.[1];
        if (dump) return this.data.dump(dump, this.config.groups, out);
        const image = /^image:(hangar-app\/[a-z0-9-]+:\d+)$/.exec(name)?.[1];
        if (!image || !d.sendImage) throw new Error('unknown request');
        await d.sendImage(image, out);
      },
      tunnel: async (name) => (name.startsWith('db:') ? this.toDatabase(name.slice(3)) : this.visitorFromPeer(name)),
    });
  }

  private event(type: string, groups: string[], detail?: string) {
    log.info('failover', `${type}${groups.length ? ` ${groups.join(', ')}` : ''}${detail ? `: ${detail}` : ''}`);
    this.d.store.addEvent({ type, groups, ...(detail ? { detail } : {}) });
  }

  private group(id: string): FailoverGroup {
    const g = this.config.groups.find((x) => x.id === id);
    if (!g) throw new FailoverError('FAILOVER_GROUP_UNKNOWN', `unknown group ${id}`);
    return g;
  }

  // ---------------- the clockwork ----------------

  async run() {
    const { host, port } = this.config.listen;
    const listen = (at: string) =>
      new Promise<void>((ok, no) => {
        this.server!.once('error', no).listen(port, at, () => (this.server!.off('error', no), ok()));
      });
    // A machine without IPv6 has no "::".
    await listen(host).catch((e: NodeJS.ErrnoException) => {
      if (host !== '::' || !['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(e.code ?? '')) throw e;
      return listen('0.0.0.0');
    });
    // Each on its own: one that hangs or fails does not hold up another.
    const every = (what: string, ms: number, fn: () => Promise<unknown>) => {
      let busy = false;
      const once = async () => {
        if (busy || this.stopped) return;
        busy = true;
        try {
          await fn();
          this.problems.delete(what);
        } catch (e) {
          const text = (e as Error).message;
          if (this.problems.get(what) !== text) log.warn('failover', `${what}: ${text}`);
          this.problems.set(what, text);
        } finally {
          busy = false;
        }
      };
      this.timers.push(setInterval(once, ms));
      return once();
    };
    await every('containers', this.d.tickMs ?? 1_000, () => this.tick());
    // At once: after a restart while the bucket is down it is what keeps things going.
    void every('link', 20_000, () => this.guard.ask());
    await every('bucket', 20_000, () => this.guard.renew());
    void every('owners', 20_000, () => this.guard.readOwners());
    void every('watch', 10_000, () => this.guard.watch());
    void every('addresses', 15_000, () => this.addresses());
  }

  close() {
    this.stopped = true;
    this.timers.forEach(clearInterval);
    this.server?.close();
    this.server?.closeAllConnections();
    this.data.close();
    for (const d of this.doors.values()) d.server.close();
  }

  /** New groups or addresses. The pair itself (key, bucket, address) only changes with a new guard. */
  reload() {
    const c = this.d.store.config();
    if (!c || c.me !== this.config.me || c.peer !== this.config.peer || c.key !== this.config.key)
      throw new FailoverError('FAILOVER_PAIR_CHANGED', 'another pair: the guard has to start again');
    this.config = c;
    this.dnsAt.clear();
    const ports = new Set(c.groups.flatMap((g) => g.apps.flatMap((a) => a.ports)));
    this.data.forget(c.groups);
    for (const port of this.doors.keys()) if (!ports.has(port)) void this.closeDoor(port);
    return this.guard.readOwners();
  }

  async tick() {
    try {
      this.boxes = await this.look();
      this.dockerDownSince = null;
    } catch (e) {
      this.dockerDownSince ??= this.d.now();
      this.guard.enforce(); // with what was running last
      throw e;
    }
    this.guard.enforce();
    await this.rememberPids();
    for (const g of this.config.groups) {
      const mine = this.guard.mayRun(g.id) && !this.frozen.has(g.id);
      if (mine && this.guard.owner(g.id)?.open === false) void this.letIn(g);
      const theirs = this.guard.owner(g.id)?.server === this.config.peer;
      this.files.tick(g);
      this.data.tick(g, mine, theirs && !this.frozen.has(g.id));
      const elsewhere = theirs || this.frozen.has(g.id);
      for (const a of g.apps) for (const port of a.ports) await this.door(g, a, port, elsewhere);
    }
  }

  // ---------------- containers ----------------

  private look() {
    const { groups } = this.config;
    const databases = groups.flatMap((g) => g.dbs.map((id) => this.data.container(id)));
    return this.d.docker.list(
      groups.flatMap((g) => g.apps.map((a) => a.slug)),
      databases.filter((name) => name !== null),
    );
  }

  private appBoxes(g: FailoverGroup) {
    return this.boxes.filter((b) => g.apps.some((a) => a.slug === b.app));
  }
  /** Everything that must run on one server only: a database that follows the other one is not part of it. */
  private boxesOf(g: FailoverGroup) {
    const live = this.data.live(g);
    return [...this.appBoxes(g), ...this.boxes.filter((b) => live.includes(b.name))];
  }

  /** Why this group could not be started on this server. */
  private missing(g: FailoverGroup, planned = false): string[] {
    const out = [...this.data.missing(g), ...this.files.missing(g, planned)];
    for (const a of g.apps) {
      const d = this.d.store.desired(a.slug);
      if (!d) out.push(`${a.slug}: no copy here yet`);
      else {
        const unfit = this.guard.owner(g.id)?.server === this.config.peer && this.d.unfit?.(a.slug, d);
        if (unfit) out.push(`${a.slug}: ${unfit}`);
        for (const name of [d.container, ...d.workers])
          if (name && !this.boxes.some((b) => b.name === name)) out.push(`${a.slug}: ${name} is missing`);
      }
    }
    return out;
  }

  /** The deploy each app of the group has on this server. */
  private versions(g: FailoverGroup): Record<string, number | null> {
    return Object.fromEntries(g.apps.map((a) => [a.slug, this.d.store.desired(a.slug)?.deploy ?? null]));
  }

  private isPaused(app: string) {
    return (this.paused.get(app) ?? -Infinity) > this.d.now();
  }

  private start(g: FailoverGroup) {
    if (this.frozen.has(g.id)) return;
    // It is here now. A proxy keeps connections and would send the next
    // visitor into one that ends at the other server, which may be gone.
    for (const t of this.passedOn.get(g.id) ?? []) t.destroy();
    if (!this.files.settledDown(g) || !this.data.up(g)) return;
    for (const a of g.apps) {
      if (this.isPaused(a.slug)) continue;
      const d = this.d.store.desired(a.slug);
      if (!d || d.stopped) continue;
      for (const name of [d.container, ...d.workers]) {
        if (!name || this.starting.has(name) || this.stopping.has(name)) continue;
        const box = this.boxes.find((b) => b.name === name);
        const crash = this.crashes.get(name);
        if (box?.running) {
          // Up for a minute: a later crash starts counting anew.
          if (crash && this.d.now() - crash.from > 60_000) this.crashes.delete(name);
          continue;
        }
        if (!box || (crash && this.d.now() < crash.next)) continue;
        this.starting.set(name, g.id);
        const fails = (crash?.fails ?? 0) + 1;
        this.crashes.set(name, {
          fails,
          from: this.d.now(),
          next: this.d.now() + Math.min(1_000 * 2 ** (fails - 1), 60_000),
        });
        void (async () => {
          for (const port of a.ports) await this.closeDoor(port);
          // Closing took a moment: still allowed?
          if (!this.guard.mayRun(g.id) || this.frozen.has(g.id) || this.isPaused(a.slug)) return;
          await this.d.docker.start(name);
          log.info('failover', `started ${name}`);
        })()
          .catch((e) => log.error('failover', `starting ${name}: ${(e as Error).message}`))
          .finally(() => this.starting.delete(name));
      }
    }
  }

  private stop(g: FailoverGroup, how: 'stop' | 'kill') {
    for (const b of this.boxesOf(g)) {
      if (!b.running) continue;
      if (how === 'stop') {
        if (!this.stopping.has(b.name)) void this.stopBox(b.name, STOP_GRACE_S);
        continue;
      }
      void this.d.docker.kill(b.name).catch((e: Error & { status?: number }) => {
        if (e.status === 404 || e.status === 409) return; // gone or not running
        // Docker does not obey: the process itself. Nothing may be left when
        // the other server starts.
        const p = this.pids.get(b.name);
        if (!p || p.pid <= 1 || !p.start || processStart(p.pid) !== p.start) return;
        log.error('failover', `Docker did not stop ${b.name} (${e.message}); ending its process`);
        try {
          process.kill(p.pid, 'SIGKILL');
        } catch {}
      });
    }
  }

  private async stopBox(name: string, graceS: number) {
    this.stopping.set(name, this.d.now());
    try {
      await this.d.docker.stop(name, graceS);
    } catch (e) {
      log.error('failover', `stopping ${name}: ${(e as Error).message}`);
    } finally {
      this.stopping.delete(name);
    }
  }

  private async rememberPids() {
    const running = this.boxes.filter((b) => b.running).map((b) => b.name);
    for (const name of this.pids.keys()) if (!running.includes(name)) this.pids.delete(name);
    await Promise.all(
      running.map(async (name) => {
        const known = this.pids.get(name);
        // Another process by now: the container was restarted in between.
        if (known?.start && processStart(known.pid) === known.start) return;
        const pid = await this.d.docker.pid(name).catch(() => 0);
        if (pid > 1) this.pids.set(name, { pid, start: processStart(pid) });
      }),
    );
  }

  /** The agent is about to change an app's containers: nothing is started behind its back. */
  pause(app: string, ms: number) {
    const g = this.config.groups.find((x) => x.apps.some((a) => a.slug === app));
    if (!g) return { protected: false, allowed: true };
    if (ms <= 0) {
      this.paused.delete(app);
      return { protected: true, allowed: this.guard.mayRun(g.id) };
    }
    const allowed = this.guard.mayRun(g.id) && !this.frozen.has(g.id);
    if (allowed) this.paused.set(app, this.d.now() + Math.min(ms, 5 * 60_000));
    return { protected: true, allowed };
  }

  // ---------------- letting visitors in ----------------

  private portOf(a: FailoverApp) {
    const d = this.d.store.desired(a.slug);
    return d && !d.stopped && d.container ? d.port : null;
  }

  private async healthy(g: FailoverGroup) {
    if (!this.data.up(g)) return false;
    for (const a of g.apps) {
      const port = this.portOf(a);
      if (!port) continue;
      if (this.doors.has(port)) return false; // that would be this guard answering
      const ok = await fetch(`http://127.0.0.1:${port}${a.health}`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(5_000),
      }).then(
        async (r) => (await r.body?.cancel(), r.status < 500),
        () => false,
      );
      if (!ok) return false;
    }
    return true;
  }

  /** The group has just come here: checked first, then `open` on record. */
  private async letIn(g: FailoverGroup) {
    if (this.opening.has(g.id)) return;
    this.opening.add(g.id);
    try {
      const from = this.d.now();
      while (!(await this.healthy(g))) {
        if (!this.guard.mayRun(g.id) || this.stopped) return;
        if (this.d.now() - from > (this.d.healthMs ?? HEALTH_MS)) {
          // It ran well where it came from: back, nobody was let in yet.
          if (this.planned.has(g.id)) return await this.giveBack(g);
          // The other server is gone: what does not answer well may still
          // answer partly, and the admin has to know.
          this.event('unhealthy', [g.id]);
          break;
        }
        await sleep(500);
      }
      // Nothing is urgent in a planned switch: protected first, then open.
      if (this.planned.has(g.id) && g.dbs.length)
        for (const until = this.d.now() + SYNC_WAIT_MS; !this.data.synced(g) && this.d.now() < until;) {
          if (!this.guard.mayRun(g.id) || this.stopped) return;
          await sleep(200);
        }
      if (!(await this.guard.open(g.id))) return;
      this.planned.delete(g.id);
      this.dnsAt.delete(g.id);
      this.event('opened', [g.id]);
      void this.addresses().catch(() => {});
    } catch (e) {
      log.warn('failover', `opening ${g.id}: ${(e as Error).message}`); // tried again with the next tick
    } finally {
      this.opening.delete(g.id);
    }
  }

  private async giveBack(g: FailoverGroup) {
    this.frozen.add(g.id);
    try {
      await this.stopAll(g);
      if (!(await this.guard.handOver(g.id))) return; // read again, then tried again
      this.planned.delete(g.id);
      this.event('gave-back', [g.id], 'it did not become healthy here');
      await this.link.ask('handed', { group: g.id, back: true }).catch(() => {});
    } finally {
      this.frozen.delete(g.id);
    }
  }

  /** Returns only when nothing of the group runs, or is about to. */
  private async stopAll(g: FailoverGroup) {
    // Its ports are taken the moment they become free: visitors wait from
    // there on instead of being refused.
    let done = false;
    const doors = (async () => {
      const mine = () => g.apps.every((a) => a.ports.every((port) => this.doors.has(port)));
      for (let last = false; !last && !mine();) {
        last = done;
        for (const a of g.apps) for (const port of a.ports) await this.door(g, a, port, true);
        if (!last) await sleep(5);
      }
    })();
    try {
      for (const until = this.d.now() + (SWITCH_GRACE_S + 15) * 1000; ;) {
        const starting = [...this.starting.values()].includes(g.id);
        this.boxes = await this.look();
        // The databases last: the apps may still have something to write.
        const apps = this.appBoxes(g).filter((b) => b.running);
        const left = apps.length || starting ? apps : this.boxesOf(g).filter((b) => b.running);
        if (!left.length && !starting) return;
        if (this.stopped || this.d.now() > until + 60_000)
          throw new FailoverError('FAILOVER_NOT_HANDED_OVER', 'the containers could not be stopped; it stays here');
        if (this.d.now() > until) this.stop(g, 'kill');
        else for (const b of left) if (!this.stopping.has(b.name)) void this.stopBox(b.name, SWITCH_GRACE_S);
        await sleep(100);
      }
    } finally {
      done = true;
      await doors;
    }
  }

  // ---------------- planned switch ----------------

  /** Moves a group that runs here to the other server. Throws when it stays here. */
  async switchTo(id: string): Promise<void> {
    const g = this.group(id);
    const canTake = () =>
      this.link.ask<{ ok: boolean; why?: string; soon?: true }>('can-take', {
        group: id,
        versions: this.versions(g),
        needs: NEEDS,
      });
    // Before anything is stopped for it.
    let there = !g.dbs.length;
    for (const until = this.d.now() + SURE_MS; !there && this.guard.mayRun(id) && this.d.now() < until;) {
      if (this.data.caughtUp(g) && !(await canTake().catch(() => null))?.soon)
        there = await this.data.arrives(g).catch(() => false);
      if (!there) await sleep(200);
    }
    if (!this.guard.mayRun(id)) throw new FailoverError('FAILOVER_NOT_HERE', 'the group does not run on this server');
    if (this.frozen.size || this.opening.has(id))
      throw new FailoverError('FAILOVER_SWITCH_RUNNING', 'another switch is still running');
    if (g.apps.some((a) => this.isPaused(a.slug)))
      throw new FailoverError('FAILOVER_APP_BUSY', 'an app of this group is being deployed');
    if (!there) throw new FailoverError('FAILOVER_PEER_NOT_READY', 'the copy of the database is not complete yet');
    this.frozen.add(id);
    try {
      const other = await canTake().catch((e: Error) => {
        throw new FailoverError('FAILOVER_PEER_UNREACHABLE', `the other server does not answer (${e.message})`);
      });
      if (!other.ok) throw new FailoverError('FAILOVER_PEER_NOT_READY', other.why ?? 'the other server is not ready');
      await this.stopAll(g);
      if (g.dbs.length && !(await this.data.allThere(g)))
        throw new FailoverError('FAILOVER_NOT_HANDED_OVER', 'the other server does not have everything; it stays here');
      const files = await this.link
        .ask<{ at?: number }>('last-files', { group: id }, LAST_FILES_MS)
        .catch((e: Error) => {
          throw new FailoverError(
            'FAILOVER_NOT_HANDED_OVER',
            `the last files did not arrive (${e.message}); it stays here`,
          );
        });
      let handed: boolean;
      try {
        handed = await this.guard.handOver(id);
      } catch {
        // Unclear whether it was written: neither starts it until it is read.
        for (;;) {
          await sleep(2_000);
          if (this.stopped) return;
          await this.guard.readOwners().catch(() => {});
          const server = this.guard.owner(id)?.server;
          const gone = server === NOBODY || !this.config.groups.some((x) => x.id === id);
          if (gone || this.guard.mayRun(id) || server === this.config.peer) {
            handed = server === this.config.peer;
            break;
          }
        }
      }
      if (!handed) throw new FailoverError('FAILOVER_NOT_HANDED_OVER', 'the hand-over was not recorded; it stays here');
      this.data.handed(g);
      this.files.handed(g, files.at);
      this.event('handed-over', [id]);
      await this.link.ask('handed', { group: id }).catch(() => {}); // it also finds out by itself
    } finally {
      this.frozen.delete(id);
    }
  }

  private async answer(name: string, body: Record<string, unknown>): Promise<unknown> {
    if (name === 'promise') return { yes: this.guard.promise(Number(body.epoch)) };
    if (name === 'state') return { groups: this.states() };
    const g = this.group(String(body.group));
    if (name === 'can-take') {
      if (Number(body.needs ?? 1) > PROTOCOL) return { ok: false, why: TOO_OLD };
      const missing = this.missing(g, true);
      if (missing.length) return { ok: false, why: missing.join('; ') };
      // A switch on purpose must not bring back an older version.
      const [here, there] = [this.versions(g), body.versions as Record<string, number | null>];
      const old = Object.keys(here).find((slug) => here[slug] !== there?.[slug]);
      if (old) return { ok: false, why: `the newest version of ${old} is not there yet` };
      // Also for a moment after its guard was started.
      if (!this.data.following(g)) return { ok: false, soon: true, why: 'its copy of the database does not follow' };
      const lease = this.guard.health().lease;
      if (lease === null || lease > 40_000) return { ok: false, why: 'it cannot reach the backup storage' };
      if (this.dockerDownSince !== null) return { ok: false, why: 'Docker does not answer there' };
      return { ok: true };
    }
    if (['database', 'has-all', 'new-slot'].includes(name)) return this.data.answer(name, g, body);
    if (name === 'last-files') return (await this.files.last(g), { at: Date.now() });
    if (name === 'handed') {
      if (body.back !== true) this.planned.add(g.id);
      await this.guard.readOwners();
      // Late: it has been open here for a while, or is elsewhere again.
      if (this.guard.owner(g.id)?.server !== this.config.me || this.guard.owner(g.id)?.open) this.planned.delete(g.id);
      return { ok: this.guard.mayRun(g.id) };
    }
    throw new Error('unknown request');
  }

  private states(): Record<string, PeerGroup> {
    return Object.fromEntries(
      this.config.groups.map((g) => {
        const runs = this.guard.mayRun(g.id) && !this.frozen.has(g.id);
        return [
          g.id,
          { runs, open: runs && this.guard.owner(g.id)?.open === true, ready: this.missing(g).length === 0 },
        ];
      }),
    );
  }

  // ---------------- visitors at the wrong server ----------------

  private async door(g: FailoverGroup, a: FailoverApp, port: number, wanted: boolean) {
    const busy = this.boxes.some((b) => b.running && b.app === a.slug);
    if (!wanted || (busy && !this.frozen.has(g.id))) return this.closeDoor(port);
    if (this.doors.has(port)) return;
    const server = net.createServer({ allowHalfOpen: true }, (s) => void this.visitor(g, a, s));
    // Taken: the app is still stopping (tried again), or something else is there.
    await new Promise<void>((ok) => {
      server.once('error', () => ok());
      server.listen(port, '127.0.0.1', () => {
        this.doors.set(port, { server, group: g.id, app: a.slug });
        ok();
      });
    });
    server.on('error', () => {});
  }

  private async closeDoor(port: number) {
    const door = this.doors.get(port);
    if (!door) return;
    this.doors.delete(port);
    // No new visitors; those who are waiting or being passed on stay.
    door.server.close();
  }

  private async peerGroup(id: string): Promise<PeerGroup | undefined> {
    // One question for all who wait, twice a second at most.
    if (this.d.now() - this.peerState.at > 500) {
      this.peerState = { at: this.d.now(), groups: this.peerState.groups };
      this.peerState.groups = (
        await this.link.ask<{ groups: Record<string, PeerGroup> }>('state', {}, 3_000).catch(() => ({ groups: {} }))
      ).groups;
    }
    return this.peerState.groups[id];
  }

  private async visitor(g: FailoverGroup, a: FailoverApp, s: net.Socket) {
    s.on('error', () => s.destroy());
    const until = this.d.now() + HOLD_VISITOR_MS;
    while (!s.destroyed && !this.stopped && this.d.now() < until) {
      try {
        const local = this.localDoor(g, a);
        const to = local ?? ((await this.peerGroup(g.id))?.open ? await this.link.tunnel(`app:${a.slug}`) : null);
        if (to && !local) this.remember(g.id, to);
        if (to) return s.destroyed ? void to.destroy() : join(s, to);
      } catch {}
      await sleep(200);
    }
    s.destroy();
  }

  private remember(group: string, to: Duplex) {
    const all = this.passedOn.get(group) ?? new Set();
    this.passedOn.set(group, all.add(to));
    to.once('close', () => all.delete(to));
  }

  /** The app on this server, if it runs here and is open. */
  private localDoor(g: FailoverGroup, a: FailoverApp) {
    const port = this.portOf(a);
    const here = this.guard.mayRun(g.id) && !this.frozen.has(g.id) && this.guard.owner(g.id)?.open;
    if (!port || !here || this.doors.has(port)) return null;
    if (!this.boxes.some((b) => b.running && b.app === a.slug)) return null;
    return net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
  }

  private visitorFromPeer(name: string) {
    const slug = /^app:([a-z0-9.-]+)$/.exec(name)?.[1];
    const g = this.config.groups.find((x) => x.apps.some((a) => a.slug === slug));
    const a = g?.apps.find((x) => x.slug === slug);
    // Never on to another server: two that both think it is elsewhere would
    // send a visitor round and round.
    return g && a ? this.localDoor(g, a) : null;
  }

  /** The live copy on the other server reads this one. */
  private async toDatabase(id: string) {
    const g = this.config.groups.find((x) => x.dbs.includes(id));
    const db = this.d.store.database(id);
    // Also while it stops: that is when the copy gets the last of it.
    if (!g || db?.mode !== 'primary' || !this.guard.mayRun(g.id)) return null;
    const host = await this.d.docker.ip(db.pg.container);
    return host ? net.connect({ host, port: engineOf(db.pg).port, allowHalfOpen: true }) : null;
  }

  // ---------------- addresses ----------------

  /**
   * The addresses of what runs and is open here point here. Repeated: a change
   * by hand is put right. For what the other server runs: whether this one
   * could, before it has to.
   */
  async addresses() {
    const failed: string[] = [];
    for (const g of this.config.groups) {
      const dry = this.guard.owner(g.id)?.server === this.config.peer;
      const mine = this.guard.mayRun(g.id) && this.guard.owner(g.id)?.open && !this.frozen.has(g.id);
      if (!mine && !(dry && this.config.dns)) continue;
      const known = this.dnsAt.get(g.id);
      if (known?.dry === dry && this.d.now() - known.at < (dry ? DNS_DRY_MS : DNS_CHECK_MS)) continue;
      let ok = true;
      for (const domain of g.domains) {
        try {
          if (await this.point(domain, this.config.ips, dry)) this.event('address', [g.id], domain);
        } catch (e) {
          ok = false;
          failed.push(`${domain}: ${(e as Error).message}`);
        }
      }
      if (ok) this.dnsAt.set(g.id, { at: this.d.now(), dry });
    }
    if (failed.length) throw new Error(failed.join('; '));
  }

  // ---------------- for the panel ----------------

  status() {
    return {
      me: this.config.me,
      peer: this.config.peer,
      health: this.guard.health(),
      problems: Object.fromEntries(this.problems),
      groups: this.config.groups.map((g) => {
        const o = this.guard.owner(g.id);
        return {
          id: g.id,
          owner: o?.server ?? null,
          epoch: o?.epoch ?? 0,
          open: o?.open ?? false,
          mayRun: this.guard.mayRun(g.id),
          running: this.boxesOf(g).some((b) => b.running),
          switching: this.frozen.has(g.id) || this.opening.has(g.id),
          missing: this.missing(g),
          versions: this.versions(g),
          databases: this.data.status(g),
          files: this.files.status(g),
        };
      }),
      events: this.d.store.events(),
    };
  }
}
