// Moving things between servers, and ports.

import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  fake,
  dir,
  CORE_PORT,
  agentCalls,
  serviceBackupBodies,
  agentJobsRunning,
  mainMarks,
  containerActions,
  mainOriginDeletes,
  fakeServices,
  mailStores,
  appFolderData,
  appFolderCalls,
  workerSyncs,
} from './state.ts';
import { call, waitFor, waitApp, mcp, cli } from './harness.ts';
import { admin, member } from './sign-in.ts';

test('moves: write freeze, dependency checks, destination receipts, failures and restarts', async () => {
  fake.backupConfigured = true;
  const KEY = 'AGE-SECRET-KEY-1MOVETESTKEY';
  const reg = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  const svcRow = (slug: string) =>
    reg.prepare('SELECT status, status_message, server_id, port FROM services WHERE slug = ?').get(slug) as {
      status: string;
      status_message: string;
      server_id: number | null;
      port: number;
    };
  const appRow = (slug: string) =>
    reg.prepare('SELECT status, server_id FROM apps WHERE slug = ?').get(slug) as {
      status: string;
      server_id: number | null;
    };
  const moves = () =>
    JSON.parse((reg.prepare(`SELECT value FROM kv WHERE key = 'moves'`).get() as { value: string })?.value ?? '[]');

  // The target: a joined server whose answers the test controls.
  const add = await call('/api/servers', { method: 'POST', cookie: admin, body: { name: 'mvnode' } });
  assert.equal(add.status, 200, add.text);
  const seenN: string[] = [];
  const nodeHas = new Set<string>();
  const nodeProxy: Record<string, { state: string; message: string; at: string }> = {};
  const nodeEnv = new Map<string, string>();
  const nodeStaged = new Map<string, string>();
  const createBodies: any[] = [];
  const deleteBodies: { path: string; body: any }[] = [];
  let nodeIgnoresEnv = false;
  let nodeDeployFails = false;
  let nodeProxyFails = false;
  let restoreFails = false;
  let nodePitrFails = false;
  let nodePitrOn = false;
  // Turning PITR on there waits (the journal is read meanwhile).
  let nodePitrHold: Promise<void> | null = null;
  // An older agent there: it does not answer `strict: true` to a move's restore.
  let nodeNotStrict = false;
  // The original there does not start (a failed "start original again").
  let nodeStartFails = false;
  // The target's answer whether it has the resource, held (a move's
  // admission is tested meanwhile).
  let destHold: Promise<void> | null = null;
  // A restore on the target that waits (the fence is tested meanwhile).
  let restoreHold: Promise<void> | null = null;
  const restoreBodies: any[] = [];
  const nodeMarks = new Map<string, string>();
  // Persistent folders there: an agent that does not know them, a restore that fails or waits.
  let nodeNoFolders = false;
  let folderRestoreFails = false;
  let folderHold: Promise<void> | null = null;
  const folderRestores: any[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${CORE_PORT}/api/nodes/connect`);
  const welcome = new Promise<void>((ok) => {
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.t === 'welcome') ok();
      if (m.t !== 'req') return;
      seenN.push(`${m.method} ${m.path}`);
      if (m.method === 'DELETE') deleteBodies.push({ path: m.path, body: m.body });
      let status = 200;
      let body: any = {};
      const mk = /^\/origins\/(apps|services|projects)\/([^/]+)$/.exec(m.path);
      const vf = /^\/origins\/(apps|services|projects)\/([^/]+)\/verify$/.exec(m.path);
      if (vf) {
        const ok = nodeMarks.get(`${vf[1]}:${vf[2]}`) === m.body.mark;
        ws.send(
          JSON.stringify({
            t: 'res',
            id: m.id,
            status: ok ? 200 : 409,
            body: ok ? { verified: m.body.mark } : { error: 'not the original', code: 'MOVE_ORIGIN_MISMATCH' },
          }),
        );
        return;
      }
      if (nodeStartFails && m.path === '/services/mvdb/actions/start') {
        ws.send(JSON.stringify({ t: 'res', id: m.id, status: 500, body: { error: 'container exited (1)' } }));
        return;
      }
      const byMark =
        m.method === 'DELETE' && m.body?.origin !== undefined
          ? /^\/(apps|services|projects)\/([^/]+)$/.exec(m.path)
          : null;
      if (mk) {
        nodeMarks.set(`${mk[1]}:${mk[2]}`, m.body.mark);
        ws.send(JSON.stringify({ t: 'res', id: m.id, status, body: { marked: m.body.mark } }));
        return;
      }
      if (byMark && nodeMarks.get(`${byMark[1]}:${byMark[2]}`) !== m.body.origin) {
        ws.send(
          JSON.stringify({
            t: 'res',
            id: m.id,
            status: 409,
            body: { error: 'not the original', code: 'MOVE_ORIGIN_MISMATCH' },
          }),
        );
        return;
      }
      const res = /^\/(services|projects)\/([^/]+)(\/restore)?$/.exec(m.path);
      const app = /^\/apps\/([^/]+)\/deploy$/.exec(m.path);
      let bk: RegExpExecArray | null;
      if (/^\/projects\/[^/]+\/pitr$/.test(m.path)) {
        if (m.method === 'PUT' && nodePitrFails) [status, body] = [502, { error: 'backup storage unreachable' }];
        else {
          if (m.method === 'PUT') nodePitrOn = !!m.body.enabled;
          body =
            m.method === 'PUT'
              ? { enabled: nodePitrOn, base: { finishedAt: '2026-12-12T10:00:00.000Z' } }
              : { enabled: nodePitrOn, windows: nodePitrOn ? [{ generation: 'g', current: true, bases: 1 }] : [] };
        }
      } else if (m.path.startsWith('/ports/')) body = { free: true };
      else if (m.path === '/restore/env-files') {
        for (const [x, text] of Object.entries((m.body.services ?? {}) as Record<string, string>))
          nodeStaged.set(x, text);
        body = { apps: {}, services: Object.fromEntries(Object.keys(m.body.services ?? {}).map((x) => [x, 'staged'])) };
      } else if (m.path === '/backup/env-files')
        body = {
          apps: {},
          services: Object.fromEntries(
            ((m.body.services ?? []) as string[]).filter((x) => nodeEnv.has(x)).map((x) => [x, nodeEnv.get(x)]),
          ),
        };
      else if (res && !res[3]) {
        const key = `${res[1]}:${res[2]}`;
        if (m.method === 'POST' && res[1] === 'services') {
          createBodies.push(m.body);
          // An agent that ignores the staged .env makes new passwords.
          const staged = m.body.restoreEnv && !nodeIgnoresEnv ? nodeStaged.get(res[2]) : undefined;
          nodeEnv.set(res[2], staged ?? `POSTGRES_PASSWORD=fresh-${Math.random()}\n`);
          nodeStaged.delete(res[2]);
        }
        if (m.method === 'DELETE' && res[1] === 'services') nodeEnv.delete(res[2]);
        if (m.method === 'POST') nodeHas.add(key);
        if (m.method === 'DELETE') nodeHas.delete(key);
        body = { slug: res[2], exists: nodeHas.has(key), containers: [], services: [] };
      } else if (res && res[3]) {
        if (res[1] === 'projects') {
          nodeHas.add(`projects:${res[2]}`);
          restoreBodies.push(m.body);
        }
        if (restoreFails) [status, body] = [500, { error: 'restore failed: disk full' }];
        else body = { report: ['restored'], ...(m.body.strict && !nodeNotStrict ? { strict: true } : {}) };
      } else if (app && nodeDeployFails) [status, body] = [500, { error: 'build failed' }];
      else if (app)
        body = {
          image: `hangar-app/${app[1]}:${m.body.deployId}`,
          container: `hangar-app-${app[1]}-${m.body.deployId}`,
          commit: 'abc123',
          commitMessage: 'init',
          kind: 'node',
          containerPort: 3000,
          baseImages: {},
        };
      else if (m.path === '/proxy/sites' && nodeProxyFails) [status, body] = [500, { error: 'nginx did not reload' }];
      else if (m.path === '/proxy/sites') {
        for (const site of m.body.sites)
          nodeProxy[site.domain] = { state: 'ok', message: 'active', at: new Date().toISOString() };
      } else if (m.path === '/proxy/status') body = nodeProxy;
      else if (/\/secret-files$/.test(m.path)) body = { count: 0, hash: '' };
      else if (/\/folders$/.test(m.path))
        [status, body] = nodeNoFolders ? [404, { error: 'not found' }] : [200, { folders: [] }];
      else if (/\/folders\/restore$/.test(m.path)) {
        folderRestores.push(m.body);
        [status, body] = folderRestoreFails
          ? [400, { error: 'the backup is damaged' }]
          : [200, { restored: m.body.folders, left: [] }];
      } else if ((bk = /^\/services\/([^/]+)\/backup$/.exec(m.path)))
        body = { prefix: `_services/${bk[1]}/2026-12-10/010000Z`, objects: { 'db.dump.age': 1 } };
      const reply = () => ws.send(JSON.stringify({ t: 'res', id: m.id, status, body }));
      if (res && res[3] && restoreHold) void restoreHold.then(reply);
      else if (m.path.endsWith('/folders/restore') && folderHold) void folderHold.then(reply);
      else if (m.method === 'PUT' && /^\/projects\/[^/]+\/pitr$/.test(m.path) && nodePitrHold)
        void nodePitrHold.then(reply);
      else if (res && !res[3] && m.method === 'GET' && destHold) void destHold.then(reply);
      else reply();
    };
  });
  ws.onopen = () =>
    ws.send(
      JSON.stringify({
        t: 'hello',
        token: add.json.token,
        info: {
          hostname: 'mv',
          arch: 'x64',
          cpus: 2,
          memTotal: 4e9,
          commit: 'x',
          proxyMode: 'nginx',
          ipv4: '198.51.100.30',
          ipv6: null,
        },
      }),
    );
  await welcome;
  const nodeId = (await call('/api/servers', { cookie: admin })).json.servers.find(
    (x: { name: string }) => x.name === 'mvnode',
  ).id;

  // A database, a cache and two apps on the main server.
  for (const [template, slug] of [
    ['postgres', 'mvdb'],
    ['redis', 'mvcache'],
  ]) {
    const r = await call('/api/services', { method: 'POST', cookie: admin, body: { template, slug } });
    assert.equal(r.status, 201, r.text);
  }
  await waitFor(() => svcRow('mvdb').status === 'running' && svcRow('mvcache').status === 'running');
  for (const [slug, services] of [
    ['mvapp', ['mvdb']],
    ['mvapp2', ['mvdb', 'mvcache']],
  ] as const) {
    const r = await call('/api/apps', {
      method: 'POST',
      cookie: admin,
      body: { name: slug, slug, repoUrl: 'acme/web', domain: `${slug}.example.com`, services },
    });
    assert.equal(r.status, 201, r.text);
    await waitApp(slug, admin, (j) => j.app.status === 'live');
  }
  const move = (body: Record<string, unknown>) =>
    call('/api/services/mvdb/move', {
      method: 'POST',
      cookie: admin,
      body: { server: 'mvnode', identity: KEY, ...body },
    });

  // An app that uses another service on the main server could not follow:
  // refused before anything stops.
  const callsBefore = agentCalls.length;
  let r = await move({});
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.code, 'MOVE_APP_DEPENDENCY_ELSEWHERE');
  assert.deepEqual(r.json.params, { app: 'mvapp2', service: 'mvcache', server: 'Main server' });
  assert.ok(!agentCalls.slice(callsBefore).some((c) => /actions\/stop|containers\/.*\/stop|\/backup$/.test(c)));
  assert.equal(
    (await call('/api/apps/mvapp2', { method: 'DELETE', cookie: admin, body: { confirm: 'mvapp2' } })).status,
    200,
  );

  // Open to the internet: writers outside Hangar cannot be stopped.
  assert.equal(
    (await call('/api/services/mvdb/public', { method: 'PUT', cookie: admin, body: { public: true } })).status,
    200,
  );
  r = await move({});
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_SERVICE_PUBLIC');
  await call('/api/services/mvdb/public', { method: 'PUT', cookie: admin, body: { public: false } });
  // Opened while the move's checks wait for the target: the admission reads
  // it again right before the fence and refuses; nothing stops.
  let letCheck = () => {};
  destHold = new Promise<void>((ok) => (letCheck = ok));
  seenN.length = 0;
  const admitAt = agentCalls.length;
  const pendingMove = move({});
  await waitFor(() => seenN.includes('GET /services/mvdb'));
  assert.equal(
    (await call('/api/services/mvdb/public', { method: 'PUT', cookie: admin, body: { public: true } })).status,
    200,
  );
  destHold = null;
  letCheck();
  r = await pendingMove;
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_SERVICE_PUBLIC');
  assert.ok(!agentCalls.slice(admitAt).some((c) => /\/stop$|\/backup$|\/origins\//.test(c)), 'nothing stopped');
  assert.ok(!moves().some((x: { status: string }) => x.status === 'running'));
  await call('/api/services/mvdb/public', { method: 'PUT', cookie: admin, body: { public: false } });

  // Something of that name on the target that no move of Hangar left there:
  // refused, nothing stopped, nothing deleted.
  nodeHas.add('services:mvdb');
  const at = agentCalls.length;
  seenN.length = 0;
  r = await move({});
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_DESTINATION_EXISTS');
  assert.equal(r.json.params.server, 'mvnode');
  assert.ok(!agentCalls.slice(at).some((c) => /\/stop$|\/mvdb\/backup$/.test(c)), agentCalls.slice(at).join(','));
  assert.ok(!seenN.some((c) => c.startsWith('DELETE')), 'the existing copy is not touched');
  nodeHas.delete('services:mvdb');

  // The restore fails on the target: the source and its app start again, the
  // copy this move made is removed. Writes stopped before the backup: the
  // app first, then the backup itself freezes the service.
  restoreFails = true;
  const start = agentCalls.length;
  seenN.length = 0;
  serviceBackupBodies.length = 0;
  r = await move({});
  assert.equal(r.status, 202, r.text);
  await waitFor(() => svcRow('mvdb').status !== 'restoring');
  assert.equal(svcRow('mvdb').status, 'running');
  assert.match(svcRow('mvdb').status_message, /^The move failed; the service stayed where it was: .*restore failed/);
  assert.equal(svcRow('mvdb').server_id, null);
  const calls = agentCalls.slice(start);
  const idx = (re: RegExp) => calls.findIndex((c) => re.test(c));
  assert.ok(idx(/^POST \/apps\/mvapp\/containers\/.*\/stop$/) >= 0, calls.join('\n'));
  assert.ok(
    idx(/^POST \/apps\/mvapp\/containers\/.*\/stop$/) < idx(/^POST \/services\/mvdb\/backup$/),
    'app stops first',
  );
  assert.ok(idx(/^POST \/services\/mvdb\/backup$/) < idx(/^POST \/services\/mvdb\/actions\/stop$/));
  assert.deepEqual(serviceBackupBodies, [{ slug: 'mvdb', body: { freeze: true } }]);
  assert.ok(idx(/^POST \/services\/mvdb\/actions\/start$/) > idx(/^POST \/services\/mvdb\/actions\/stop$/));
  assert.ok(idx(/^POST \/apps\/mvapp\/containers\/.*\/start$/) >= 0, 'its app starts again');
  assert.equal(appRow('mvapp').status, 'live');
  assert.ok(seenN.includes('DELETE /services/mvdb'), 'the copy it made goes');
  assert.ok(!nodeHas.has('services:mvdb'));
  assert.equal(moves()[0].status, 'failed');
  assert.equal(moves()[0].created, false);
  // Made and removed under the move's own receipt.
  assert.equal(createBodies.at(-1).receipt, moves()[0].id);
  assert.deepEqual(deleteBodies.at(-1), {
    path: '/services/mvdb',
    body: { confirm: 'mvdb', receipt: moves()[0].id },
  });

  // The source does not start again: an error that says so.
  fake.svcStartFails = true;
  r = await move({});
  assert.equal(r.status, 202, r.text);
  await waitFor(() => svcRow('mvdb').status !== 'restoring');
  fake.svcStartFails = false;
  assert.equal(svcRow('mvdb').status, 'error');
  assert.match(svcRow('mvdb').status_message, /did not start again on Main server: start it there/);
  reg.prepare(`UPDATE services SET status = 'running' WHERE slug = 'mvdb'`).run();

  // A target agent that makes new passwords instead of taking the old ones:
  // the move stops before the switch and the original stays.
  restoreFails = false;
  nodeIgnoresEnv = true;
  r = await move({});
  assert.equal(r.status, 202, r.text);
  await waitFor(() => svcRow('mvdb').status !== 'restoring');
  nodeIgnoresEnv = false;
  assert.equal(svcRow('mvdb').status, 'running');
  assert.equal(svcRow('mvdb').server_id, null);
  assert.match(svcRow('mvdb').status_message, /did not keep its passwords and keys \(POSTGRES_PASSWORD\)/);
  assert.ok(!nodeHas.has('services:mvdb'), 'the copy it made goes');

  // A cron job of its app still runs on the server (started before a restart
  // of the core, so the core does not know it): the move stops before the
  // backup and everything starts again.
  agentJobsRunning.add('mvapp');
  const fence = agentCalls.length;
  r = await move({});
  assert.equal(r.status, 202, r.text);
  await waitFor(() => svcRow('mvdb').status !== 'restoring');
  agentJobsRunning.delete('mvapp');
  assert.equal(svcRow('mvdb').server_id, null);
  assert.match(svcRow('mvdb').status_message, /a cron job of mvapp is still running/);
  assert.ok(!agentCalls.slice(fence).includes('POST /services/mvdb/backup'), 'no backup taken');
  assert.equal(appRow('mvapp').status, 'live', 'its app runs again');

  // A deploy of an app that uses it is under way: refused before anything stops.
  const busy = Number(
    reg
      .prepare(
        `INSERT INTO deployments (app_id, status, trigger) SELECT id, 'queued', 'push' FROM apps WHERE slug = 'mvapp'`,
      )
      .run().lastInsertRowid,
  );
  r = await move({});
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_APP_DEPLOYING');
  assert.deepEqual(r.json.params, { app: 'mvapp' });
  reg.prepare(`UPDATE deployments SET status = 'cancelled' WHERE id = ?`).run(busy);

  // The service moves but its app's deploy on the target fails: the app
  // stays (stopped) on the main server, and the original service stays
  // there too, stopped and marked with the move's id. No move removes it.
  restoreFails = false;
  nodeDeployFails = true;
  const ok = agentCalls.length;
  r = await move({});
  assert.equal(r.status, 202, r.text);
  assert.deepEqual(r.json.apps, ['mvapp']);
  const svcMove = () => moves().find((x: { kind: string }) => x.kind === 'service');
  await waitFor(() => svcMove().status !== 'running', 20_000);
  nodeDeployFails = false;
  const half = svcMove();
  assert.equal(half.kind, 'service');
  assert.equal(half.status, 'failed', JSON.stringify(half));
  assert.deepEqual(half.waitingApps, ['mvapp']);
  assert.equal(half.sourceDeleted, false);
  assert.equal(half.marked, true);
  assert.equal(mainMarks.get('services:mvdb'), half.id, 'the original carries the move id');
  assert.equal(svcRow('mvdb').server_id, nodeId);
  assert.match(
    svcRow('mvdb').status_message,
    /The original of the service is kept on Main server, stopped; it can be removed once that is sorted out\./,
  );
  assert.equal(appRow('mvapp').server_id, null);
  assert.equal(appRow('mvapp').status, 'stopped');
  const frozen = agentCalls.slice(ok);
  // Write fence: the app and its workers stop before the backup.
  assert.ok(
    frozen.indexOf('PUT /apps/mvapp/workers') >= 0 &&
      frozen.indexOf('PUT /apps/mvapp/workers') < frozen.indexOf('POST /services/mvdb/backup'),
    frozen.join('\n'),
  );
  assert.ok(!frozen.includes('DELETE /services/mvdb'), 'the original stays');
  // The original's port stays held while it is kept (nobody else can take it).
  const heldPort = half.ports.a;
  assert.ok(
    reg
      .prepare('SELECT 1 FROM port_reservations WHERE port = ? AND until > ?')
      .get(heldPort, Date.now() + 365 * 86400_000),
    'port held',
  );

  // Shown as kept, with what it waits for; removing it is refused meanwhile.
  const kept = async (q: string) => (await call(`/api/moves/kept${q}`, { cookie: admin })).json.kept;
  let k = await kept('?kind=service&slug=mvdb');
  assert.equal(k.length, 1);
  assert.equal(k[0].id, half.id);
  assert.equal(k[0].role, 'original');
  assert.equal(k[0].server, 'Main server');
  assert.equal(k[0].stopped, true);
  assert.deepEqual(k[0].removeBlockers, [
    { code: 'MOVE_KEPT_APPS_BEHIND', params: { apps: 'mvapp', server: 'Main server' } },
  ]);
  assert.equal((await call('/api/moves/kept', { cookie: member })).status, 403);
  // The copy the removal was confirmed for: its role and server, as the list shows them.
  type Target = { role?: string; server?: number | null };
  const removeKept = (id: string, confirm: string, target: Target, cookie = admin) =>
    call(`/api/moves/${id}/kept`, { method: 'DELETE', cookie, body: { confirm, ...target } });
  const onMain = { role: 'original', server: null };
  const startOriginal = (id: string, confirm: string) =>
    call(`/api/moves/${id}/start-original`, { method: 'POST', cookie: admin, body: { confirm } });
  assert.equal((await removeKept(half.id, 'mvdb', onMain, member)).status, 403);
  r = await removeKept(half.id, 'wrong', onMain);
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.code, 'MOVE_KEPT_CONFIRM_MISMATCH');
  r = await removeKept(half.id, 'mvdb', onMain);
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_KEPT_APPS_BEHIND');
  assert.ok(!agentCalls.includes('DELETE /services/mvdb'), 'nothing removed');

  // Not while disaster recovery has not brought its service back (held): the
  // move is refused, and a hold that comes while the move runs cancels its
  // own deploy on the target (the app stays where it was).
  const appMove = () => moves().find((x: { kind: string; slug: string }) => x.kind === 'app' && x.slug === 'mvapp');
  const holdMvdb = (on: boolean) =>
    reg.prepare('UPDATE services SET recovery_hold = ? WHERE slug = ?').run(on ? 1 : 0, 'mvdb');
  holdMvdb(true);
  r = await call('/api/apps/mvapp/move', { method: 'POST', cookie: admin, body: { server: 'mvnode' } });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'APP_RECOVERY_INCOMPLETE');
  holdMvdb(false);
  {
    let letEnv = () => {};
    fake.agentHold = { call: 'GET /apps/mvapp/env', until: new Promise<void>((go) => (letEnv = go)) };
    const envAt = agentCalls.length;
    const pending = call('/api/apps/mvapp/move', { method: 'POST', cookie: admin, body: { server: 'mvnode' } });
    await waitFor(() => agentCalls.slice(envAt).includes('GET /apps/mvapp/env'));
    holdMvdb(true);
    fake.agentHold = null;
    letEnv();
    r = await pending;
    assert.equal(r.status, 202, r.text);
    await waitFor(() => appMove()?.status === 'failed', 20_000);
    const dep = reg.prepare('SELECT status, error FROM deployments WHERE id = ?').get(r.json.deploymentId) as {
      status: string;
      error: string;
    };
    assert.equal(dep.status, 'cancelled');
    assert.match(dep.error, /disaster recovery did not bring back service mvdb/);
    assert.equal(appRow('mvapp').server_id, null, 'back where it was');
    holdMvdb(false);
  }

  // The app follows on its own: the original service is still kept (only an
  // admin removes it), and the app's own original stops on the main server.
  const follow = agentCalls.length;
  const actionsBefore = containerActions.length;
  r = await call('/api/apps/mvapp/move', { method: 'POST', cookie: admin, body: { server: 'mvnode' } });
  assert.equal(r.status, 202, r.text);
  await waitFor(() => appMove()?.status === 'done' && appMove()?.sourceStopped === true, 20_000);
  assert.equal(svcRow('mvdb').server_id, nodeId);
  assert.equal(svcRow('mvdb').status, 'running');
  assert.equal(appRow('mvapp').server_id, nodeId);
  assert.equal(appRow('mvapp').status, 'live');
  await waitFor(() => moves().find((x: { id: string }) => x.id === half.id).waitingApps.length === 0);
  assert.ok(!agentCalls.slice(follow).includes('DELETE /services/mvdb'), 'the original service is kept');
  assert.ok(!agentCalls.slice(ok).includes('DELETE /apps/mvapp'), 'the original app is kept');
  assert.ok(containerActions.slice(actionsBefore).includes('mvapp stop'), 'the original app stopped');
  assert.match(appMove().message, /The original is kept on Main server, stopped, until you remove it\./);
  // Its proxy wait was recorded with the switch (restart-safe) and cleared once the original stopped.
  assert.equal(appMove().waitingProxy, false);
  assert.equal(mainMarks.get('apps:mvapp'), appMove().id);
  // Same passwords there: its .env went along and the agent created it from it.
  assert.equal(createBodies.at(-1).restoreEnv, true);
  assert.match(nodeEnv.get('mvdb') ?? '', /^POSTGRES_PASSWORD=pw-mvdb$/m);
  k = await kept('?kind=service&slug=mvdb');
  assert.deepEqual(k[0].removeBlockers, [], 'nothing depends on it any more');
  // Neither can be started again: the app did not move with this service
  // move, and the app's own original needs its service on the main server.
  assert.deepEqual(k[0].startBlockers, [{ code: 'MOVE_ORIGINAL_APPS_CANNOT_RETURN', params: { apps: 'mvapp' } }]);
  r = await startOriginal(half.id, 'mvdb');
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_ORIGINAL_APPS_CANNOT_RETURN');
  const appKept = (await kept('?kind=app&slug=mvapp'))[0];
  assert.deepEqual(appKept.startBlockers, [
    { code: 'MOVE_ORIGINAL_SERVICES_ELSEWHERE', params: { services: 'mvdb', server: 'Main server' } },
  ]);

  // Moving it back onto its kept original is refused: remove it (or start it) first.
  r = await call('/api/services/mvdb/move', { method: 'POST', cookie: admin, body: { server: 'main', identity: KEY } });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_DESTINATION_KEPT');
  // (its app's original is kept there too)
  assert.deepEqual(r.json.params, { slug: 'mvapp', server: 'Main server' });

  // "Remove original": only the folder carrying the move's mark goes. A copy
  // that replaced it under the same name (no mark) is refused by the agent.
  mainMarks.set('apps:mvapp', 'app-mvapp-someone-else');
  r = await removeKept(appKept.id, 'mvapp', onMain);
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_ORIGIN_MISMATCH');
  assert.equal((await kept('?kind=app&slug=mvapp')).length, 1, 'still kept');
  mainMarks.set('apps:mvapp', appKept.id);
  r = await removeKept(appKept.id, 'mvapp', onMain);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(mainOriginDeletes.at(-1), { path: '/apps/mvapp', body: { origin: appKept.id } });
  // A confirmation names the copy: without it, or for another one, nothing is removed.
  for (const target of [
    {},
    { role: 'original' },
    { role: 'copy', server: null },
    { role: 'original', server: nodeId },
  ]) {
    r = await removeKept(half.id, 'mvdb', target);
    assert.equal(r.status, 409, r.text);
    assert.equal(r.json.code, 'MOVE_KEPT_CHANGED');
    assert.deepEqual(r.json.params, { server: 'Main server' });
  }
  r = await removeKept(half.id, 'mvdb', onMain);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(mainOriginDeletes.at(-1), { path: '/services/mvdb', body: { confirm: 'mvdb', origin: half.id } });
  assert.equal(moves().find((x: { id: string }) => x.id === half.id).sourceDeleted, true);
  assert.deepEqual(await kept('?slug=mvdb'), []);
  assert.ok(!reg.prepare('SELECT 1 FROM port_reservations WHERE port = ?').get(heldPort), 'its port is free again');
  r = await removeKept(half.id, 'mvdb', onMain);
  assert.equal(r.status, 404);
  assert.equal(r.json.code, 'MOVE_KEPT_NOT_FOUND');
  const audits = (
    reg.prepare(`SELECT action, target FROM audit WHERE action LIKE '%.move.remove_kept'`).all() as {
      action: string;
      target: string;
    }[]
  ).map((x) => `${x.action} ${x.target}`);
  assert.deepEqual(audits.sort(), ['app.move.remove_kept mvapp', 'service.move.remove_kept mvdb']);

  // Back to the main server, where an interrupted move had left its
  // unfinished copy (its journal record and receipt vouch for it): that copy
  // goes first. The app goes with the service.
  const journal = moves();
  journal.unshift({
    id: 'leftover-mvdb-k1-aaaaaa',
    kind: 'service',
    slug: 'mvdb',
    from: nodeId,
    to: null,
    fromName: 'mvnode',
    toName: 'main',
    phase: 'restore',
    status: 'interrupted',
    created: true,
    switched: false,
    sourceStopped: true,
    sourceDeleted: false,
    stoppedApps: [],
    receipts: true,
    startedAt: new Date().toISOString(),
  });
  reg.prepare(`UPDATE kv SET value = ? WHERE key = 'moves'`).run(JSON.stringify(journal));
  fakeServices.set('mvdb', { template: 'postgres', port: 55555, public: false, url: '' });
  const back = agentCalls.length;
  const backN = seenN.length;
  r = await call('/api/services/mvdb/move', { method: 'POST', cookie: admin, body: { server: 'main', identity: KEY } });
  assert.equal(r.status, 202, r.text);
  const backMove = () =>
    moves().find(
      (x: { id: string; kind: string; to: number | null }) =>
        x.kind === 'service' && x.to === null && x.id !== 'leftover-mvdb-k1-aaaaaa',
    );
  await waitFor(() => backMove()?.status === 'done', 20_000);
  const backCalls = agentCalls.slice(back);
  assert.ok(
    backCalls.indexOf('DELETE /services/mvdb') < backCalls.indexOf('POST /services/mvdb'),
    backCalls.join('\n'),
  );
  assert.equal(moves().find((x: { id: string }) => x.id === 'leftover-mvdb-k1-aaaaaa').created, false);
  assert.equal(svcRow('mvdb').server_id, null);
  await waitFor(() => appRow('mvapp').server_id === null && appRow('mvapp').status === 'live', 20_000);
  const bm = backMove();
  assert.equal(nodeMarks.get('services:mvdb'), bm.id);
  assert.equal(bm.waitingProxy, false, 'no address to wait for');
  assert.ok(
    !seenN.slice(backN).some((c) => c === 'DELETE /services/mvdb' || c === 'DELETE /apps/mvapp'),
    'originals kept on mvnode',
  );
  k = await kept('?slug=mvapp');
  assert.equal(k.length, 1);
  assert.equal(k[0].withService, 'mvdb', 'it moved with the service');
  assert.equal(k[0].server, 'mvnode');

  // The move turned out wrong: "Start original again". The moved copies
  // stop on the main server (kept), Hangar points at the originals on
  // mvnode again, and they start there. The app went along with the service.
  k = await kept('?kind=service&slug=mvdb');
  assert.deepEqual(k[0].startBlockers, []);
  const svcPortOnMain = svcRow('mvdb').port;
  const appOnMain = appMove();
  const recordOf = (id: string) => moves().find((x: { id: string }) => x.id === id);
  // The original there is not the one this move kept (a rebuilt server, a
  // same-named copy put there since): refused before anything stops or switches.
  nodeMarks.set('services:mvdb', 'service-mvdb-someone-else');
  let rev = agentCalls.length;
  seenN.length = 0;
  r = await startOriginal(bm.id, 'mvdb');
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_ORIGINAL_UNVERIFIED');
  assert.equal(r.json.params.server, 'mvnode');
  assert.deepEqual(
    agentCalls.slice(rev).filter((c) => !c.startsWith('GET')),
    [],
    'nothing stopped on the main server',
  );
  assert.deepEqual(seenN, ['POST /origins/services/mvdb/verify']);
  assert.equal(svcRow('mvdb').server_id, null);
  assert.equal(recordOf(bm.id).status, 'done');
  nodeMarks.set('services:mvdb', bm.id);
  // The original does not start there: Hangar points at it again (the moved
  // copy stopped) and says it failed; the moved copy, the only one that ran,
  // cannot be removed until the original runs.
  nodeStartFails = true;
  rev = agentCalls.length;
  seenN.length = 0;
  r = await startOriginal(bm.id, 'mvdb');
  nodeStartFails = false;
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.started, false);
  assert.match(r.json.message, /did not start there: start it/);
  assert.equal(svcRow('mvdb').status, 'error');
  assert.equal(recordOf(bm.id).status, 'failed');
  k = await kept('?slug=mvdb');
  assert.equal(k[0].role, 'copy');
  assert.deepEqual(k[0].removeBlockers, [{ code: 'MOVE_KEPT_ORIGINAL_NOT_RUNNING', params: { server: 'mvnode' } }]);
  const copyOnMain = { role: 'copy', server: null };
  r = await removeKept(bm.id, 'mvdb', copyOnMain);
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_KEPT_ORIGINAL_NOT_RUNNING');
  assert.ok(!agentCalls.slice(rev).some((c) => c.startsWith('DELETE')), 'the moved copy stays');
  // Started there by hand: from now on it is the copy in use.
  r = await call('/api/services/mvdb/actions/start', { method: 'POST', cookie: admin });
  assert.equal(r.status, 200, r.text);
  await waitFor(() => svcRow('mvdb').status === 'running');
  const revCalls = agentCalls.slice(rev);
  assert.ok(
    revCalls.some((c) => /^POST \/apps\/mvapp\/containers\/.*\/stop$/.test(c)),
    revCalls.join('\n'),
  );
  assert.ok(revCalls.includes('POST /services/mvdb/actions/stop'), 'the moved copy stops');
  assert.ok(!revCalls.some((c) => c.startsWith('DELETE')), 'nothing removed');
  assert.ok(seenN.includes('POST /services/mvdb/actions/start'), seenN.join('\n'));
  assert.ok(
    seenN.some((c) => /^POST \/apps\/mvapp\/containers\/.*\/start$/.test(c)),
    'its app starts there',
  );
  assert.equal(svcRow('mvdb').server_id, nodeId);
  assert.equal(svcRow('mvdb').status, 'running');
  assert.equal(appRow('mvapp').server_id, nodeId);
  assert.equal(appRow('mvapp').status, 'live');
  assert.ok(appOnMain);
  k = await kept('?slug=mvdb');
  assert.equal(k.length, 1);
  assert.equal(k[0].role, 'copy');
  assert.equal(k[0].server, 'Main server');
  assert.equal(k[0].startBlockers, null);
  // The copy on the main server keeps its port until it is removed.
  assert.ok(reg.prepare('SELECT 1 FROM port_reservations WHERE port = ?').get(svcPortOnMain));
  // A stale record (as a late settling from before the switch back would
  // have written it) calls the original on mvnode the kept copy: it is the
  // one Hangar points at, so it is never removed, whatever the record says.
  const reverted = recordOf(bm.id);
  reg
    .prepare(`UPDATE kv SET value = ? WHERE key = 'moves'`)
    .run(
      JSON.stringify(
        moves().map((x: { id: string }) =>
          x.id === bm.id ? { ...reverted, switched: true, reverted: false, status: 'done' } : x,
        ),
      ),
    );
  k = await kept('?kind=service&slug=mvdb');
  assert.equal(k[0].role, 'original');
  assert.deepEqual(k[0].removeBlockers, [{ code: 'MOVE_KEPT_ACTIVE', params: { server: 'mvnode' } }]);
  seenN.length = 0;
  r = await removeKept(bm.id, 'mvdb', { role: k[0].role, server: k[0].serverId });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_KEPT_ACTIVE');
  assert.ok(!seenN.some((c) => c.startsWith('DELETE')), 'the copy in use is not touched');
  reg
    .prepare(`UPDATE kv SET value = ? WHERE key = 'moves'`)
    .run(JSON.stringify(moves().map((x: { id: string }) => (x.id === bm.id ? reverted : x))));
  // "Remove original" confirmed before the switch back (the original on
  // mvnode then) never removes the moved copy the move keeps now, though
  // that one could go: the confirmation was for the other copy.
  seenN.length = 0;
  const removedBefore = agentCalls.length;
  r = await removeKept(bm.id, 'mvdb', { role: 'original', server: nodeId });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_KEPT_CHANGED');
  assert.deepEqual(r.json.params, { server: 'Main server' });
  assert.ok(!agentCalls.slice(removedBefore).some((c) => c.startsWith('DELETE')), 'the moved copy stays');
  assert.ok(!seenN.some((c) => c.startsWith('DELETE')), 'the original in use is not touched');
  assert.equal((await kept('?slug=mvdb')).length, 1);
  r = await removeKept(bm.id, 'mvdb', copyOnMain);
  assert.equal(r.status, 200, r.text);
  assert.ok(agentCalls.slice(rev).includes('DELETE /services/mvdb'));
  assert.deepEqual(await kept('?slug=mvdb'), []);
  assert.equal((await kept('?slug=mvapp')).length, 0, "the app's copy went with it");

  // A project stops completely before its backup (its database alone runs
  // for the dump); a copy on the target that is not Hangar's is refused.
  const pc = await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Move me', slug: 'mvproj', domain: 'mvproj.example.com' },
  });
  assert.ok(pc.status < 300, pc.text);
  await waitFor(async () =>
    (await call('/api/projects', { cookie: admin })).json.projects.some(
      (x: { slug: string; status: string }) => x.slug === 'mvproj' && x.status === 'running',
    ),
  );
  const pmove = () =>
    call('/api/projects/mvproj/move', { method: 'POST', cookie: admin, body: { server: 'mvnode', identity: KEY } });
  nodeHas.add('projects:mvproj');
  const pAt = agentCalls.length;
  r = await pmove();
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_DESTINATION_EXISTS');
  assert.ok(!agentCalls.slice(pAt).some((c) => /mvproj\/(actions|backup)/.test(c)));
  nodeHas.delete('projects:mvproj');
  // PITR state that cannot be read: refused before anything changes ("unknown" is not "off").
  fake.pitrOn = true;
  fake.pitrStatusFails = true;
  const pUnknown = agentCalls.length;
  r = await pmove();
  fake.pitrStatusFails = false;
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_PITR_UNKNOWN');
  assert.ok(!agentCalls.slice(pUnknown).some((c) => /mvproj\/(actions|backup)/.test(c)));
  // Customized Auth e-mails an older Hangar there does not bring back: the same.
  mailStores.mvproj = { recovery: { subject: 'Reset it' } };
  r = await pmove();
  assert.equal(r.status, 202, r.text);
  await waitFor(() => moves()[0].status !== 'running', 20_000);
  delete mailStores.mvproj;
  assert.equal(moves()[0].status, 'failed');
  assert.match(moves()[0].message, /did not bring back the 1 customized Auth e-mail/);
  assert.equal(
    (reg.prepare(`SELECT server_id FROM projects WHERE slug = 'mvproj'`).get() as { server_id: number | null })
      .server_id,
    null,
  );
  await waitFor(async () => (await call('/api/projects/mvproj', { cookie: admin })).json.project.status === 'running');
  // An agent there that cannot accept a move's restore strictly: the move
  // stops before the switch, the project stays and starts again.
  nodeNotStrict = true;
  r = await pmove();
  assert.equal(r.status, 202, r.text);
  await waitFor(() => moves()[0].status !== 'running', 20_000);
  nodeNotStrict = false;
  assert.equal(moves()[0].status, 'failed');
  assert.match(moves()[0].message, /cannot check a move's restore strictly; update Hangar on that server/);
  assert.equal(
    (reg.prepare(`SELECT server_id FROM projects WHERE slug = 'mvproj'`).get() as { server_id: number | null })
      .server_id,
    null,
  );
  assert.ok(!nodeHas.has('projects:mvproj'), 'the copy it made goes');
  assert.equal(restoreBodies.at(-1).strict, true);
  // While it moves (its restore on the target takes a while), nothing else
  // may start, stop or change it: the source stays stopped.
  let letGo = () => {};
  restoreHold = new Promise<void>((ok) => (letGo = ok));
  // Restored on the target, but the target's proxy does not take its
  // address, and PITR cannot be turned on there: the original stays
  // (stopped); it can only be removed once a later sync confirms the
  // address and PITR runs there.
  nodeProxyFails = true;
  nodePitrFails = true;
  const pOk = agentCalls.length;
  r = await pmove();
  assert.equal(r.status, 202, r.text);
  await waitFor(() => restoreBodies.length >= 2 && moves()[0].phase === 'restore');
  for (const act of ['start', 'restart', 'stop']) {
    const x = await call(`/api/projects/mvproj/actions/${act}`, { method: 'POST', cookie: admin });
    assert.equal(x.status, 409, x.text);
    assert.equal(x.json.code, 'PROJECT_BUSY');
  }
  // An ordinary backup too (it would start the stopped database); the
  // move's own backup, before the restore, was let through.
  const bx = await call('/api/projects/mvproj/backups', { method: 'POST', cookie: admin });
  assert.equal(bx.status, 409, bx.text);
  assert.equal(bx.json.code, 'PROJECT_BUSY');
  assert.equal(agentCalls.slice(pOk).filter((c) => c === 'POST /projects/mvproj/backup').length, 1);
  assert.ok(!agentCalls.slice(pOk).includes('POST /projects/mvproj/actions/start'), 'the source was not reopened');
  // Switched, while PITR is being turned on there: what the original waits
  // for is already in the journal (written with the switch), so a restart
  // of the core right now would not let it be removed.
  let pitrGo = () => {};
  nodePitrHold = new Promise<void>((ok) => (pitrGo = ok));
  const nAt = seenN.length;
  restoreHold = null;
  letGo();
  await waitFor(() => seenN.slice(nAt).includes('PUT /projects/mvproj/pitr'), 20_000);
  const mid = moves()[0];
  assert.equal(mid.status, 'running');
  assert.equal(mid.switched, true);
  assert.equal(mid.waitingPitr, true);
  assert.equal(mid.waitingProxy, true);
  {
    const { reconcileMoves, keptCopy } = await import('../../src/servers/move-journal.ts');
    const mem = new DatabaseSync(':memory:');
    mem.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)');
    mem.exec('CREATE TABLE projects (slug TEXT, server_id INTEGER, status_message TEXT)');
    mem.prepare(`INSERT INTO projects (slug, server_id) VALUES ('mvproj', ?)`).run(mid.to);
    mem.prepare(`INSERT INTO kv (key, value) VALUES ('moves', ?)`).run(JSON.stringify([mid]));
    const [after] = reconcileMoves(mem);
    assert.equal(after.status, 'interrupted');
    assert.equal(keptCopy(after)?.role, 'original');
    assert.equal(after.waitingPitr, true);
    assert.equal(after.waitingProxy, true);
    assert.match(after.message ?? '', /Point-in-time recovery may not be on there yet/);
    mem.close();
  }
  nodePitrHold = null;
  pitrGo();
  await waitFor(() => moves()[0].status !== 'running', 20_000);
  const pm = moves()[0];
  assert.equal(pm.status, 'failed', JSON.stringify(pm));
  assert.equal(pm.waitingProxy, true);
  assert.equal(pm.waitingPitr, true);
  assert.equal(pm.sourceDeleted, false);
  assert.ok(!agentCalls.slice(pOk).includes('DELETE /projects/mvproj'), 'the original stays');
  assert.match(
    (reg.prepare(`SELECT status_message FROM projects WHERE slug = 'mvproj'`).get() as { status_message: string })
      .status_message,
    /its address did not follow yet: the proxy on mvnode did not take the change .*\. Point-in-time recovery could not be turned on on mvnode: .*backup storage unreachable.* earlier archive period.* The original is kept on Main server, stopped; it can be removed once the address follows and point-in-time recovery runs there\./,
  );
  k = await kept('?kind=project&slug=mvproj');
  assert.deepEqual(
    k[0].removeBlockers.map((b: { code: string }) => b.code),
    ['MOVE_KEPT_PROXY', 'MOVE_KEPT_PITR'],
  );
  // The proxy works again; a later settling (here: after an app's deletion)
  // sees it. Still nothing is removed by itself.
  nodeProxyFails = false;
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: admin,
        body: { name: 'mvtmp', slug: 'mvtmp', repoUrl: 'acme/web', domain: 'mvtmp.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('mvtmp', admin, (j) => j.app.status === 'live');
  assert.equal(
    (await call('/api/apps/mvtmp', { method: 'DELETE', cookie: admin, body: { confirm: 'mvtmp' } })).status,
    200,
  );
  // The address followed, but PITR does not run on the target yet: still
  // kept, and removing it is refused until it does.
  await waitFor(() => moves().find((x: { id: string }) => x.id === pm.id).waitingProxy === false, 20_000);
  assert.ok(!agentCalls.slice(pOk).includes('DELETE /projects/mvproj'), 'still kept');
  r = await removeKept(pm.id, 'mvproj', onMain);
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_KEPT_PITR');
  assert.deepEqual(r.json.params, { server: 'mvnode' });
  // Turned on there (with its base): it can be removed now, but nothing
  // removes it by itself.
  nodePitrFails = false;
  assert.equal(
    (await call('/api/projects/mvproj/pitr', { method: 'PUT', cookie: admin, body: { enabled: true } })).status,
    200,
  );
  assert.ok(!agentCalls.slice(pOk).includes('DELETE /projects/mvproj'), 'still kept');
  const pCalls = agentCalls.slice(pOk);
  const stopAt = pCalls.indexOf('POST /projects/mvproj/actions/stop');
  assert.ok(stopAt >= 0 && stopAt < pCalls.indexOf('POST /projects/mvproj/backup'), pCalls.join('\n'));
  assert.equal(
    (reg.prepare(`SELECT server_id FROM projects WHERE slug = 'mvproj'`).get() as { server_id: number }).server_id,
    nodeId,
  );
  // MCP: listed with its server; removed with the slug as confirmation.
  const mtok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'moves' } })).json.token;
  const mtool = async (name: string, args: Record<string, unknown>) => {
    const x = (await mcp(mtok, 'tools/call', { name, arguments: args })).json.result;
    return { error: x.isError === true, text: x.content[0].text as string };
  };
  const listed = await mtool('hangar_moved_originals', { kind: 'project' });
  assert.equal(listed.error, false, listed.text);
  const mine = JSON.parse(listed.text).kept.find((x: { id: string }) => x.id === pm.id);
  assert.equal(mine.server, 'Main server');
  assert.equal(mine.role, 'original');
  assert.deepEqual(mine.removeBlockers, []);
  const wrong = await mtool('hangar_moved_original_manage', { move_id: pm.id, action: 'remove', confirm: 'nope' });
  assert.equal(wrong.error, true);
  // The copy it names must be the one the move keeps.
  const other = await mtool('hangar_moved_original_manage', {
    move_id: pm.id,
    action: 'remove',
    confirm: 'mvproj',
    role: 'copy',
    server_id: nodeId,
  });
  assert.equal(other.error, true);
  assert.match(other.text, /What this move keeps has changed/);
  const gone = await mtool('hangar_moved_original_manage', {
    move_id: pm.id,
    action: 'remove',
    confirm: 'mvproj',
    role: mine.role,
    server_id: mine.serverId,
  });
  assert.equal(gone.error, false, gone.text);
  assert.deepEqual(mainOriginDeletes.at(-1), { path: '/projects/mvproj', body: { confirm: 'mvproj', origin: pm.id } });
  assert.deepEqual(await kept('?kind=project&slug=mvproj'), []);

  // An app with persistent folders: it stops, a fresh backup of them is
  // restored on the target, then it is built there.
  {
    const slug = 'mvfold';
    const c = await call('/api/apps', {
      method: 'POST',
      cookie: admin,
      body: { name: slug, slug, repoUrl: 'acme/web', domain: `${slug}.example.com`, folders: ['/data'] },
    });
    assert.equal(c.status, 201, c.text);
    await waitApp(slug, admin, (j) => j.app.status === 'live');
    const data = [
      { path: '/data', bytes: 10, used: true },
      // Taken off the list earlier; one of them inside a folder in use.
      { path: '/old', bytes: 5, used: false },
      { path: '/data/cache', bytes: 5, used: false },
    ];
    appFolderData.set(slug, data);
    const go = (body: object = { identity: KEY }) =>
      call(`/api/apps/${slug}/move`, { method: 'POST', cookie: admin, body: { server: 'mvnode', ...body } });
    const last = () => moves().find((x: { kind: string; slug: string }) => x.kind === 'app' && x.slug === slug);
    const failure = () =>
      (
        reg
          .prepare(
            `SELECT d.error FROM deployments d JOIN apps a ON a.id = d.app_id WHERE a.slug = ? ORDER BY d.id DESC LIMIT 1`,
          )
          .get(slug) as { error: string }
      ).error;
    const actions = () => containerActions.filter((x) => x.startsWith(`${slug} `));

    // Refused with nothing stopped: no key, or a server that does not know persistent folders.
    const quiet = actions().length;
    r = await go({});
    assert.deepEqual([r.status, r.json.code], [400, 'MOVE_BACKUP_KEY_REQUIRED'], r.text);
    nodeNoFolders = true;
    r = await go();
    assert.deepEqual([r.status, r.json.code, r.json.params], [409, 'MOVE_TARGET_OUTDATED', { server: 'mvnode' }]);
    nodeNoFolders = false;
    // Disaster recovery has not brought its folders back: it would start with empty ones there.
    appFolderData.delete(slug);
    reg.prepare('UPDATE apps SET folders_hold = 1 WHERE slug = ?').run(slug);
    r = await go();
    assert.deepEqual([r.status, r.json.code], [409, 'APP_RECOVERY_INCOMPLETE'], r.text);
    reg.prepare('UPDATE apps SET folders_hold = 0 WHERE slug = ?').run(slug);
    appFolderData.set(slug, data);
    assert.equal(last(), undefined);
    assert.equal(actions().length, quiet);

    // Whatever fails, it runs again where it was, and its page says why.
    for (const [set, why] of [
      [
        (on: boolean) => (fake.appFoldersFail = on ? 'backup' : null),
        /the backup of its persistent folders failed: .*full/,
      ],
      [(on: boolean) => (folderRestoreFails = on), /the backup is damaged/],
      [(on: boolean) => (nodeDeployFails = on), /build failed/],
    ] as const) {
      const before = { actions: actions().length, id: last()?.id };
      set(true);
      seenN.length = 0;
      r = await go();
      assert.equal(r.status, 202, r.text);
      assert.equal(r.json.deploymentId, null, 'its folders come first');
      await waitFor(() => last()?.id !== before.id && last()?.status === 'failed', 20_000);
      set(false);
      assert.deepEqual(actions().slice(before.actions), [`${slug} stop`, `${slug} start`], String(why));
      assert.deepEqual({ ...appRow(slug) }, { status: 'live', server_id: null });
      assert.match(failure(), why);
      assert.ok(seenN.includes(`DELETE /apps/${slug}`), 'the unfinished copy goes');
      assert.deepEqual([last().sourceStopped, last().stoppedApps], [false, []]);
    }

    // Stopped before the move: a failure leaves it stopped, and says so.
    assert.equal((await call(`/api/apps/${slug}/actions/stop`, { method: 'POST', cookie: admin })).status, 200);
    const wasStopped = { actions: actions().length, id: last().id };
    nodeDeployFails = true;
    assert.equal((await go()).status, 202);
    await waitFor(() => last().id !== wasStopped.id && last().status === 'failed', 20_000);
    nodeDeployFails = false;
    assert.equal(appRow(slug).status, 'stopped');
    assert.equal(actions().length, wasStopped.actions);
    assert.equal((await call(`/api/apps/${slug}/actions/start`, { method: 'POST', cookie: admin })).status, 200);

    // It moves. Meanwhile its page says so and nothing else touches it.
    let letRestore = () => {};
    folderHold = new Promise<void>((ok) => (letRestore = ok));
    folderRestores.length = 0;
    seenN.length = 0;
    const from = agentCalls.length;
    r = await go();
    assert.equal(r.status, 202, r.text);
    await waitFor(() => folderRestores.length === 1);
    const during = (await call(`/api/apps/${slug}`, { cookie: admin })).json.app;
    assert.deepEqual(during.moving, { to: 'mvnode', stopped: true });
    assert.equal(last().phase, 'restore');
    for (const what of ['folders/backups', 'deploy'])
      assert.equal((await call(`/api/apps/${slug}/${what}`, { method: 'POST', cookie: admin })).status, 409, what);
    assert.equal((await go()).json.code, 'MOVE_IN_PROGRESS');
    letRestore();
    folderHold = null;
    await waitFor(() => last().status === 'done', 20_000);
    assert.deepEqual(folderRestores, [
      { source: `_apps/${slug}/2026-12-20/003000Z`, identity: KEY, folders: ['/data', '/old'] },
    ]);
    const mine = agentCalls.slice(from);
    const stopped = mine.findIndex((x) => /^POST \/apps\/mvfold\/containers\/.*\/stop$/.test(x));
    assert.ok(stopped >= 0 && stopped < mine.indexOf(`POST /apps/${slug}/folders/backup`), mine.join('\n'));
    assert.deepEqual(appFolderCalls.at(-1)!.body, { all: true });
    assert.ok(seenN.indexOf(`POST /apps/${slug}/folders/restore`) < seenN.indexOf(`POST /apps/${slug}/deploy`));
    assert.deepEqual({ ...appRow(slug) }, { status: 'live', server_id: nodeId });
    assert.equal((await call(`/api/apps/${slug}`, { cookie: admin })).json.app.moving, null);
    assert.ok(!mine.includes(`DELETE /apps/${slug}`), 'the original is kept');
    assert.doesNotMatch(JSON.stringify(moves()), /MOVETESTKEY/, 'the key is not recorded');
    appFolderData.delete(slug);
    reg.prepare('DELETE FROM apps WHERE slug = ?').run(slug);
  }

  reg.prepare(`DELETE FROM projects WHERE slug = 'mvproj'`).run();
  reg.prepare(`DELETE FROM apps WHERE slug = 'mvapp'`).run();
  reg.prepare(`DELETE FROM services WHERE slug IN ('mvdb', 'mvcache')`).run();
  reg.close();
  ws.close();
  fake.backupConfigured = false;
});

test('moves: a move recorded as running fences its resource for every other operation (any process)', async () => {
  const reg = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  const before = (reg.prepare(`SELECT value FROM kv WHERE key = 'moves'`).get() as { value: string } | undefined)
    ?.value;
  let r = await call('/api/services', {
    method: 'POST',
    cookie: admin,
    body: { template: 'postgres', slug: 'fencedb' },
  });
  assert.equal(r.status, 201, r.text);
  r = await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Fenced', slug: 'fenced', domain: 'fenced.example.com' },
  });
  assert.ok(r.status < 300, r.text);
  await waitFor(
    () =>
      (reg.prepare(`SELECT status FROM services WHERE slug = 'fencedb'`).get() as { status: string }).status ===
        'running' &&
      (reg.prepare(`SELECT status FROM projects WHERE slug = 'fenced'`).get() as { status: string }).status ===
        'running',
  );
  r = await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: {
      name: 'fenceapp',
      slug: 'fenceapp',
      repoUrl: 'acme/web',
      domain: 'fenceapp.example.com',
      services: ['fencedb'],
    },
  });
  assert.equal(r.status, 201, r.text);
  await waitApp('fenceapp', admin, (j) => j.app.status === 'live');
  // Moves another process (a ./hangar CLI, or the core before a crash it has
  // not reconciled yet) records as running: only the journal says so.
  const running = (kind: string, slug: string) => ({
    id: `${kind}-${slug}-fence-000001`,
    kind,
    slug,
    from: null,
    to: 99,
    fromName: 'Main server',
    toName: 'elsewhere',
    phase: 'restore',
    status: 'running',
    created: true,
    switched: false,
    sourceStopped: true,
    sourceDeleted: false,
    stoppedApps: [],
    startedAt: new Date().toISOString(),
  });
  // A worker sync already under way when the move's fence comes (it read
  // the app before) does not start the workers behind the fence.
  r = await call('/api/apps/fenceapp/jobs', {
    method: 'POST',
    cookie: admin,
    body: { kind: 'worker', name: 'queue', command: 'node worker.js' },
  });
  assert.equal(r.status, 201, r.text);
  const worker = r.json.job.id;
  let letConn = () => {};
  fake.agentHold = { call: 'GET /services/fencedb/connection', until: new Promise<void>((go) => (letConn = go)) };
  const connAt = agentCalls.length;
  const pendingSync = call(`/api/apps/fenceapp/jobs/${worker}`, {
    method: 'PATCH',
    cookie: admin,
    body: { command: 'node worker.js --fast' },
  });
  await waitFor(() => agentCalls.slice(connAt).includes('GET /services/fencedb/connection'));
  reg
    .prepare(`INSERT INTO kv (key, value) VALUES ('moves', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(JSON.stringify([running('project', 'fenced'), running('service', 'fencedb')]));
  const fencedAt = workerSyncs.length;
  fake.agentHold = null;
  letConn();
  assert.equal((await pendingSync).status, 200);
  assert.deepEqual(
    workerSyncs.slice(fencedAt).filter((x) => x.slug === 'fenceapp' && x.body.workers?.length),
    [],
    'no worker started behind the fence',
  );
  const refused = async (path: string, method: string, code: string, body?: unknown) => {
    const x = await call(path, { method, cookie: admin, body });
    assert.equal(x.status, 409, `${method} ${path}: ${x.text}`);
    assert.equal(x.json.code, code, `${method} ${path}`);
  };
  const calls = agentCalls.length;
  await refused('/api/projects/fenced/actions/start', 'POST', 'PROJECT_BUSY');
  await refused('/api/projects/fenced/actions/restart', 'POST', 'PROJECT_BUSY');
  await refused('/api/projects/fenced', 'DELETE', 'PROJECT_BUSY', { confirm: 'fenced' });
  await refused('/api/projects/fenced/features', 'PUT', 'PROJECT_BUSY', { realtime: false });
  await refused('/api/services/fencedb/actions/start', 'POST', 'SERVICE_BUSY');
  await refused('/api/services/fencedb/public', 'PUT', 'SERVICE_BUSY', { public: true });
  await refused('/api/services/fencedb', 'DELETE', 'SERVICE_BUSY', { confirm: 'fencedb' });
  // Its apps too: they write to it.
  await refused('/api/apps/fenceapp/actions/start', 'POST', 'APP_MOVING');
  await refused('/api/apps/fenceapp/deploy', 'POST', 'APP_MOVING');
  await refused('/api/apps/fenceapp', 'DELETE', 'APP_MOVING', { confirm: 'fenceapp' });
  // An ordinary backup would reopen the frozen original (a volume backup
  // stops the service and starts it again; a project's starts its database).
  await refused('/api/services/fencedb/backups', 'POST', 'SERVICE_BUSY');
  await refused('/api/projects/fenced/backups', 'POST', 'PROJECT_BUSY');
  // From a ./hangar CLI process too (it sees the journal in the registry).
  for (const args of [
    ['service', 'backup', 'admin', 'fencedb'],
    ['backup', 'run', 'admin', 'fenced'],
  ]) {
    const x = await cli(args);
    assert.notEqual(x.code, 0, x.out);
    assert.match(x.out, /Another operation is already running on this (service|project)/, x.out);
  }
  // Which apps use a moving service, and their workers, stay as the move found them.
  await refused('/api/apps/fenceapp', 'PATCH', 'APP_MOVING', { services: [] });
  await refused('/api/apps/fenceapp/jobs', 'POST', 'APP_MOVING', {
    kind: 'worker',
    name: 'queue',
    command: 'node worker.js',
  });
  r = await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: {
      name: 'latecomer',
      slug: 'latecomer',
      repoUrl: 'acme/web',
      domain: 'latecomer.example.com',
      services: ['fencedb'],
    },
  });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'APP_MOVING');
  assert.deepEqual(
    agentCalls.slice(calls).filter((c) => /fenced|fencedb|fenceapp/.test(c) && !c.startsWith('GET')),
    [],
    'nothing reached the agent',
  );
  // Over (or reconciled): back to normal.
  reg.prepare(`UPDATE kv SET value = ? WHERE key = 'moves'`).run(before ?? '[]');
  r = await call('/api/services/fencedb/actions/restart', { method: 'POST', cookie: admin });
  assert.equal(r.status, 200, r.text);
  await waitFor(
    () =>
      (reg.prepare(`SELECT status FROM services WHERE slug = 'fencedb'`).get() as { status: string }).status ===
      'running',
  );
  reg.prepare(`DELETE FROM apps WHERE slug = 'fenceapp'`).run();
  reg.prepare(`DELETE FROM projects WHERE slug = 'fenced'`).run();
  reg.prepare(`DELETE FROM services WHERE slug = 'fencedb'`).run();
  reg.close();
});

test('ports: resources created at the same time never get the same port', async () => {
  const [svcA, appB, svcC] = await Promise.all([
    call('/api/services', { method: 'POST', cookie: admin, body: { template: 'redis', slug: 'portrace-a' } }),
    call('/api/apps', {
      method: 'POST',
      cookie: admin,
      body: { name: 'Port race', slug: 'portrace-b', repoUrl: 'acme/web', domain: 'portrace-b.example.com' },
    }),
    call('/api/services', { method: 'POST', cookie: admin, body: { template: 'redis', slug: 'portrace-c' } }),
  ]);
  for (const r of [svcA, appB, svcC]) assert.ok(r.status < 300, r.text);
  const pdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  const ports = [
    ...(pdb.prepare(`SELECT port AS p FROM services WHERE slug LIKE 'portrace-%'`).all() as { p: number }[]),
    ...(pdb.prepare(`SELECT port_a AS p FROM apps WHERE slug = 'portrace-b'`).all() as { p: number }[]),
    ...(pdb.prepare(`SELECT port_b AS p FROM apps WHERE slug = 'portrace-b'`).all() as { p: number }[]),
  ].map((x) => x.p);
  assert.equal(ports.length, 4);
  assert.equal(new Set(ports).size, 4, `ports: ${ports.join(', ')}`);
  await waitFor(async () =>
    ['portrace-a', 'portrace-c'].every((slug) => {
      const r = pdb.prepare('SELECT status FROM services WHERE slug = ?').get(slug) as { status: string };
      return r.status !== 'creating';
    }),
  );
  pdb.prepare(`DELETE FROM services WHERE slug LIKE 'portrace-%'`).run();
  pdb.close();
  await call('/api/apps/portrace-b', { method: 'DELETE', cookie: admin, body: { confirm: 'portrace-b' } });
});

test("a new project with a deleted one's name is not linked to other people's apps", async () => {
  const reg = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  const user = (email: string, role: string) =>
    Number(
      reg.prepare(`INSERT INTO users (email, password_hash, role) VALUES (?, 'x', ?)`).run(email, role).lastInsertRowid,
    );
  const [ann, ben, boss] = [
    user('ln-ann@example.com', 'member'),
    user('ln-ben@example.com', 'member'),
    user('ln-boss@example.com', 'admin'),
  ];
  let port = 54870;
  const app = (slug: string, owner: number) =>
    reg
      .prepare(
        `INSERT INTO apps (port_a, port_b, slug, name, owner_id, repo_url, status, supabase_project, supabase_secret) VALUES (?, ?, ?, ?, ?, '', 'live', 'ln-shared', 1)`,
      )
      .run(port++, port++, slug, slug, owner);
  app('ln-a', ann);
  app('ln-b', ben);
  app('ln-c', boss);
  const links = () =>
    Object.fromEntries(
      (
        reg
          .prepare(`SELECT slug, supabase_project AS p, supabase_secret AS s FROM apps WHERE slug LIKE 'ln-%'`)
          .all() as {
          slug: string;
          p: string | null;
          s: number;
        }[]
      ).map((r) => [r.slug, `${r.p} ${r.s}`]),
    );
  const create = (owner: number) =>
    reg
      .prepare(
        `INSERT INTO projects (slug, name, gw_port, owner_id, status) VALUES ('ln-shared', 'x', 54869, ?, 'running')`,
      )
      .run(owner);
  // Ben takes the name: Ann's app loses the link with the secret key, Ben's and the admin's keep it.
  create(ben);
  assert.deepEqual(links(), { 'ln-a': 'null 0', 'ln-b': 'ln-shared 1', 'ln-c': 'ln-shared 1' });
  // Deleted and made again by its owner (a restore): still linked.
  reg.prepare(`DELETE FROM projects WHERE slug = 'ln-shared'`).run();
  create(ben);
  assert.equal(links()['ln-b'], 'ln-shared 1');
  reg.prepare(`DELETE FROM projects WHERE slug = 'ln-shared'`).run();
  reg.prepare(`DELETE FROM apps WHERE slug LIKE 'ln-%'`).run();
  reg.prepare(`DELETE FROM users WHERE email LIKE 'ln-%'`).run();
  reg.close();
});
