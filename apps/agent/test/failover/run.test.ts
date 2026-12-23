// Two guards on this machine: real links, real ports, real visitors; Docker,
// the bucket and Cloudflare are stand-ins. (Who may run what under failures
// is test/failover/guard.test.ts; two real servers are tests/ci/e2e-failover.mjs.)

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { Condition, Records, Stored } from '../../src/failover/bucket.ts';
import type { Box, Docker } from '../../src/failover/docker.ts';
import { Runner } from '../../src/failover/run.ts';
import { failoverStore, type FailoverConfig, type FailoverStore } from '../../src/failover/store.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-failover-'));
const closing: (() => unknown)[] = [];
after(() => {
  closing.forEach((f) => f());
  fs.rmSync(dir, { recursive: true, force: true });
});
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
async function until(what: string, fn: () => unknown, ms = 10_000) {
  for (const end = Date.now() + ms; !(await fn()); await sleep(20))
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
}
// Below the range the system hands out by itself: a port from there could be
// taken by any other program before it is used here.
const given = new Set<number>();
async function freePort() {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    if (given.has(port)) continue;
    const s = net.createServer();
    const free = await new Promise<boolean>((ok) =>
      s.once('error', () => ok(false)).listen(port, '127.0.0.1', () => ok(true)),
    );
    if (!free) continue;
    given.add(port);
    await new Promise((ok) => s.close(ok));
    return port;
  }
}

function bucket(): Records {
  const all = new Map<string, Stored<unknown>>();
  let n = 0;
  return {
    get: async <T>(key: string) => structuredClone(all.get(key) ?? null) as Stored<T> | null,
    async put<T>(key: string, body: T, only: Condition) {
      const cur = all.get(key);
      if ('etag' in only ? cur?.etag !== only.etag : cur) return null;
      const next = { etag: `"${++n}"`, body: structuredClone(body) };
      all.set(key, next);
      return structuredClone(next) as Stored<T>;
    },
  };
}

/** Containers that are HTTP servers on a real port; they answer with where they run. */
class FakeDocker implements Docker {
  boxes = new Map<string, { app: string; port: number; server: http.Server | null; broken?: boolean }>();
  starts: string[] = [];
  keepOpen = false;
  hold: Promise<void> | null = null;
  readonly me: string;
  constructor(me: string) {
    this.me = me;
  }
  create(name: string, app: string, port: number) {
    this.boxes.set(name, { app, port, server: null });
  }
  async list(apps: string[]): Promise<Box[]> {
    return [...this.boxes]
      .filter(([, b]) => apps.includes(b.app))
      .map(([name, b]) => ({ name, app: b.app, running: !!b.server }));
  }
  async start(name: string) {
    this.starts.push(name);
    const b = this.boxes.get(name)!;
    await this.hold;
    const server = http.createServer((_q, res) => {
      res.statusCode = b.broken ? 500 : 200;
      setTimeout(() => res.end(this.me), 20);
    });
    await new Promise<void>((ok, no) => server.once('error', no).listen(b.port, '127.0.0.1', ok));
    b.server = server;
    closing.push(() => server.close());
  }
  async stop(name: string) {
    const b = this.boxes.get(name)!;
    if (this.keepOpen) {
      b.server!.closeIdleConnections = () => {};
      b.server!.close();
      b.server = null;
      return;
    }
    // Finishes what it has, like an app that handles SIGTERM.
    await new Promise((ok) => (b.server ? b.server.close(ok) : ok(null)));
    b.server = null;
  }
  async kill(name: string) {
    this.boxes.get(name)!.server?.closeAllConnections();
    await this.stop(name);
  }
  async pid() {
    return 0;
  }
  async ip() {
    return null;
  }
}

type Server = {
  run: Runner;
  docker: FakeDocker;
  store: FailoverStore;
  port: number;
  dns: string[];
  config: FailoverConfig;
};

async function pair(name: string) {
  const key = randomBytes(32).toString('base64');
  const records = bucket();
  const links = { a: await freePort(), b: await freePort() };
  const make = async (me: 'a' | 'b'): Promise<Server> => {
    const peer = me === 'a' ? 'b' : 'a';
    const port = await freePort();
    const store = failoverStore(path.join(dir, name, me), () => 'boot');
    const config: FailoverConfig = {
      me,
      peer,
      key,
      listen: { host: '127.0.0.1', port: links[me] },
      to: { host: '127.0.0.1', port: links[peer] },
      s3: { endpoint: '', region: '', bucket: '', accessKeyId: '', secretAccessKey: '' },
      dns: null,
      ips: { v4: me, v6: null },
      groups: [
        {
          id: 'g1',
          home: 'a',
          data: false,
          dbs: [],
          apps: [{ slug: 'shop', ports: [port], health: '/' }],
          domains: ['shop.example.com'],
        },
      ],
    };
    store.saveConfig(config);
    store.saveDesired('shop', { container: 'shop-1', port, workers: [], stopped: false, deploy: 1 });
    const docker = new FakeDocker(me);
    docker.create('shop-1', 'shop', port);
    const dns: string[] = [];
    const run = new Runner({
      store,
      docker,
      records,
      now: () => Math.round(performance.now()),
      dns: async (domain, to, dry) => (dry || dns.push(`${domain} -> ${to.v4}`), !dry),
      tickMs: 50,
      healthMs: 1_000,
    });
    closing.push(() => run.close());
    return { run, docker, store, port, dns, config };
  };
  const [a, b] = [await make('a'), await make('b')];
  await a.run.run();
  await b.run.run();
  await until('the first start', () => a.docker.boxes.get('shop-1')!.server);
  return { a, b, records };
}
const get = (port: number) =>
  fetch(`http://127.0.0.1:${port}/`, { headers: { connection: 'close' }, signal: AbortSignal.timeout(20_000) }).then(
    async (r) => `${r.status} ${await r.text()}`,
    (e) => `error ${(e as Error).cause ?? e}`,
  );

test('there and back: visitors at either server get an answer all the time', async () => {
  const { a, b } = await pair('switch');
  assert.equal(await get(a.port), '200 a');
  await until('the way through', async () => (await get(b.port)) === '200 a');
  const answers: Record<string, string[]> = { a: [], b: [] };
  let going = true;
  const visitors = (['a', 'b'] as const).flatMap((at) =>
    [0, 1, 2].map(async () => {
      while (going) {
        answers[at].push(await get({ a, b }[at].port));
        await sleep(10);
      }
    }),
  );
  await sleep(300);
  await a.run.switchTo('g1');
  await until('open on b', () => b.run.status().groups[0].open);
  assert.equal(a.docker.boxes.get('shop-1')!.server, null, 'stopped where it came from');
  await sleep(500);
  assert.equal(await get(a.port), '200 b', 'passed on from the old address');
  assert.equal(await get(b.port), '200 b');
  assert.deepEqual(b.dns, ['shop.example.com -> b'], 'and the address points at the new server');
  await assert.rejects(a.run.switchTo('g1'), /does not run on this server/);
  await b.run.switchTo('g1');
  await until('open on a', () => a.run.status().groups[0].open);
  await sleep(500);
  going = false;
  await Promise.all(visitors);
  // On each server the port changes hands twice (app to guard, guard to app):
  // a connection in just that moment is refused.
  for (const [at, all] of Object.entries(answers)) {
    const wrong = all.filter((x) => !/^200 [ab]$/.test(x));
    assert.ok(all.length > 30 && wrong.length <= 6, `at ${at}: ${wrong.length} of ${all.length}: ${wrong[0]}`);
  }
  assert.equal(await get(b.port), '200 a');
  assert.deepEqual(
    b.run.status().events.map((e) => e.type),
    ['opened', 'address', 'handed-over'],
  );
});

test('it does not become healthy on the other server: back, and nobody was let in', async () => {
  const { a, b } = await pair('broken');
  b.docker.boxes.get('shop-1')!.broken = true;
  await a.run.switchTo('g1');
  const waiting = get(a.port);
  await until('back on a', () => a.run.status().groups[0].open && a.docker.boxes.get('shop-1')!.server);
  assert.equal(b.docker.boxes.get('shop-1')!.server, null);
  assert.equal(await waiting, '200 a', 'a visitor who waited meanwhile');
  assert.ok(b.store.events().some((e) => e.type === 'gave-back'));
  assert.deepEqual(b.dns, []);
});

test('refused before anything stops', async () => {
  const { a, b } = await pair('refused');
  b.docker.boxes.delete('shop-1');
  await until('b notices', () => b.run.status().groups[0].missing.length);
  await assert.rejects(a.run.switchTo('g1'), /shop-1 is missing/);
  assert.equal(a.run.pause('shop', 60_000).allowed, true);
  await assert.rejects(a.run.switchTo('g1'), /being deployed/);
  a.run.pause('shop', 0);
  b.docker.create('shop-1', 'shop', b.port);
  await until('b notices', () => !b.run.status().groups[0].missing.length);
  a.store.saveDesired('shop', { ...a.store.desired('shop')!, deploy: 2 });
  await assert.rejects(a.run.switchTo('g1'), /newest version of shop is not there/);
  b.run.close();
  await assert.rejects(a.run.switchTo('g1'), /does not answer/);
  assert.equal(await get(a.port), '200 a');
  assert.equal(a.docker.starts.length, 1, 'it was never stopped');
});

test('a crashed app is started again; a stopped or paused one is not', async () => {
  const { a, b } = await pair('crash');
  const box = a.docker.boxes.get('shop-1')!;
  await a.docker.kill('shop-1');
  await until('the restart', () => box.server);
  a.run.pause('shop', 60_000);
  await a.docker.kill('shop-1');
  await sleep(1_500);
  assert.equal(box.server, null, 'a deploy is changing it');
  a.store.saveDesired('shop', { ...a.store.desired('shop')!, stopped: true });
  a.run.pause('shop', 0);
  await sleep(500);
  assert.equal(box.server, null, 'the admin stopped it');
  assert.equal(b.run.pause('shop', 60_000).allowed, false, 'nothing may start on the other server');
  assert.equal(b.run.pause('unprotected', 60_000).protected, false);
});

test('a connection that a proxy keeps does not lead to the other server for ever', async () => {
  const { a, b } = await pair('kept');
  await until('the way through', async () => (await get(b.port)) === '200 a');
  const kept = net.connect(b.port, '127.0.0.1');
  const ask = () => kept.write('GET / HTTP/1.1\r\nhost: shop\r\n\r\n');
  let got = '';
  let closed = false;
  kept.on('data', (d) => (got += d)).on('error', () => {});
  kept.on('close', () => (closed = true));
  ask();
  await until('an answer', () => got.includes('200 OK'));
  assert.equal(closed, false);
  a.docker.keepOpen = true; // lost: it never says goodbye
  await a.run.switchTo('g1');
  await until('open on b', () => b.run.status().groups[0].open);
  await until('its end', () => closed, 2_000);
  assert.equal(await get(b.port), '200 b');
});

test('a group that is no longer protected leaves nothing behind', async () => {
  const { b } = await pair('gone');
  await until('the way through', async () => (await get(b.port)) === '200 a');
  b.store.saveConfig({ ...b.config, groups: [] });
  await b.run.reload();
  assert.match(await get(b.port), /ECONNREFUSED/);
  await sleep(200);
  assert.deepEqual(b.run.status().problems, {});
});

test('nothing is handed over while a container is still on its way up', async () => {
  const { a, b } = await pair('late');
  let go = () => {};
  a.docker.hold = new Promise<void>((ok) => (go = ok));
  const before = a.docker.starts.length;
  await a.docker.kill('shop-1');
  await until('the restart began', () => a.docker.starts.length > before);
  const switched = a.run.switchTo('g1');
  await sleep(500);
  assert.equal(b.run.status().groups[0].owner, 'a');
  go();
  await switched;
  assert.equal(a.docker.boxes.get('shop-1')!.server, null);
});

test('lost right after a switch: the copy of its files still counts', async () => {
  const { a, b } = await pair('files');
  for (const s of [a, b]) {
    const data = path.join(dir, 'files', s.config.me, 'data');
    fs.mkdirSync(data, { recursive: true });
    s.store.saveDesired('shop', { ...s.store.desired('shop')!, folders: [{ id: 'data', path: data }] });
  }
  const complete = () => b.run.status().groups[0].files?.complete;
  await until('the copy', complete);
  await a.run.switchTo('g1');
  await until('open on b', () => b.run.status().groups[0].open);
  await b.run.switchTo('g1');
  await until('open on a', () => a.run.status().groups[0].open);
  a.run.close();
  const before = b.run.status().groups[0].epoch;
  await b.run.reload(); // as before a takeover: who owns it?
  const now = b.run.status().groups[0];
  assert.ok(now.owner === 'a' && now.epoch > before, 'a new epoch that b had not seen');
  assert.deepEqual(now.missing, []);
});
