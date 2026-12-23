// The core's part of failover: it follows what the guards did, keeps its
// hands off protected apps and knows when the way back is allowed. The guards
// themselves: apps/agent/src/failover*.test.ts; both together on two real
// servers: tests/ci/e2e-failover.mjs.

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { User } from '../../src/lib/db.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-failover-'));
process.env.HANGAR_DATA = dir;
process.env.HANGAR_PROXY_MODE = 'caddy';
process.env.HANGAR_PANEL_URL = 'https://panel.example.com';
// The agent of this server, as far as a test needs it.
const answers: Record<string, (() => unknown) | undefined> = {};
const asked: string[] = [];
const agent = http.createServer((req, res) => {
  asked.push(`${req.method} ${req.url}`);
  const answer = answers[`${req.method} ${req.url}`];
  res.writeHead(answer ? 200 : 404, { 'content-type': 'application/json' });
  res.end(JSON.stringify(answer?.() ?? {}));
});
process.env.HANGAR_AGENT_SOCKET = path.join(dir, 'agent.sock');
agent.listen(process.env.HANGAR_AGENT_SOCKET);
after(() => {
  agent.closeAllConnections();
  agent.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const { db, kvGet, kvSet } = await import('../../src/lib/db.ts');
const F = await import('../../src/servers/failover.ts');
const { getApp } = await import('../../src/apps/apps.ts');
const { getProject } = await import('../../src/supabase/projects.ts');
const { getService, notInFailover } = await import('../../src/services/services.ts');

db.exec(`
  INSERT INTO users (id, email, password_hash, role) VALUES (1, 'admin@example.com', 'x', 'admin');
  INSERT INTO servers (id, name, token_hash, info) VALUES (7, 'edge', 'x', '{"proxyMode":"caddy"}');
  INSERT INTO apps (id, slug, name, owner_id, repo_url, domain, port_a, port_b) VALUES (1, 'shop', 'Shop', 1, '', 'shop.example.com', 54500, 54501);
  INSERT INTO apps (id, slug, name, owner_id, repo_url, domain, port_a, port_b) VALUES (2, 'blog', 'Blog', 1, '', 'blog.example.com', 54502, 54503);
  INSERT INTO failover_pairs (id, tag, server_a, server_b, host_a, host_b, port, key_enc) VALUES (1, 'ptest', NULL, 7, '192.0.2.1', '192.0.2.2', 7443, 'x');
  INSERT INTO failover_groups (id, tag, pair_id, home) VALUES (1, 'gtest', 1, NULL);
  INSERT INTO failover_members (group_id, kind, slug) VALUES (1, 'app', 'shop');
`);
const pair = F.pairOf(null)!;
const says = (owner: string, epoch: number) =>
  ({ paired: true, guard: { groups: [{ id: 'gtest', owner, epoch, missing: [] }] } }) as never;

test('the registry follows the newest record, and never an older one', () => {
  assert.equal(F.pairOf(7)!.id, pair.id);
  assert.equal(F.follow(pair, [says('ptest-a', 1), null]), false);
  assert.equal(getApp('shop')!.server_id, null);
  // The standby took over; the lost server still says what it knew.
  assert.equal(F.follow(pair, [says('ptest-a', 1), says('ptest-b', 2)]), true);
  assert.equal(getApp('shop')!.server_id, 7);
  // Only the old one answers now.
  assert.equal(F.follow(pair, [says('ptest-a', 1), null]), false);
  assert.equal(getApp('shop')!.server_id, 7);
  // Nobody's: it is being released, the app stays where it is.
  assert.equal(F.follow(pair, [says('-', 3), null]), false);
  assert.equal(getApp('shop')!.server_id, 7);
  assert.equal(F.follow(pair, [says('ptest-a', 4), says('ptest-b', 2)]), true);
  assert.equal(getApp('shop')!.server_id, null);
  const moves = JSON.parse(F.groupOfApp('shop')!.moves) as { to: number | null; planned: boolean }[];
  assert.deepEqual(
    moves.map((m) => [m.to, m.planned]),
    [
      [7, false],
      [null, false],
    ],
  );
});

test('the server it left keeps the address, to pass visitors on', () => {
  assert.deepEqual(JSON.parse(kvGet('failover_certs')!), { 0: ['shop.example.com'], 7: ['shop.example.com'] });
  kvSet('failover_certs', '{}');
});

test('lost right after a deploy: the version that runs there is the live one', () => {
  db.exec(`
    INSERT INTO deployments (id, app_id, trigger, status, image, host_port) VALUES (11, 1, 'manual', 'superseded', 'hangar-app/shop:11', 54500);
    INSERT INTO deployments (id, app_id, trigger, status, image, host_port) VALUES (12, 1, 'manual', 'live', 'hangar-app/shop:12', 54501);
    UPDATE apps SET live_deployment_id = 12, active_port = 54501 WHERE id = 1;
  `);
  const with11 = { ...(says('ptest-b', 5) as object), guard: { groups: [] as object[] } };
  with11.guard.groups = [{ id: 'gtest', owner: 'ptest-b', epoch: 5, missing: [], versions: { shop: 11 } }];
  assert.equal(F.follow(pair, [null, with11 as never]), true);
  const a = getApp('shop')!;
  assert.deepEqual([a.server_id, a.live_deployment_id, a.active_port], [7, 11, 54500]);
  assert.deepEqual(
    db
      .prepare('SELECT status FROM deployments ORDER BY id')
      .all()
      .map((d) => (d as { status: string }).status),
    ['live', 'superseded'],
  );
  assert.equal(F.follow(pair, [says('ptest-a', 6), null]), true);
  kvSet('failover_certs', '{}');
});

test('a protected app is not changed behind the guards’ back', () => {
  assert.throws(() => F.notProtected('shop'), { code: 'FAILOVER_PROTECTED' });
  F.notProtected('blog');
  assert.deepEqual([...F.protectedDomains()], [['shop.example.com', null]]);
});

test('the standby server gets the same address, once it has the certificate', () => {
  const site = (domain: string) => ({ domain, port: 54500 }) as never;
  const main = [site('shop.example.com'), site('blog.example.com')];
  const remote = new Map<number, never[]>();
  F.addStandbySites(main, remote);
  assert.equal(remote.size, 0, 'without a certificate its proxy would ask for one');
  kvSet('failover_certs', JSON.stringify({ 7: ['shop.example.com'] }));
  F.addStandbySites(main, remote);
  assert.deepEqual(remote.get(7), [site('shop.example.com')]);
  assert.equal(main.length, 2);
});

test('people are told once when something is no longer protected, and once when it is again', async () => {
  const { judge } = await import('../../src/servers/failover/alerts.ts');
  const MIN = 60_000;
  const ok = { state: 'ready' as const, problems: ['dns-by-hand'] };
  const gone = { state: 'preparing' as const, problems: ['standby-unreachable'] };
  /** Each step: minutes, what the panel shows, what is said then. */
  const story = (
    ...steps: [number, { state: 'ready' | 'preparing' | 'switching'; problems: string[] }, string | null][]
  ) => {
    let t = {};
    for (const [at, view, want] of steps) {
      const r = judge(t, view, at * MIN);
      assert.equal(Array.isArray(r.say) ? r.say.join() : r.say, want, `minute ${at}`);
      t = JSON.parse(JSON.stringify(r.next));
    }
  };
  story(
    [0, ok, null],
    [1, gone, null],
    [10, gone, null],
    [11, gone, 'standby-unreachable'],
    [90, gone, null],
    [91, ok, 'back'],
    [92, ok, null],
  );
  story([0, ok, null], [1, gone, null], [5, ok, null], [6, gone, null], [15, gone, null]); // counted anew
  // The first copy of a large database takes hours; one that fails is told.
  const copying = { state: 'preparing' as const, problems: [] };
  story(
    [0, copying, null],
    [300, copying, null],
    [301, ok, null],
    [302, copying, null],
    [340, copying, null],
    [347, copying, 'copying'],
  );
  story(
    [0, { ...copying, problems: ['copy-failed'] }, null],
    [10, { ...copying, problems: ['copy-failed'] }, 'copy-failed'],
  );
  // A switch is no trouble, and the end of this one is told by the guard.
  const behind = { state: 'preparing' as const, problems: ['data-behind'] };
  story(
    [0, ok, null],
    [1, behind, null],
    [12, behind, 'data-behind'],
    [13, { ...ok, state: 'switching' }, null],
    [14, ok, null],
  );
  // One that lasts does not hide the next.
  const dns = { ...ok, problems: ['dns-failed'] };
  const both = { ...gone, problems: ['dns-failed', 'standby-unreachable'] };
  story(
    [0, dns, null],
    [10, dns, 'dns-failed'],
    [90, both, null],
    [100, both, 'standby-unreachable'],
    [110, dns, null],
    [111, ok, 'back'],
  );
});

test('what is wrong with a protected app, and what the machine said about it', async () => {
  const { groupView } = await import('../../src/servers/failover/view.ts');
  const { seen, groupOfApp } = await import('../../src/servers/failover/model.ts');
  const g = groupOfApp('shop')!;
  const says = (lease: number, promise: number, problems = {}) => ({
    at: Date.now(),
    error: '',
    goodSince: null,
    status: {
      paired: true,
      guard: {
        health: { lease, promise, peerSilent: 0 },
        problems,
        events: [],
        groups: [{ id: g.tag, epoch: 9, missing: [], versions: {} }],
      },
    } as never,
  });
  const look = (a: ReturnType<typeof says>, b: ReturnType<typeof says>) => {
    seen.set('0', a);
    seen.set('7', b);
    const v = groupView(pair, g);
    return [v.problems.filter((p) => !['dns-by-hand', 'certificates-missing'].includes(p)), v.details];
  };
  assert.deepEqual(look(says(9, 9), says(9, 9)), [[], {}]);
  assert.deepEqual(look(says(9, 200_000), says(9, 9)), [['link-down'], {}]);
  assert.deepEqual(look(says(9, 9), says(90_000, 9, { bucket: 'the storage answered HTTP 503 (write)' })), [
    ['storage-unreachable'],
    { 'storage-unreachable': 'the storage answered HTTP 503 (write)' },
  ]);
  const addresses = 'other.example.com: HTTP 403; shop.example.com: not in a zone';
  assert.deepEqual(look(says(9, 9), says(9, 9, { addresses }))[1], {
    'dns-failed': 'shop.example.com: not in a zone',
  });
  db.prepare('UPDATE failover_groups SET copy = ? WHERE id = ?').run(
    JSON.stringify({
      hash: 'h',
      rehearsed: { of: 'h', at: '2026-05-05T00:00:00Z', error: 'shop-1: exec format error' },
    }),
    g.id,
  );
  const broken = groupOfApp('shop')!;
  assert.ok(groupView(pair, broken).problems.includes('rehearsal-failed'));
  assert.equal(groupView(pair, broken).rehearsedAt, null);
  // Said after ten minutes, with the reason, and on record.
  const { warn } = await import('../../src/servers/failover/alerts.ts');
  const said = () =>
    db.prepare(`SELECT action, target, detail FROM audit WHERE action IN ('failover.lost', 'failover.back')`).all() as {
      action: string;
      target: string;
      detail: string;
    }[];
  warn(pair, 1_000);
  assert.deepEqual(said(), []);
  warn(pair, 700_000);
  warn(pair, 800_000);
  assert.equal(said().length, 1);
  assert.equal(said()[0].target, 'Shop');
  assert.match(said()[0].detail, /cannot be started\. \(shop-1: exec format error\)/);
  db.prepare(`UPDATE failover_groups SET copy = '{}' WHERE id = ?`).run(g.id);
  seen.clear();
});

test('the way back by itself: at night, to a server that is well, and not again and again', () => {
  const now = new Date('2026-05-05T03:30:00Z');
  const lost = (days: number, planned = false) => ({
    at: new Date(now.getTime() - days * 86400_000).toISOString(),
    to: 7,
    planned,
  });
  const g = (way_back: 'button' | 'night', moves: object[] = [lost(1)]) => ({ way_back, moves: JSON.stringify(moves) });
  const well = now.getTime() - 2 * 3600_000;
  assert.equal(F.mayReturn(g('night'), now, well, 3), true);
  assert.equal(F.mayReturn(g('button'), now, well, 3), false);
  for (const hour of [2, 5, 14]) assert.equal(F.mayReturn(g('night'), now, well, hour), false);
  assert.equal(F.mayReturn(g('night'), now, null, 3), false);
  assert.equal(F.mayReturn(g('night'), now, now.getTime() - 10 * 60_000, 3), false);
  assert.equal(F.mayReturn(g('night', [lost(1), lost(2), lost(3)]), now, well, 3), false);
  assert.equal(F.mayReturn(g('night', [lost(1), lost(2), lost(9)]), now, well, 3), true);
  assert.equal(F.mayReturn(g('night', [lost(1), lost(2, true), lost(3)]), now, well, 3), true);
});

test('at night it really goes back: once, and only when all is well', async () => {
  const { seen, groupOfApp } = await import('../../src/servers/failover/model.ts');
  const night = new Date('2026-05-06T03:30:00Z');
  // It belongs on the second server and runs on this one, whose guard is asked to hand it over.
  db.exec(`UPDATE failover_groups SET home = 7, way_back = 'night', moves = '[]' WHERE id = 1`);
  let owner = { owner: 'ptest-a', epoch: 7 };
  const status = (problems = {}) => ({
    paired: true,
    guard: {
      health: { lease: 9, promise: 9, peerSilent: 0 },
      ...{ problems, events: [] },
      groups: [{ id: 'gtest', ...owner, missing: [], versions: {} }],
    },
  });
  answers['GET /failover'] = () => status();
  answers['POST /failover/switch'] = () => ((owner = { owner: 'ptest-b', epoch: 8 }), {});
  const see = (homeGoodSince: number) => {
    seen.set('0', { at: Date.now(), error: '', goodSince: 0, status: status() as never });
    seen.set('7', { at: Date.now(), error: '', goodSince: homeGoodSince, status: status() as never });
  };
  kvSet('failover_certs', JSON.stringify({ 7: ['shop.example.com'] }));
  const switches = () => asked.filter((x) => x.startsWith('POST /failover/switch')).length;
  const H = 3600_000;

  see(night.getTime() - H / 2);
  await F.wayBack(pair, night);
  assert.equal(switches(), 0, 'its server has only been back for half an hour');
  see(night.getTime() - 2 * H);
  await F.wayBack(pair, new Date(night.getTime() + 10 * H));
  assert.equal(switches(), 0, 'not in the afternoon');
  db.exec(`UPDATE failover_groups SET copy = '{"hash":"h","error":"no space left"}' WHERE id = 1`);
  await F.wayBack(pair, night);
  assert.equal(switches(), 0, 'not to a copy that failed');
  db.exec(`UPDATE failover_groups SET copy = '{}' WHERE id = 1`);
  await F.wayBack(pair, night);
  assert.equal(switches(), 1);
  assert.equal(getApp('shop')!.server_id, 7);
  assert.equal(JSON.parse(groupOfApp('shop')!.moves).at(-1).planned, true);
  await F.wayBack(pair, night);
  assert.equal(switches(), 1, 'it is at home');
  // Tried once a night: whatever sent it away again is still there.
  db.exec(`UPDATE apps SET server_id = NULL WHERE id = 1`);
  await F.wayBack(pair, night);
  assert.equal(switches(), 1);
  db.exec(`UPDATE failover_groups SET home = NULL, way_back = 'button', moves = '[]' WHERE id = 1`);
  seen.clear();
});

test('an app with a database: everything that uses it moves together', async () => {
  db.exec(`
    INSERT INTO services (id, slug, name, template, owner_id, port, status) VALUES (1, 'orders', 'Orders', 'postgres', 1, 54600, 'running');
    INSERT INTO services (id, slug, name, template, owner_id, port, status) VALUES (2, 'cache', 'Cache', 'redis', 1, 54601, 'running');
    INSERT INTO deployments (id, app_id, trigger, status, image, host_port) VALUES (21, 2, 'manual', 'live', 'hangar-app/blog:21', 54502);
    UPDATE apps SET services = '["orders"]', live_deployment_id = 21, status = 'live' WHERE id = 2;
    INSERT INTO apps (id, slug, name, owner_id, repo_url, domain, port_a, port_b, services) VALUES (3, 'admin', 'Admin', 1, '', 'admin.example.com', 54504, 54505, '["orders"]');
  `);
  const view = () => F.failoverView({ kind: 'app', x: getApp('blog')! });
  assert.deepEqual(view().together, ['Orders', 'Admin']);
  assert.deepEqual(view().obstacle, { code: 'FAILOVER_OTHER_APP', params: { app: 'Admin' } }, 'it was never deployed');
  db.exec(`UPDATE apps SET services = '[]' WHERE id = 3`);
  assert.equal(view().obstacle, null);
  db.exec(`UPDATE services SET public = 1 WHERE id = 1`);
  assert.equal(view().obstacle!.code, 'FAILOVER_SERVICE_PUBLIC');
  db.exec(`UPDATE services SET public = 0 WHERE id = 1; UPDATE apps SET services = '["orders","cache"]' WHERE id = 2`);
  assert.equal(view().obstacle, null, 'Redis can be copied');
  db.exec(`UPDATE services SET template = 'mongodb' WHERE id = 2`);
  assert.deepEqual(view().obstacle, { code: 'FAILOVER_SERVICE_KIND', params: { service: 'Cache' } });
  db.exec(`
    UPDATE apps SET services = '["orders"]' WHERE id = 2;
    INSERT INTO failover_groups (id, tag, pair_id, home) VALUES (2, 'gdata', 1, NULL);
    INSERT INTO failover_members (group_id, kind, slug) VALUES (2, 'app', 'blog'), (2, 'service', 'orders');
  `);
  assert.throws(() => notInFailover(getService('orders')!), { code: 'FAILOVER_SERVICE_PROTECTED' });
  notInFailover(getService('cache')!);
  // Its owner is told about their own app, not about what somebody else has beside it.
  db.exec(`
    INSERT INTO users (id, email, password_hash, role) VALUES (9, 'member@example.com', 'x', 'member');
    UPDATE apps SET owner_id = 9 WHERE slug = 'blog';
  `);
  const blog = { kind: 'app' as const, x: getApp('blog')! };
  const { copy } = db.prepare("SELECT copy FROM failover_groups WHERE tag = 'gdata'").get() as { copy: string };
  const setCopy = (x: string) => db.prepare("UPDATE failover_groups SET copy = ? WHERE tag = 'gdata'").run(x);
  setCopy(JSON.stringify({ error: 'as it said' }));
  const card = async (id: number, role: string) => (await F.failoverCard({ id, role } as User, blog)).group!;
  const [all, own] = [await card(1, 'admin'), await card(9, 'member')];
  assert.deepEqual(
    all.services.map((x) => x.slug),
    ['orders'],
  );
  assert.equal(all.details['copy-failed'], 'as it said');
  assert.deepEqual([own.apps.map((x) => x.slug), own.services, own.behind, own.details], [['blog'], [], [], {}]);
  assert.ok(own.problems.includes('copy-failed'), 'but that there is a problem');
  db.exec("UPDATE apps SET owner_id = 1 WHERE slug = 'blog'");
  setCopy(copy);
  const moved = { paired: true, guard: { groups: [{ id: 'gdata', owner: 'ptest-b', epoch: 2, missing: [] }] } };
  assert.equal(F.follow(pair, [null, moved as never]), true);
  assert.deepEqual([getApp('blog')!.server_id, getService('orders')!.server_id], [7, 7]);
});

test('a service with an address of its own, without any app', async () => {
  db.exec(`
    INSERT INTO services (id, slug, name, template, owner_id, domain, port, status) VALUES (4, 'site', 'Site', 'wordpress', 1, 'site.example.com', 54610, 'running');
    INSERT INTO services (id, slug, name, template, owner_id, domain, port, status) VALUES (5, 'stats', 'Stats', 'plausible', 1, 'stats.example.com', 54611, 'running');
    INSERT INTO resource_redirects (domain, service_id) VALUES ('www.site.example.com', 4);
  `);
  const site = { kind: 'service' as const, x: getService('site')! };
  assert.deepEqual(F.failoverView(site).together, []);
  assert.equal(F.failoverView(site).obstacle, null);
  assert.equal(F.failoverView({ kind: 'service', x: getService('stats')! }).obstacle!.code, 'FAILOVER_SERVICE_KIND');
  const admin = { id: 1, role: 'admin' } as User;
  assert.deepEqual((await F.failoverCard(admin, site)).folders, ['Site']);
  db.exec(`
    INSERT INTO failover_groups (id, tag, pair_id, home) VALUES (5, 'gsite', 1, NULL);
    INSERT INTO failover_members (group_id, kind, slug) VALUES (5, 'service', 'site');
  `);
  assert.ok(['site.example.com', 'www.site.example.com'].every((d) => F.protectedDomains().get(d) === null));
  const moved = { paired: true, guard: { groups: [{ id: 'gsite', owner: 'ptest-b', epoch: 2, missing: [] }] } };
  assert.equal(F.follow(pair, [null, moved as never]), true);
  assert.equal(getService('site')!.server_id, 7);
  assert.equal(F.protectedDomains().get('www.site.example.com'), 7);
  const g = F.failoverView({ kind: 'service', x: getService('site')! }).group!;
  assert.deepEqual([g.services.map((s) => s.name), g.apps, g.atHome], [['Site'], [], false]);
});

test('a Supabase project: with every app on its server that uses it', () => {
  db.exec(`
    DELETE FROM failover_groups WHERE id = 2;
    DELETE FROM failover_members WHERE group_id = 2;
    INSERT INTO projects (id, slug, name, domain, gw_port, owner_id, status) VALUES (1, 'base', 'Base', 'base.example.com', 54700, 1, 'running');
    INSERT INTO project_domains (domain, project_id) VALUES ('api.example.com', 1);
    UPDATE apps SET server_id = NULL, services = '[]', supabase_project = 'base' WHERE id = 2;
    UPDATE apps SET server_id = 7, supabase_project = 'base' WHERE id = 3;
  `);
  const project = () => ({ kind: 'project' as const, x: getProject('base')! });
  assert.deepEqual(F.failoverView(project()).together, ['Blog'], 'the one on another server stays there');
  assert.deepEqual(F.failoverView({ kind: 'app', x: getApp('blog')! }).together, ['Base']);
  assert.equal(F.failoverView(project()).obstacle, null);
  db.exec(`UPDATE projects SET status = 'stopped' WHERE id = 1`);
  assert.equal(F.failoverView(project()).obstacle!.code, 'FAILOVER_SERVICE_NOT_RUNNING');
  F.projectNotProtected(getProject('base')!);
  db.exec(`
    UPDATE projects SET status = 'running' WHERE id = 1;
    INSERT INTO failover_groups (id, tag, pair_id, home) VALUES (3, 'gproj', 1, NULL);
    INSERT INTO failover_members (group_id, kind, slug) VALUES (3, 'project', 'base');
  `);
  assert.throws(() => F.projectNotProtected(getProject('base')!), { code: 'FAILOVER_PROTECTED' });
  for (const d of ['base.example.com', 'api.example.com']) assert.equal(F.protectedDomains().get(d), null, d);
  kvSet('failover_certs', JSON.stringify({ 7: ['base.example.com'] }));
  const site = { domain: 'base.example.com', port: 54700 } as never;
  const remote = new Map<number, never[]>();
  F.addStandbySites([site], remote);
  assert.deepEqual(remote.get(7), [site]);
  const moved = { paired: true, guard: { groups: [{ id: 'gproj', owner: 'ptest-b', epoch: 2, missing: [] }] } };
  assert.equal(F.follow(pair, [null, moved as never]), true);
  assert.equal(getProject('base')!.server_id, 7);
  assert.equal(F.protectedDomains().get('api.example.com'), 7);
});

test('the panel: it knows itself where it runs, and moves on record only when it has moved', async () => {
  db.exec(`
    DELETE FROM failover_groups WHERE id > 1;
    DELETE FROM failover_members WHERE group_id > 1;
  `);
  const { config } = await import('../../src/lib/config.ts');
  assert.equal(F.failoverView(F.panel()).obstacle, null);
  db.exec(`
    INSERT INTO failover_groups (id, tag, pair_id, home) VALUES (6, 'gcore', 1, NULL);
    INSERT INTO failover_members (group_id, kind, slug) VALUES (6, 'panel', 'core');
  `);
  assert.equal(F.protectedDomains().get('panel.example.com'), null);
  const core = (owner: string, epoch: number) =>
    ({ paired: true, guard: { groups: [{ id: 'gcore', owner, epoch, missing: [] }] } }) as never;
  const view = () => F.failoverView(F.panel()).group!;
  const moves = () => view().moves.map((m) => [m.to, m.planned]);
  // The same registry, opened on the other server after the main one was lost.
  config.coreOn = 7;
  try {
    assert.equal(F.follow(pair, [null, core('ptest-b', 2)]), true);
    assert.deepEqual([view().panel, view().server, view().atHome], [true, 'edge', false]);
    assert.deepEqual(moves(), [['edge', false]]);
    assert.equal(F.follow(pair, [null, core('ptest-b', 2)]), false);
    const site = { domain: 'panel.example.com', kind: 'panel', port: 54000 } as never;
    kvSet('failover_certs', JSON.stringify({ 0: ['panel.example.com'] }));
    const main: never[] = [];
    F.addStandbySites(main, new Map([[7, [site]]]));
    assert.deepEqual(main, [site], 'the main server passes visitors on');
    // Asked for: written down before it was stopped.
    kvSet('failover_panel_switch', '2');
  } finally {
    config.coreOn = 0;
  }
  assert.equal(F.follow(pair, [core('ptest-a', 4), core('ptest-b', 2)]), true);
  assert.deepEqual(moves(), [
    [view().server, true],
    ['edge', false],
  ]);
  assert.equal(view().atHome, true);
  kvSet('failover_certs', '{}');
});

test('the main server connects to a core that runs elsewhere, with a token of its own', async () => {
  const nodes = await import('../../src/servers/nodes.ts');
  const { config } = await import('../../src/lib/config.ts');
  const token = nodes.newMainToken();
  assert.match(token, /^hgn_[A-Za-z0-9_-]{43}$/);
  assert.equal(nodes.isMainToken(token), false, 'of no use while the core runs at home');
  assert.deepEqual([nodes.isOnline(null), nodes.isOnline(7)], [true, false]);
  config.coreOn = 7;
  try {
    assert.equal(nodes.isMainToken(token), true);
    for (const x of ['', 'hgn_x', `${token}x`]) assert.equal(nodes.isMainToken(x), false);
    assert.equal(nodes.serverForToken(token), undefined);
    assert.deepEqual([nodes.isOnline(null), nodes.isOnline(7)], [false, true]);
    assert.throws(() => nodes.notAway(), { code: 'FAILOVER_PANEL_AWAY' });
    await assert.rejects(nodes.agentOn(null, 'GET', '/x'));
  } finally {
    config.coreOn = 0;
  }
  nodes.notAway();
});

test('the tools for AI clients take what they say they take', async () => {
  const { appTools } = await import('../../src/mcp/apps.ts');
  const { supabaseTools } = await import('../../src/mcp/supabase.ts');
  const user = db.prepare("SELECT * FROM users WHERE role = 'admin'").get();
  const ctx = { user, onlyProject: null, readOnly: true } as never;
  const values: Record<string, string> = { app: 'blog', project: 'base', action: 'status' };
  for (const name of ['app_failover', 'supabase_failover']) {
    const tool = [...appTools(), ...supabaseTools()].find((x) => x.name === name)!;
    const args = Object.fromEntries(Object.keys(tool.input.properties).map((k) => [k, values[k]]));
    assert.ok(
      tool.input.required!.every((k) => values[k]),
      name,
    );
    assert.equal(((await tool.run(args, ctx)) as { paired: boolean }).paired, true);
    await assert.rejects(tool.run({ ...args, action: 'protect' }, ctx), { code: 'MCP_FAILOVER_READ_ONLY' });
  }
});
