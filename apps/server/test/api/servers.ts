// Joined servers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { call, waitFor, waitApp, mcp } from './harness.ts';
import { member, admin } from './sign-in.ts';
import {
  CORE_PORT,
  GITHUB_PORT,
  PANEL,
  tgMessages,
  proxySyncs,
  dir,
  hangarBackups,
  fake,
  drillCalls,
  keptForgets,
  serverEnvAsks,
} from './state.ts';

test('servers: join over a WebSocket, answer requests, update, remove', async () => {
  assert.equal((await call('/api/servers', { method: 'POST', cookie: member, body: { name: 'x' } })).status, 403);
  assert.equal((await call('/api/servers', { method: 'POST', cookie: admin, body: { name: 'Bad Name' } })).status, 400);
  const add = await call('/api/servers', { method: 'POST', cookie: admin, body: { name: 'node-2' } });
  assert.equal(add.status, 200, add.text);
  const token: string = add.json.token;
  assert.match(
    add.json.command,
    /^curl -fsSL https:\/\/panel\.example\.com\/api\/nodes\/install\.sh \| sudo sh -s -- hgn_[\w-]{43}$/,
  );
  assert.equal((await call('/api/servers', { method: 'POST', cookie: admin, body: { name: 'node-2' } })).status, 409);

  // The script is public; the source needs the server's token.
  const base = `http://127.0.0.1:${CORE_PORT}/api/nodes`;
  const H = { 'x-forwarded-host': 'panel.example.com' };
  const script = await (await fetch(`${base}/install.sh`, { headers: H })).text();
  assert.match(script, /HANGAR_ROLE=node/);
  assert.match(script, /PANEL='https:\/\/panel\.example\.com'/);
  assert.equal((await fetch(`${base}/source.tgz`, { headers: H })).status, 401);
  assert.equal(
    (await fetch(`${base}/source.tgz`, { headers: { ...H, authorization: 'Bearer hgn_' + 'x'.repeat(43) } })).status,
    401,
  );
  const src = await fetch(`${base}/source.tgz`, { headers: { ...H, authorization: `Bearer ${token}` } });
  assert.equal(src.status, 200);
  assert.equal(src.headers.get('x-hangar-commit'), 'c'.repeat(40));
  assert.equal(await src.text(), 'tgz-bytes');

  const wsUrl = `ws://127.0.0.1:${CORE_PORT}/api/nodes/connect`;
  const closed = (ws: WebSocket) => new Promise<number>((r) => ws.addEventListener('close', (e) => r(e.code)));
  // A wrong token is refused.
  const bad = new WebSocket(wsUrl);
  bad.onopen = () => bad.send(JSON.stringify({ t: 'hello', token: 'hgn_' + 'y'.repeat(43) }));
  assert.equal(await closed(bad), 4401);

  // The node: answers the panel's requests like an agent.
  const seen: string[] = [];
  const bodies = new Map<string, any>();
  const probeOk = true;
  // A new, empty machine joined in place of a lost one.
  let freshNode = false;
  // The site lists its proxy got (`at`: the index in `seen`), and a look at
  // each request as it arrives.
  const nodeSites: { at: number; domains: string[] }[] = [];
  let onNodeReq: ((call: string) => void) | null = null;
  // Its proxy's confirmation that addresses are gone (nginx reloads after
  // the sync returns): the domains asked about, held back until released,
  // or failed as when the reload fails.
  const withdrawnAsks: string[][] = [];
  let withdrawHold: Promise<void> | null = null;
  let withdrawFails = '';
  const join = (tk = token) => {
    const ws = new WebSocket(wsUrl);
    const welcome = new Promise<string>((r) => {
      ws.onmessage = (ev) => {
        const m = JSON.parse(String(ev.data));
        if (m.t === 'welcome') r(m.name);
        if (m.t !== 'req') return;
        seen.push(`${m.method} ${m.path}`);
        if (m.body !== undefined) bodies.set(`${m.method} ${m.path}`, m.body);
        if (m.method === 'PUT' && m.path === '/proxy/sites')
          nodeSites.push({ at: seen.length - 1, domains: m.body.sites.map((x: { domain: string }) => x.domain) });
        onNodeReq?.(`${m.method} ${m.path}`);
        if (/^\/apps\/[^/]+\/folders$/.test(m.path))
          return ws.send(JSON.stringify({ t: 'res', id: m.id, status: 200, body: { folders: [] } }));
        if (m.path === '/proxy/withdrawn') {
          withdrawnAsks.push(m.body.domains);
          const reply = (status: number, body: unknown) =>
            ws.send(JSON.stringify({ t: 'res', id: m.id, status, body }));
          if (withdrawFails) return reply(500, { error: withdrawFails });
          if (withdrawHold) return void withdrawHold.then(() => reply(200, { confirmed: true }));
          return reply(200, { confirmed: true });
        }
        const host = {
          cpuPercent: 3,
          cpus: 2,
          memTotal: 4e9,
          memUsed: 2e9,
          memAvailable: 2e9,
          swapTotal: 0,
          swapUsed: 0,
          diskTotal: 8e10,
          diskUsed: 1e10,
          diskFree: 7e10,
          load: [0, 0, 0],
          uptimeSeconds: 9,
        };
        const body: any = m.path.endsWith('/pitr/restore')
          ? // Its report quotes a database log line with a (synthetic) password.
            {
              slug: m.body.target,
              recoveredTo: m.body.time ?? '2026-12-12T10:00:00.000Z',
              report: ['base backup 2026-12-12', 'db log: connection "password=SYNTH-LOWER-SECRET-9"'],
            }
          : m.path === '/system/host'
            ? host
            : m.path === '/system'
              ? { host, groups: [{ type: 'other', name: 'patio', memBytes: 1e8, cpu: 1, containers: 1 }] }
              : m.path === '/hangar/node-update'
                ? { started: true }
                : m.path.startsWith('/ports/')
                  ? { free: true }
                  : m.path === '/stats'
                    ? { 'app:farapp': { memBytes: 5e7, cpu: 1, services: {} } }
                    : m.path === '/services'
                      ? { services: freshNode ? [] : ['farsvc'] }
                      : m.path === '/projects'
                        ? { projects: freshNode ? [] : ['farproj'] }
                        : m.path === '/containers' || (m.method === 'GET' && m.path === '/services/farsvc')
                          ? { containers: [] }
                          : m.path === '/maintenance/cleanup'
                            ? { freed: 1024, report: [], at: new Date().toISOString() }
                            : m.path === '/uptime/probe'
                              ? probeOk
                                ? { ok: true, ms: 12, code: 200, error: '' }
                                : { ok: false, ms: 15000, code: null, error: 'No answer within 15 s' }
                              : // Its env files (a stray slug too: the core keeps only what it asked for).
                                m.path === '/backup/env-files'
                                ? {
                                    apps: { farapp: 'A=1\n', stray: 'X=9\n' },
                                    services: { farsvc: 'REDIS_PASSWORD=pw\n' },
                                  }
                                : m.path === '/restore/env-files'
                                  ? { apps: { farapp: 'written' }, services: { farsvc: 'staged' } }
                                  : // Upload apps' code: encrypted to the bucket by the server itself, and put back when it is rebuilt.
                                    m.path === '/backup/app-sources'
                                    ? {
                                        uploaded: { farapp: 4321 },
                                        missing: [],
                                        skipped: {},
                                        failed: {},
                                        limit: 300 * 1024 * 1024,
                                      }
                                    : m.path === '/restore/app-sources'
                                      ? {
                                          written: Object.fromEntries(
                                            Object.entries(m.body.sources).map(([k, v]) => [k, (v as string[])[0]]),
                                          ),
                                          present: [],
                                          failed: {},
                                        }
                                      : // Restore drill: its own part (the service that lives there).
                                        m.path === '/drill/preflight'
                                        ? {
                                            ok: true,
                                            free: 7e10,
                                            total: 8e10,
                                            needed: 1e9,
                                            reserve: 4e9,
                                            busy: false,
                                            docker: true,
                                            images: ['redis:8-alpine'],
                                            missingImages: ['redis:8-alpine'],
                                          }
                                        : m.path === '/drill/item'
                                          ? {
                                              level: 'ok',
                                              checks: [
                                                {
                                                  name: 'dump.rdb',
                                                  level: 'ok',
                                                  detail: 'loaded into a temporary Redis',
                                                },
                                              ],
                                              durations: { downloadMs: 10, decryptMs: 5, restoreMs: 20 },
                                              bytes: 100,
                                              backupAt: null,
                                              live: m.body.item.live,
                                            }
                                          : {};
        ws.send(JSON.stringify({ t: 'res', id: m.id, status: 200, body }));
      };
    });
    ws.onopen = () =>
      ws.send(
        JSON.stringify({
          t: 'hello',
          token: tk,
          info: {
            hostname: 'host-2',
            arch: 'x64',
            cpus: 2,
            memTotal: 4e9,
            commit: 'old',
            version: '0.1.0',
            proxyMode: 'nginx',
            ipv4: '198.51.100.9',
            ipv6: null,
            evil: 'x'.repeat(9999),
          },
        }),
      );
    return { ws, welcome };
  };
  let { ws, welcome } = join();
  assert.equal(await welcome, 'node-2');
  // The server learns where alerts go (it watches the main server on its own).
  await waitFor(() => bodies.has('PUT /alerts/settings'));
  // Uptime: every server checks; down only when none reaches it, partial when some do.
  const um = await call('/api/uptime', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Multi', url: `http://127.0.0.1:${GITHUB_PORT}/ok`, interval: 60 },
  });
  assert.ok(um.status < 300, um.text);
  await waitFor(
    async () =>
      ((await call('/api/uptime', { cookie: admin })).json.monitors.find((x: { name: string }) => x.name === 'Multi')
        ?.locations?.length ?? 0) === 2,
  );
  const mm = (await call('/api/uptime', { cookie: admin })).json.monitors.find(
    (x: { name: string }) => x.name === 'Multi',
  );
  assert.equal(mm.state, 'up');
  assert.deepEqual(
    mm.locations.map((l: { server: string; ok: boolean }) => [l.server, l.ok]),
    [
      ['Main server', true],
      ['node-2', true],
    ],
  );
  assert.ok(seen.includes('POST /uptime/probe'));
  await waitFor(
    () => (bodies.get('PUT /alerts/settings')?.monitors ?? []).some((x: { name: string }) => x.name === 'Multi'),
    5000,
  );
  await call(`/api/uptime/${um.json.monitor?.id ?? mm.id}`, { method: 'DELETE', cookie: admin });
  const alerts = bodies.get('PUT /alerts/settings');
  const tgId = (await call('/api/notifications', { cookie: admin })).json.channels.find(
    (c: any) => c.type === 'telegram',
  ).id;
  assert.deepEqual(alerts.channels, [
    {
      type: 'telegram',
      token: '123456:ABCdefGHIjklMNOpqrSTUvwxYZ0123456789',
      chatId: '4242',
      id: tgId,
      name: 'Ops',
      events: ['servers', 'down'],
    },
  ]);
  // The older shape too (an agent not yet updated).
  assert.deepEqual(alerts.telegram, { token: '123456:ABCdefGHIjklMNOpqrSTUvwxYZ0123456789', chatId: '4242' });
  assert.equal(alerts.enabled, true);
  assert.equal(alerts.self, 'node-2');
  assert.equal(alerts.panelUrl, PANEL);
  assert.equal(alerts.mainName, 'panel.example.com');
  // ... and again when the channels change: other types go too (not e-mail,
  // not a channel without "servers"/"down", not one switched off).
  bodies.delete('PUT /alerts/settings');
  const extra: number[] = [];
  for (const body of [
    {
      type: 'ntfy',
      name: 'Telefon',
      config: { server: `http://127.0.0.1:${GITHUB_PORT}/hooks/ntfy`, topic: 'ops' },
      events: ['servers'],
    },
    { type: 'webhook', name: 'Quota', config: { url: `http://127.0.0.1:${GITHUB_PORT}/hooks/q` }, events: ['quota'] },
    { type: 'email', name: 'Team', config: { to: 'ops@example.com' }, events: ['servers'] },
    {
      type: 'discord',
      name: 'Disabled',
      config: { url: `http://127.0.0.1:${GITHUB_PORT}/hooks/discord/api/webhooks/1/x` },
      events: ['servers'],
      enabled: false,
    },
  ]) {
    const r = await call('/api/notifications/channels', { method: 'POST', cookie: admin, body });
    assert.equal(r.status, 200, r.text);
    extra.push(r.json.channel.id);
  }
  await waitFor(() => (bodies.get('PUT /alerts/settings')?.channels ?? []).length === 2);
  assert.deepEqual(bodies.get('PUT /alerts/settings').channels[1], {
    type: 'ntfy',
    server: `http://127.0.0.1:${GITHUB_PORT}/hooks/ntfy`,
    topic: 'ops',
    id: extra[0],
    name: 'Telefon',
    events: ['servers'],
  });
  for (const id of extra) await call(`/api/notifications/channels/${id}`, { method: 'DELETE', cookie: admin });
  const evs = (await call('/api/notifications', { cookie: admin })).json.events.map((e: any) => e.key);
  await call(`/api/notifications/channels/${tgId}`, {
    method: 'PUT',
    cookie: admin,
    body: { events: evs.filter((k: string) => k !== 'servers' && k !== 'down' && k !== 'deploy_failed') },
  });
  await waitFor(
    () =>
      bodies.get('PUT /alerts/settings')?.enabled === false && bodies.get('PUT /alerts/settings').channels.length === 0,
  );
  await call(`/api/notifications/channels/${tgId}`, {
    method: 'PUT',
    cookie: admin,
    body: { events: evs.filter((k: string) => k !== 'deploy_failed') },
  });
  await waitFor(() => bodies.get('PUT /alerts/settings')?.enabled === true);

  // The main server watches it: a quick reconnect (its own update) is quiet,
  // a longer outage is reported once, and so is the way back.
  const tgBefore = tgMessages.length;
  ws.close();
  ({ ws, welcome } = join());
  await welcome;
  await new Promise((r) => setTimeout(r, 3500));
  assert.equal(
    tgMessages.slice(tgBefore).filter((m) => /node-2/.test(m.text)).length,
    0,
    'quick reconnect is not reported',
  );
  ws.close();
  await waitFor(() => tgMessages.slice(tgBefore).some((m) => /Server unreachable: node-2/.test(m.text)));
  const lost = tgMessages.slice(tgBefore).find((m) => /Server unreachable: node-2/.test(m.text))!;
  assert.match(lost.text, /Not connected to the panel for /);
  assert.match(lost.text, /198\.51\.100\.9|127\.0\.0\.1/);
  ({ ws, welcome } = join());
  await welcome;
  await waitFor(() => tgMessages.slice(tgBefore).some((m) => /node-2 is connected to the panel again/.test(m.text)));
  assert.equal(tgMessages.slice(tgBefore).filter((m) => /node-2/.test(m.text)).length, 2, 'one message each way');
  const list = (await call('/api/servers', { cookie: admin })).json;
  assert.ok(list.main.host, 'the main server is listed with its metrics');
  const s = list.servers.find((x: { name: string }) => x.name === 'node-2');
  assert.equal(s.online, true);
  assert.equal(s.info.arch, 'x64');
  assert.equal(s.info.evil, undefined);
  assert.equal(s.host.cpus, 2);
  assert.equal(s.upToDate, false);
  assert.ok(seen.includes('GET /system/host'));
  assert.equal((await call('/api/servers', { cookie: member })).status, 403);

  const up = await call(`/api/servers/${s.id}/update`, { method: 'POST', cookie: admin });
  assert.equal(up.status, 200, up.text);
  assert.ok(seen.includes('POST /hangar/node-update'));

  // Placement: an app and a service on the joined server; their calls go there.
  assert.deepEqual(
    (await call('/api/servers/choices', { cookie: member })).json.servers.map((x: { name: string }) => x.name),
    ['node-2'],
  );
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: admin,
        body: { name: 'Far', slug: 'farapp', domain: 'far.example.com', server: 'nope' },
      })
    ).status,
    400,
  );
  const fa = await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Far', slug: 'farapp', domain: 'far.example.com', server: 'node-2' },
  });
  assert.equal(fa.status, 201, fa.text);
  assert.equal(fa.json.app.serverName, 'node-2');
  assert.ok(
    seen.some((x) => x.startsWith('GET /ports/')),
    'ports are checked on that server',
  );
  seen.length = 0;
  assert.equal(
    (await call('/api/apps/farapp/env', { method: 'PUT', cookie: admin, body: { values: { A: '1' } } })).status,
    200,
  );
  assert.ok(seen.includes('PUT /apps/farapp/env'), seen.join(','));
  // Path routes only on the same server: refused for a domain served elsewhere,
  // and switched off (and not sent to either server) when the owner moves.
  await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Near site', slug: 'nearsite', repoUrl: 'acme/static-site', domain: 'nearsite.example.com' },
  });
  await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Near API', slug: 'nearapi', repoUrl: 'acme/web', domain: 'nearapi.example.com' },
  });
  await waitApp('nearsite', admin, (j) => j.app.status === 'live');
  await waitApp('nearapi', admin, (j) => j.app.status === 'live');
  const farRoute = await call('/api/apps/nearapi/routes', {
    method: 'PUT',
    cookie: admin,
    body: { routes: [{ domain: 'far.example.com', pathPrefix: '/api/' }] },
  });
  assert.equal(farRoute.status, 400);
  assert.equal(farRoute.json.code, 'ROUTE_OWNER_OTHER_SERVER');
  assert.equal(
    (
      await call('/api/apps/nearapi/routes', {
        method: 'PUT',
        cookie: admin,
        body: { routes: [{ domain: 'nearsite.example.com', pathPrefix: '/api/' }] },
      })
    ).status,
    200,
  );
  assert.equal(proxySyncs.at(-1)!.find((x: any) => x.domain === 'nearsite.example.com').routes.length, 1);
  const wdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  wdb.exec('PRAGMA busy_timeout = 5000');
  wdb.prepare('UPDATE apps SET server_id = ? WHERE slug = ?').run(s.id, 'nearsite');
  bodies.delete('PUT /proxy/sites');
  assert.equal(
    (await call('/api/apps/nearapi', { method: 'PATCH', cookie: admin, body: { proxyTimeout: 600 } })).status,
    200,
  );
  const moved = (await call('/api/apps/nearapi/routes', { cookie: admin })).json.routes[0];
  assert.equal(moved.state, 'other_server');
  assert.match(moved.message, /is on another server/);
  await waitFor(() => bodies.has('PUT /proxy/sites'));
  const there = bodies.get('PUT /proxy/sites').sites.find((x: any) => x.domain === 'nearsite.example.com');
  assert.ok(there, 'the owner is served by its new server');
  assert.equal(there.routes, undefined, 'without the route of an app on another server');
  assert.equal(
    proxySyncs.at(-1)!.find((x: any) => x.domain === 'nearsite.example.com'),
    undefined,
  );
  wdb.prepare('UPDATE apps SET server_id = NULL WHERE slug = ?').run('nearsite');
  wdb.close();
  assert.equal(
    (await call('/api/apps/nearapi', { method: 'PATCH', cookie: admin, body: { proxyTimeout: null } })).status,
    200,
  );
  assert.equal((await call('/api/apps/nearapi/routes', { cookie: admin })).json.routes[0].state, 'ok');
  for (const x of ['nearapi', 'nearsite'])
    assert.equal((await call(`/api/apps/${x}`, { method: 'DELETE', cookie: admin, body: { confirm: x } })).status, 200);
  const fs1 = await call('/api/services', {
    method: 'POST',
    cookie: admin,
    body: { template: 'redis', slug: 'farsvc', server: 'node-2' },
  });
  assert.ok(fs1.status < 300, fs1.text);
  await waitFor(() => seen.includes('POST /services/farsvc'));
  // The registry backup takes the joined server's env files too: asked for
  // exactly its slugs, passed to the main agent for the same tarball.
  const hangarRun = async () => {
    const n = hangarBackups.length;
    assert.equal((await call('/api/backups/run-nightly', { method: 'POST', cookie: admin })).status, 202);
    await waitFor(() => hangarBackups.length > n, 20_000);
    let last: any;
    await waitFor(async () => {
      const g = (await call('/api/backup-settings', { cookie: admin })).json;
      last = g.hangar;
      return !g.running && last?.status !== 'running';
    }, 20_000);
    return { body: hangarBackups.at(-1), row: last };
  };
  fake.backupConfigured = true;
  const online = await hangarRun();
  assert.deepEqual(bodies.get('POST /backup/env-files'), { apps: ['farapp'], services: ['farsvc'] });
  assert.deepEqual(online.body.servers, [
    { name: 'node-2', apps: { farapp: 'A=1\n' }, services: { farsvc: 'REDIS_PASSWORD=pw\n' } },
  ]);
  // farapp is an upload app (no Git repo): the server uploads its code
  // itself, under the prefix the core then gives the main agent.
  assert.match(online.body.prefix, /^_hangar\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/);
  assert.deepEqual(bodies.get('POST /backup/app-sources'), {
    apps: ['farapp'],
    prefix: online.body.prefix,
    server: 'node-2',
  });
  assert.deepEqual(online.body.sources, { 'node-2': ['farapp'] });
  assert.equal(online.row.status, 'ok');
  assert.equal(online.row.message, '');
  // Restore drill: the joined server opens its own service's backup and
  // compares it with the live one there.
  const xdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  xdb
    .prepare(
      `INSERT INTO backups (project_slug, prefix, status, trigger, bytes) VALUES ('svc:farsvc', '_services/farsvc/2026-12-10/003000Z', 'ok', 'nightly', 100)`,
    )
    .run();
  xdb.close();
  fake.backupConfigured = true;
  const drillRun = async () => {
    const r = await call('/api/restore-drill/run', {
      method: 'POST',
      cookie: admin,
      body: { identity: 'AGE-SECRET-KEY-1NODEDRILLKEY' },
    });
    assert.equal(r.status, 202, r.text);
    await waitFor(async () => !(await call('/api/restore-drill', { cookie: admin })).json.running, 20_000);
    return (await call('/api/restore-drill', { cookie: admin })).json.last;
  };
  // That backup has farapp's code next to it: the drill finds it.
  fake.drillSourceMarkers = ['servers/node-2/apps/farapp/source'];
  const d1 = await drillRun();
  const farApp1 = d1.items.find((i: { key: string }) => i.key === 'app:farapp');
  assert.deepEqual(
    farApp1.checks.find((c: { name: string }) => c.name === 'source'),
    { name: 'source', level: 'ok', detail: 'the uploaded code is in the backup' },
  );
  fake.drillSourceMarkers = [];
  const far1 = d1.items.find((i: { key: string }) => i.key === 'service:farsvc');
  assert.equal(far1.server, 'node-2');
  assert.equal(far1.ranOn, 'node-2');
  assert.equal(far1.level, 'ok', JSON.stringify(far1));
  assert.equal(bodies.get('POST /drill/item').item.live, true);
  assert.equal(bodies.get('POST /drill/item').identity, 'AGE-SECRET-KEY-1NODEDRILLKEY');
  assert.ok(
    seen.includes('POST /drill/preflight') && seen.includes('POST /drill/begin') && seen.includes('POST /drill/end'),
  );
  assert.deepEqual(d1.space.find((x: { server: string }) => x.server === 'node-2').missingImages, ['redis:8-alpine']);
  assert.ok(d1.estimate.servers.some((x: { name: string; main: boolean }) => x.name === 'node-2' && !x.main));
  // A disconnected server does not fail it: the rest is backed up, the row says what is missing.
  ws.close();
  await waitFor(
    async () =>
      !(await call('/api/servers', { cookie: admin })).json.servers.find((x: { name: string }) => x.name === 'node-2')
        .online,
  );
  const offline = await hangarRun();
  assert.deepEqual(offline.body.servers, []);
  assert.deepEqual(offline.body.sources, {});
  assert.equal(offline.row.status, 'ok');
  assert.match(
    offline.row.message,
    /server node-2 is not connected: the env files of its 1 apps and 1 services and the uploaded code of 1 apps are not in this backup/,
  );
  // While it is gone, the main server opens that backup instead (no live comparison).
  drillCalls.length = 0;
  const d2 = await drillRun();
  const far2 = d2.items.find((i: { key: string }) => i.key === 'service:farsvc');
  assert.notEqual(far2.ranOn, 'node-2');
  assert.equal(far2.level, 'warn');
  assert.match(far2.checks[0].detail, /node-2 is not connected: the backup was opened on the main server/);
  // Without its code in that backup: a warning, as before.
  const farApp2 = d2.items
    .find((i: { key: string }) => i.key === 'app:farapp')
    .checks.find((c: { name: string }) => c.name === 'source');
  assert.equal(farApp2.level, 'warn');
  assert.match(farApp2.detail, /the uploaded code is not in this backup \(was node-2/);
  assert.equal(drillCalls.find((c) => c.url === '/drill/item' && c.body.item.slug === 'farsvc')!.body.item.live, false);
  fake.backupConfigured = false;
  const ydb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  ydb.prepare(`DELETE FROM backups WHERE prefix = '_services/farsvc/2026-12-10/003000Z'`).run();
  ydb.close();
  // After restore-all the main server keeps them; when the server connects it
  // gets back its own (not others'), a service it lost is created again with
  // its old passwords, and the kept copies are dropped.
  fake.keptEnv = { apps: { farapp: 'A=1\n', notmine: 'B=2\n' }, services: { farsvc: 'REDIS_PASSWORD=pw\n' } };
  // With an address: the server's proxy may have it from the sync when it
  // connected; it goes before the empty service is made there.
  const farDomain = (domain: string | null) => {
    const x = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    x.prepare(`UPDATE services SET domain = ? WHERE slug = 'farsvc'`).run(domain);
    x.close();
  };
  // The last site list the server's proxy got before `call` reached it.
  const sitesBefore = (call: string) => {
    const i = seen.indexOf(call);
    assert.ok(i >= 0, seen.join(','));
    return nodeSites.filter((x) => x.at < i).at(-1)?.domains;
  };
  farDomain('farsvc.example.com');
  const farRow = () => {
    const x = new DatabaseSync(path.join(dir, 'hangar.db'), { readOnly: true, timeout: 10_000 });
    const row = x.prepare(`SELECT status, status_message, recovery_hold FROM services WHERE slug = 'farsvc'`).get() as {
      status: string;
      status_message: string;
      recovery_hold: number;
    };
    x.close();
    return row;
  };
  // Its nginx does not reload without the address (the sync itself
  // returned): nothing is made there, the service stays held and says why.
  withdrawFails = 'nginx: nginx did not reload without the removed sites: nginx -t failed: [emerg] bad directive';
  seen.length = 0;
  ({ ws, welcome } = join());
  await welcome;
  await waitFor(() => keptForgets.length > 0);
  withdrawFails = '';
  assert.deepEqual(withdrawnAsks.at(-1), ['farsvc.example.com']);
  assert.ok(seen.includes('POST /proxy/withdrawn'), seen.join(','));
  assert.ok(!seen.includes('POST /services/farsvc'), 'not created');
  assert.equal(farRow().status, 'error');
  assert.equal(farRow().recovery_hold, 1);
  assert.match(
    farRow().status_message,
    /not created again because the proxy there did not confirm that it no longer serves its address \(.*nginx -t failed/,
  );
  ws.close();
  await waitFor(
    async () =>
      !(await call('/api/servers', { cookie: admin })).json.servers.find((x: { name: string }) => x.name === 'node-2')
        .online,
  );
  // The reload is slow: the service is made only once it is confirmed.
  let letWithdraw = () => {};
  withdrawHold = new Promise<void>((ok) => (letWithdraw = ok));
  const forgets0 = keptForgets.length;
  seen.length = 0;
  nodeSites.length = 0;
  ({ ws, welcome } = join());
  await welcome;
  await waitFor(() => seen.includes('POST /proxy/withdrawn'));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!seen.includes('POST /services/farsvc'), 'waits for the confirmation');
  withdrawHold = null;
  letWithdraw();
  await waitFor(() => keptForgets.length > forgets0);
  assert.ok(sitesBefore('POST /services/farsvc'), 'a site list went there first');
  assert.ok(!sitesBefore('POST /services/farsvc')!.includes('farsvc.example.com'), seen.join(','));
  assert.ok(seen.indexOf('POST /proxy/withdrawn') < seen.indexOf('POST /services/farsvc'), seen.join(','));
  farDomain(null);
  assert.deepEqual(bodies.get('PUT /restore/env-files'), {
    apps: { farapp: 'A=1\n' },
    services: { farsvc: 'REDIS_PASSWORD=pw\n' },
  });
  assert.equal(bodies.get('POST /services/farsvc').restoreEnv, true);
  assert.deepEqual(keptForgets.at(-1), { apps: ['farapp'], services: ['farsvc'] });
  await waitFor(async () =>
    /created EMPTY and stopped with its old passwords/.test(
      (await call('/api/services/farsvc', { cookie: admin })).json.service.statusMessage ?? '',
    ),
  );
  // Empty: stopped and kept out of the scheduled backups until its data is restored.
  assert.ok(seen.includes('POST /services/farsvc/actions/stop'), seen.join(','));
  assert.equal((await call('/api/services/farsvc', { cookie: admin })).json.service.status, 'error');
  fake.keptEnv = { apps: {}, services: {} };
  // Its public address is the joined server's IP, and texts name that server.
  const fsd = (await call('/api/services/farsvc', { cookie: admin })).json;
  assert.equal(fsd.publicHost, '198.51.100.9', JSON.stringify(fsd));
  assert.equal(fsd.serverLabel, 'node-2');
  // DNS settings list every server's addresses.
  const dov = (await call('/api/dns', { cookie: admin })).json;
  assert.equal(dov.servers[0].name, '');
  assert.deepEqual(
    dov.servers.find((x: { name: string }) => x.name === 'node-2'),
    { name: 'node-2', label: 'node-2', online: true, v4: '198.51.100.9', v6: null },
  );
  // The backup storage is tried from every server.
  seen.length = 0;
  const bt = await call('/api/backup-target/test', { method: 'POST', cookie: admin, body: { bucket: 'b' } });
  assert.equal(bt.json.ok, true);
  assert.deepEqual(
    bt.json.servers.map((x: { name: string; ok: boolean }) => [x.name, x.ok]),
    [
      ['Main server', true],
      ['node-2', true],
    ],
  );
  assert.ok(seen.includes('POST /backup/target/test'));
  // hangar_status: every server with its load, every service with its server.
  const atok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'servers' } })).json.token;
  const hs = JSON.parse(
    (await mcp(atok, 'tools/call', { name: 'hangar_status', arguments: {} })).json.result.content[0].text,
  );
  assert.equal(hs.servers.find((x: { name: string }) => x.name === 'node-2').load.cpus, 2);
  assert.ok(hs.servers[0].load, 'the main server has its load too');
  assert.equal(hs.services.find((x: { slug: string }) => x.slug === 'farsvc').server, 'node-2');
  // A service on another server cannot be linked to an app on the main one.
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: admin,
        body: { name: 'Near', slug: 'nearapp', domain: 'near.example.com', services: ['farsvc'] },
      })
    ).status,
    400,
  );
  // Overview has the joined server's picture; the list has the app's memory from there.
  const ovw = (await call('/api/overview', { cookie: admin })).json;
  assert.equal(ovw.servers[0].name, 'node-2');
  assert.equal(ovw.servers[0].groups[0].label, 'patio');
  assert.ok(Array.isArray(ovw.servers[0].history), 'per-server history');
  const sys = (await call('/api/system', { cookie: admin })).json;
  assert.equal(sys.servers[0].name, 'node-2');
  assert.equal(sys.servers[0].version, '0.1.0', 'a joined server reports its version');
  assert.ok(seen.includes('GET /maintenance/disk'), 'disk of the joined server');
  seen.length = 0;
  assert.equal((await call(`/api/system/cleanup?server=${s.id}`, { method: 'POST', cookie: admin })).status, 200);
  assert.ok(seen.includes('POST /maintenance/cleanup'), 'clean-up on the joined server');
  assert.ok(seen.length < 3);
  assert.equal(
    (await call('/api/apps', { cookie: admin })).json.apps.find((x: { slug: string }) => x.slug === 'farapp').memBytes,
    5e7,
  );
  // Supabase projects on a joined server too: their calls go there.
  seen.length = 0;
  const fp = await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Far DB', slug: 'farproj', domain: 'farproj.example.com', server: 'node-2' },
  });
  assert.ok(fp.status < 300, fp.text);
  await waitFor(() => seen.includes('POST /projects/farproj'));
  assert.equal(bodies.get('POST /projects/farproj').publicUrl, 'https://farproj.example.com');
  assert.equal(
    (await call('/api/projects', { cookie: admin })).json.projects.find((x: { slug: string }) => x.slug === 'farproj')
      .serverName,
    'node-2',
  );
  // Point-in-time copy of a joined server's project: made by that server's
  // agent (it has the WAL), so its port and its registry row are there too.
  seen.length = 0;
  const pr = await call('/api/projects/farproj/pitr/restore', {
    method: 'POST',
    cookie: admin,
    body: {
      time: new Date(Date.now() - 60_000).toISOString(),
      generation: '7451234567890123456-20261201T000000Z',
      identity: 'AGE-SECRET-KEY-1PITRTESTKEY',
      name: 'Far DB then',
      slug: 'farproj-then',
      domain: 'farproj-then.example.com',
    },
  });
  assert.ok(pr.status < 300, pr.text);
  assert.ok(seen.includes('POST /projects/farproj/pitr/restore'), seen.join(','));
  assert.ok(
    seen.some((x) => x.startsWith('GET /ports/')),
    'its port is checked on the joined server',
  );
  assert.equal(
    (await call('/api/projects', { cookie: admin })).json.projects.find(
      (x: { slug: string }) => x.slug === 'farproj-then',
    ).serverName,
    'node-2',
  );
  assert.ok(bodies.get('POST /projects/farproj/pitr/restore').time);
  assert.equal(bodies.get('POST /projects/farproj/pitr/restore').latest, undefined);
  // The report becomes its status message: without the secret it quoted.
  let thenMsg = '';
  await waitFor(async () => {
    const x = (await call('/api/projects', { cookie: admin })).json.projects.find(
      (y: { slug: string }) => y.slug === 'farproj-then',
    );
    thenMsg = x.statusMessage;
    return x.status === 'running';
  });
  assert.match(thenMsg, /password=\[redacted\]/);
  assert.doesNotMatch(thenMsg, /SYNTH-LOWER-SECRET/);
  // The archive period chosen explicitly goes along (the milliseconds too).
  assert.equal(bodies.get('POST /projects/farproj/pitr/restore').generation, '7451234567890123456-20261201T000000Z');
  assert.match(bodies.get('POST /projects/farproj/pitr/restore').time, /\.\d{3}Z$/);
  // The newest archived state is an explicit choice: no time is sent then.
  seen.length = 0;
  const newest = await call('/api/projects/farproj/pitr/restore', {
    method: 'POST',
    cookie: admin,
    body: {
      latest: true,
      identity: 'AGE-SECRET-KEY-1PITRTESTKEY',
      name: 'Far DB newest',
      slug: 'farproj-newest',
      domain: 'farproj-newest.example.com',
    },
  });
  assert.ok(newest.status < 300, newest.text);
  await waitFor(() => seen.includes('POST /projects/farproj/pitr/restore'));
  assert.equal(bodies.get('POST /projects/farproj/pitr/restore').latest, true);
  assert.equal(bodies.get('POST /projects/farproj/pitr/restore').time, undefined);
  // Without a domain a project is reachable only on its own server: an app on another server cannot link it.
  const pdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  pdb.prepare(`DELETE FROM projects WHERE slug IN ('farproj-then', 'farproj-newest')`).run();
  pdb.prepare(`UPDATE projects SET domain = NULL WHERE slug = 'farproj'`).run();
  const nearProj = await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Near', slug: 'nearapp', domain: 'near.example.com', supabaseProject: 'farproj' },
  });
  assert.equal(nearProj.status, 400, nearProj.text);
  assert.equal(nearProj.json.code, 'APP_PROJECT_OTHER_SERVER');
  pdb.prepare(`UPDATE projects SET domain = 'farproj.example.com' WHERE slug = 'farproj'`).run();
  pdb.close();
  // Renaming: the main server and a joined one; names are what "server" takes.
  assert.equal(
    (await call('/api/servers/0', { method: 'PATCH', cookie: admin, body: { name: 'node-2' } })).status,
    409,
  );
  assert.equal((await call('/api/servers/0', { method: 'PATCH', cookie: admin, body: { name: 'cax31' } })).status, 200);
  assert.equal(
    (await call(`/api/servers/${s.id}`, { method: 'PATCH', cookie: admin, body: { name: 'Bad Name' } })).status,
    400,
  );
  assert.equal(
    (await call(`/api/servers/${s.id}`, { method: 'PATCH', cookie: admin, body: { name: 'eu-2' } })).status,
    200,
  );
  const ch = (await call('/api/servers/choices', { cookie: member })).json;
  assert.equal(ch.main, 'cax31');
  assert.deepEqual(
    ch.servers.map((x: { name: string }) => x.name),
    ['eu-2'],
  );
  assert.equal(
    (await call('/api/apps/farapp/move', { method: 'POST', cookie: admin, body: { server: 'eu-2' } })).status,
    400,
    'already there',
  );
  assert.equal(
    (await call('/api/apps/farapp/move', { method: 'POST', cookie: member, body: { server: 'cax31' } })).status,
    403,
  );
  assert.equal(
    (await call('/api/projects/farproj/move', { method: 'POST', cookie: admin, body: { server: 'cax31' } })).status,
    400,
    'needs the backup key',
  );
  await call(`/api/servers/${s.id}`, { method: 'PATCH', cookie: admin, body: { name: 'node-2' } });
  await call('/api/servers/0', { method: 'PATCH', cookie: admin, body: { name: 'main' } });
  seen.length = 0;
  assert.equal(
    (await call('/api/projects/farproj', { method: 'DELETE', cookie: admin, body: { confirm: 'farproj' } })).status <
      300,
    true,
  );
  await waitFor(async () =>
    (await call('/api/projects', { cookie: admin })).json.projects.every((x: { slug: string }) => x.slug !== 'farproj'),
  );

  // The catch-all of a joined server is separate from the main server's and
  // goes to that server's proxy only; moving it next to another catch-all is refused.
  {
    const reg = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    reg.prepare(`UPDATE apps SET active_port = 54777 WHERE slug = 'farapp'`).run(); // as if live (upload apps wait for files)
    reg.close();
    const ca = await call('/api/apps/farapp', { method: 'PATCH', cookie: admin, body: { catchAll: true } });
    assert.equal(ca.status, 200, `one catch-all per server: ${ca.text}`);
    await waitFor(() =>
      (bodies.get('PUT /proxy/sites')?.sites ?? []).some(
        (x: any) => x.domain === 'far.example.com' && x.catchAll === true,
      ),
    );
    assert.ok(!proxySyncs.at(-1)!.some((x: any) => x.domain === 'far.example.com'), 'not on the main server');
    const mv = await call('/api/apps/farapp/move', { method: 'POST', cookie: admin, body: { server: 'main' } });
    assert.equal(mv.status, 409, mv.text);
    assert.match(mv.json.error, /\(saas\)/);
    assert.equal(
      (await call('/api/apps/saas', { method: 'DELETE', cookie: member, body: { confirm: 'saas' } })).status,
      200,
    );
    assert.ok(!proxySyncs.at(-1)!.some((x: any) => x.domain === 'saas.example.org'));
  }

  // The machine is lost: a new join command for the same server (the old
  // token stops at once), then everything that lived there comes back from
  // the backups, but never onto a server that still runs it.
  assert.equal(
    (
      await call(`/api/servers/${s.id}/rebuild`, {
        method: 'POST',
        cookie: admin,
        body: { identity: 'AGE-SECRET-KEY-1REBUILD' },
      })
    ).status,
    409,
    'farsvc still runs there',
  );
  assert.equal((await call(`/api/servers/${s.id}/rejoin`, { method: 'POST', cookie: member })).status, 403);
  const oldGone = closed(ws);
  const rj = await call(`/api/servers/${s.id}/rejoin`, { method: 'POST', cookie: admin });
  assert.equal(rj.status, 200, rj.text);
  assert.equal(await oldGone, 4401);
  assert.match(rj.json.command, /sudo sh -s -- hgn_[\w-]{43}$/);
  assert.notEqual(rj.json.token, token);
  assert.equal(
    (
      await call(`/api/servers/${s.id}/rebuild`, {
        method: 'POST',
        cookie: admin,
        body: { identity: 'AGE-SECRET-KEY-1REBUILD' },
      })
    ).status,
    409,
    'not connected',
  );
  freshNode = true;
  seen.length = 0;
  bodies.clear();
  // Both servers were lost: the restored main server still keeps this one's
  // env files. The new, empty machine gets them staged, but no empty service
  // is made there (it would block the rebuild below).
  fake.keptEnv = { apps: { farapp: 'A=1\n' }, services: { farsvc: 'REDIS_PASSWORD=pw\n' } };
  const forgets = keptForgets.length;
  ({ ws, welcome } = join(rj.json.token));
  assert.equal(await welcome, 'node-2');
  await waitFor(() => keptForgets.length > forgets);
  fake.keptEnv = { apps: {}, services: {} };
  assert.ok(bodies.has('PUT /restore/env-files'));
  assert.ok(!seen.includes('POST /services/farsvc'), seen.join(','));
  {
    const fv = (await call('/api/services/farsvc', { cookie: admin })).json.service;
    assert.equal(fv.status, 'error');
    assert.match(fv.statusMessage, /Rebuild it from the backups/);
  }
  assert.equal(
    (await call(`/api/servers/${s.id}/rebuild`, { method: 'POST', cookie: admin, body: {} })).status,
    400,
    'needs the key',
  );
  const rebuildRun = async () => {
    const rb = await call(`/api/servers/${s.id}/rebuild`, {
      method: 'POST',
      cookie: admin,
      body: { identity: 'AGE-SECRET-KEY-1REBUILD' },
    });
    assert.equal(rb.status, 202, rb.text);
    let v: any;
    await waitFor(
      async () => !!(v = (await call(`/api/servers/${s.id}/rebuild`, { cookie: admin })).json.rebuild)?.finished,
      20_000,
    );
    return v;
  };
  // Registry backups from before the uploaded code was kept (or an older
  // main agent): everything else still comes back; the upload app is named.
  fake.serverSources = undefined;
  // As if the server was lost while it ran: the registry still serves its
  // service. The rebuild holds it before restoring (a restart in the middle
  // leaves it held) and takes its address off the proxy before anything is
  // made there.
  {
    const x = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    x.prepare(
      `UPDATE services SET status = 'running', recovery_hold = 0, domain = 'farsvc.example.com' WHERE slug = 'farsvc'`,
    ).run();
    x.close();
  }
  // Its nginx does not reload without the old address (the sync itself
  // returned): nothing is restored there; the service stays held, in error.
  withdrawFails = 'nginx: nginx did not reload without the removed sites: systemctl reload nginx failed';
  seen.length = 0;
  const rbFail = await rebuildRun();
  withdrawFails = '';
  assert.match(
    rbFail.log.join('\n'),
    /FAILED: the proxy on node-2 did not confirm that it no longer serves the old addresses \(.*systemctl reload nginx failed.*\); nothing was restored/,
  );
  assert.deepEqual(withdrawnAsks.at(-1), ['farsvc.example.com']);
  assert.ok(!seen.some((c) => /^POST \/(services|projects|apps)\//.test(c)), seen.join(','));
  assert.deepEqual(farRow().status, 'error');
  assert.equal(farRow().recovery_hold, 1);
  {
    const x = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    x.prepare(`UPDATE services SET status = 'running', recovery_hold = 0 WHERE slug = 'farsvc'`).run();
    x.close();
  }
  let heldWhileMade: number | undefined;
  onNodeReq = (c) => {
    if (c !== 'POST /services/farsvc') return;
    const x = new DatabaseSync(path.join(dir, 'hangar.db'), { readOnly: true, timeout: 10_000 });
    heldWhileMade = (x.prepare(`SELECT recovery_hold FROM services WHERE slug = 'farsvc'`).get() as any).recovery_hold;
    x.close();
  };
  seen.length = 0;
  nodeSites.length = 0;
  // A slow reload: nothing is made there until the proxy confirms.
  let letRebuildWithdraw = () => {};
  withdrawHold = new Promise<void>((ok) => (letRebuildWithdraw = ok));
  const rbPending = rebuildRun();
  await waitFor(() => seen.includes('POST /proxy/withdrawn'));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!seen.some((c) => /^POST \/(services|projects|apps)\//.test(c)), seen.join(','));
  withdrawHold = null;
  letRebuildWithdraw();
  const rbOld = await rbPending;
  onNodeReq = null;
  assert.ok(seen.indexOf('POST /proxy/withdrawn') < seen.indexOf('POST /services/farsvc'), seen.join(','));
  assert.equal(heldWhileMade, 1, 'held while it is rebuilt');
  assert.ok(!sitesBefore('POST /services/farsvc')!.includes('farsvc.example.com'), seen.join(','));
  assert.ok(!sitesBefore('POST /services/farsvc')!.includes('far.example.com'), 'the app is not served either');
  assert.ok(nodeSites.at(-1)!.domains.includes('farsvc.example.com'), 'served again once restored');
  farDomain(null);
  assert.ok(!seen.includes('POST /restore/app-sources'));
  assert.match(rbOld.log.join('\n'), /app farapp: no uploaded code in the backups, upload it again/);
  assert.match(rbOld.log.join('\n'), /done: projects 0\/0, services 1\/1, apps \d\/1/);
  seen.length = 0;
  bodies.clear();
  // Now with its code next to the registry backups (another app's is not sent there).
  const farKeys = [
    '_hangar/2026-12-09/010000Z/servers/node-2/apps/farapp/source.tar.age',
    '_hangar/2026-12-08/010000Z/servers/node-2/apps/farapp/source.tar.age',
  ];
  fake.serverSources = {
    farapp: farKeys,
    other: ['_hangar/2026-12-09/010000Z/servers/node-2/apps/other/source.tar.age'],
  };
  const rbv = await rebuildRun();
  fake.serverSources = undefined;
  assert.deepEqual(serverEnvAsks.at(-1), { identity: 'AGE-SECRET-KEY-1REBUILD', server: 'node-2' });
  // The code goes back before the app is deployed again.
  assert.deepEqual(bodies.get('POST /restore/app-sources'), {
    identity: 'AGE-SECRET-KEY-1REBUILD',
    sources: { farapp: farKeys },
  });
  assert.ok(
    seen.indexOf('POST /restore/app-sources') >= 0 &&
      seen.indexOf('POST /restore/app-sources') < seen.indexOf('POST /apps/farapp/deploy'),
    seen.join(','),
  );
  assert.match(rbv.log.join('\n'), /uploaded code from the backups: 1 app\(s\)/);
  assert.match(rbv.log.join('\n'), /app farapp: uploaded code from _hangar\/2026-12-09\/010000Z/);
  assert.doesNotMatch(rbv.log.join('\n'), /no uploaded code/);
  // Only its own env files go there; the service is made with its old passwords and its data restored.
  assert.deepEqual(bodies.get('PUT /restore/env-files'), {
    apps: { farapp: 'A=1\n' },
    services: { farsvc: 'REDIS_PASSWORD=pw\n' },
  });
  assert.ok(bodies.has('PUT /backup/target/file'));
  assert.equal(bodies.get('POST /services/farsvc').restoreEnv, true);
  assert.deepEqual(bodies.get('POST /services/farsvc/restore'), {
    source: '_services/farsvc/2026-12-09/010000Z',
    identity: 'AGE-SECRET-KEY-1REBUILD',
  });
  assert.ok(seen.includes('POST /apps/farapp/deploy'), seen.join(','));
  assert.match(rbv.log.join('\n'), /env files from _hangar\/2026-12-09\/010000Z: 1 app\(s\), 1 service\(s\)/);
  assert.match(rbv.log.join('\n'), /done: projects 0\/0, services 1\/1, apps \d\/1/);
  assert.equal((await call('/api/services/farsvc', { cookie: admin })).json.service.status, 'running');
  const rdb2 = new DatabaseSync(path.join(dir, 'hangar.db'), { readOnly: true, timeout: 10_000 });
  assert.equal(
    (rdb2.prepare(`SELECT count(*) AS n FROM audit WHERE detail LIKE '%REBUILD%'`).get() as { n: number }).n,
    0,
    'the key is not logged',
  );
  rdb2.close();
  // After a restore-all --at, a rebuild keeps its point in time: this
  // server's backups taken after it, up to that restore, belong to the
  // abandoned timeline and are not used (newer ones would be).
  {
    const reg = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    reg
      .prepare(
        `INSERT INTO kv (key, value) VALUES ('restore_all_cutoff', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(JSON.stringify({ at: '2026-12-08/120000Z', applied: '2026-12-31/000000Z' }));
    reg.close();
    fake.serverSources = { farapp: farKeys };
    seen.length = 0;
    bodies.clear();
    const rbAt = await rebuildRun();
    fake.serverSources = undefined;
    assert.deepEqual(serverEnvAsks.at(-1).skip, { after: '2026-12-08/120000Z', upTo: '2026-12-31/000000Z' });
    assert.deepEqual(bodies.get('POST /restore/app-sources').sources, { farapp: [farKeys[1]] });
    assert.match(rbAt.log.join('\n'), /service farsvc: NO BACKUP/, 'its only backup is from the abandoned timeline');
    assert.ok(!seen.includes('POST /services/farsvc/restore'), seen.join(','));
    const kv = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    kv.prepare(`DELETE FROM kv WHERE key = 'restore_all_cutoff'`).run();
    kv.close();
  }
  freshNode = false;
  {
    const reg = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    reg.prepare(`UPDATE apps SET active_port = 54777 WHERE slug = 'farapp'`).run();
    reg.close();
  }

  // A server with apps on it cannot be removed.
  assert.equal((await call(`/api/servers/${s.id}`, { method: 'DELETE', cookie: admin })).status, 409);
  seen.length = 0;
  assert.equal(
    (await call('/api/apps/farapp', { method: 'DELETE', cookie: admin, body: { confirm: 'farapp' } })).status,
    200,
  );
  assert.ok(seen.includes('DELETE /apps/farapp'), seen.join(','));
  assert.ok(seen.includes('PUT /proxy/sites'), 'the joined server gets its site list');
  assert.equal(
    (await call('/api/services/farsvc', { method: 'DELETE', cookie: admin, body: { confirm: 'farsvc' } })).status,
    200,
  );
  await waitFor(() => seen.includes('DELETE /services/farsvc'));
  await waitFor(async () =>
    (await call('/api/services', { cookie: admin })).json.services.every((x: { slug: string }) => x.slug !== 'farsvc'),
  );

  // Removing it closes the connection and the token stops working.
  const gone = closed(ws);
  assert.equal((await call(`/api/servers/${s.id}`, { method: 'DELETE', cookie: admin })).status, 200);
  assert.equal(await gone, 4401);
  assert.equal(
    (await fetch(`${base}/source.tgz`, { headers: { ...H, authorization: `Bearer ${token}` } })).status,
    401,
  );
  assert.equal((await call('/api/servers', { cookie: admin })).json.servers.length, 0);
  assert.equal((await call(`/api/servers/${s.id}/update`, { method: 'POST', cookie: admin })).status, 404);
});
