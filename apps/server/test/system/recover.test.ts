// Boot reconciliation: rows a restart left in a transient state become errors.

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { RESTORE_ALL_KEY, TRANSIENT_STATUSES, reconcileOnBoot, restoreAllState } from '../../src/system/recover.ts';

test('transient projects, services and running backups become errors with a message', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE projects (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '');
    CREATE TABLE services (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '');
    CREATE TABLE backups (id INTEGER PRIMARY KEY, status TEXT, message TEXT NOT NULL DEFAULT '', finished_at TEXT);
  `);
  const p = db.prepare('INSERT INTO projects (slug, status, status_message) VALUES (?, ?, ?)');
  TRANSIENT_STATUSES.forEach((st, i) => p.run(`p${i}`, st, 'working…'));
  p.run('ok-running', 'running', '');
  p.run('ok-stopped', 'stopped', '');
  p.run('ok-error', 'error', 'old error');
  db.prepare(`INSERT INTO services (slug, status) VALUES ('s-creating', 'creating'), ('s-running', 'running')`).run();
  db.prepare(`INSERT INTO backups (status) VALUES ('running'), ('ok'), ('error')`).run();

  const r = reconcileOnBoot(db);
  assert.deepEqual(
    r.projects,
    TRANSIENT_STATUSES.map((_, i) => `p${i}`),
  );
  assert.deepEqual(r.services, ['s-creating']);
  assert.equal(r.backups, 1);

  const rows = db.prepare('SELECT slug, status, status_message FROM projects ORDER BY id').all() as {
    slug: string;
    status: string;
    status_message: string;
  }[];
  for (const row of rows.slice(0, TRANSIENT_STATUSES.length)) {
    assert.equal(row.status, 'error');
    assert.match(row.status_message, /^Interrupted by a restart of Hangar while \w+ing it\./);
  }
  assert.deepEqual(
    rows.slice(TRANSIENT_STATUSES.length).map((x) => [x.slug, x.status, x.status_message]),
    [
      ['ok-running', 'running', ''],
      ['ok-stopped', 'stopped', ''],
      ['ok-error', 'error', 'old error'],
    ],
  );
  const b = db.prepare('SELECT status, message, finished_at FROM backups ORDER BY id').all() as {
    status: string;
    message: string;
    finished_at: string | null;
  }[];
  assert.equal(b[0].status, 'error');
  assert.match(b[0].message, /restart/);
  assert.ok(b[0].finished_at);
  assert.deepEqual(
    b.slice(1).map((x) => x.status),
    ['ok', 'error'],
  );
  // Running it again changes nothing.
  assert.deepEqual(reconcileOnBoot(db), { projects: [], services: [], backups: 0, moves: [], restoreAll: null });
});

test('restore-all: every start before dr apply keeps the "restoring" rows; one while it applies resets and holds them', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE projects (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '', recovery_hold INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE services (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '', recovery_hold INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE backups (id INTEGER PRIMARY KEY, status TEXT, message TEXT NOT NULL DEFAULT '', finished_at TEXT);
  `);
  // As the agent's install step (dr.ts install) leaves the restored registry.
  db.prepare(
    `INSERT INTO projects (slug, status) VALUES ('demo', 'restoring'), ('demo2', 'restoring'), ('half', 'creating')`,
  ).run();
  db.prepare(`INSERT INTO services (slug, status) VALUES ('drdb', 'restoring')`).run();
  db.prepare(`INSERT INTO backups (status) VALUES ('running')`).run();
  db.prepare(`INSERT INTO kv (key, value) VALUES (?, ?)`).run(RESTORE_ALL_KEY, JSON.stringify({ since: 'x' }));
  const statuses = () =>
    [
      ...(db.prepare('SELECT slug, status, recovery_hold AS h FROM projects ORDER BY id').all() as {
        slug: string;
        status: string;
        h: number;
      }[]),
      ...(db.prepare('SELECT slug, status, recovery_hold AS h FROM services ORDER BY id').all() as {
        slug: string;
        status: string;
        h: number;
      }[]),
    ].map((r) => `${r.slug}:${r.status}${r.h ? ':held' : ''}`);
  const marker = () =>
    JSON.parse((db.prepare('SELECT value FROM kv WHERE key = ?').get(RESTORE_ALL_KEY) as { value: string }).value);

  // The core's start by restore-all: dr apply comes next and needs them as they are.
  const first = reconcileOnBoot(db);
  assert.deepEqual(first.restoreAll, { state: 'waiting', projects: ['demo', 'demo2'], services: ['drdb'] });
  assert.deepEqual(first.projects, ['half'], 'other interrupted work is still reset');
  assert.deepEqual(statuses(), ['demo:restoring', 'demo2:restoring', 'half:error', 'drdb:restoring']);
  assert.equal(first.backups, 1);
  assert.equal(marker().since, 'x');
  assert.ok(marker().booted, 'the marker notes that a start has seen it');
  assert.equal(restoreAllState(db), 'waiting');

  // Started again before dr apply (a --resume, a crash): the staged plan stays.
  const second = reconcileOnBoot(db);
  assert.deepEqual(second.restoreAll, { state: 'waiting', projects: ['demo', 'demo2'], services: ['drdb'] });
  assert.deepEqual(statuses(), ['demo:restoring', 'demo2:restoring', 'half:error', 'drdb:restoring']);
  assert.equal(marker().since, 'x');

  // dr apply started (it notes it in the marker), then the core restarted:
  // what is still "restoring" was interrupted, and held until accepted.
  db.prepare('UPDATE kv SET value = ? WHERE key = ?').run(
    JSON.stringify({ ...marker(), applying: 'now' }),
    RESTORE_ALL_KEY,
  );
  assert.equal(restoreAllState(db), 'applying');
  db.prepare(`UPDATE projects SET status = 'running' WHERE slug = 'demo'`).run();
  const third = reconcileOnBoot(db);
  assert.deepEqual(third.restoreAll, { state: 'interrupted', projects: ['demo2'], services: ['drdb'] });
  assert.deepEqual(third.projects, ['demo2']);
  assert.deepEqual(third.services, ['drdb']);
  assert.deepEqual(statuses(), ['demo:running', 'demo2:error:held', 'half:error', 'drdb:error:held']);
  assert.match(
    (db.prepare(`SELECT status_message FROM projects WHERE slug = 'demo2'`).get() as { status_message: string })
      .status_message,
    /^Disaster recovery was interrupted by a restart of Hangar/,
  );
  assert.equal(db.prepare('SELECT value FROM kv WHERE key = ?').get(RESTORE_ALL_KEY), undefined);
  assert.equal(restoreAllState(db), null);

  // Without the marker, a single interrupted restore is reset as before.
  db.prepare(`UPDATE projects SET status = 'restoring' WHERE slug = 'demo'`).run();
  const fourth = reconcileOnBoot(db);
  assert.equal(fourth.restoreAll, null);
  assert.deepEqual(fourth.projects, ['demo']);
  assert.match(
    (db.prepare(`SELECT status_message FROM projects WHERE slug = 'demo'`).get() as { status_message: string })
      .status_message,
    /^Interrupted by a restart of Hangar while restoring it\./,
  );
  assert.deepEqual(statuses()[0], 'demo:error', 'an ordinary restore is not held');

  // A joined server's rebuild (dr.ts startRebuild) holds its rows when it
  // marks them "restoring", without restore-all's marker: a restart in the
  // middle leaves them in error and still held (never served again empty).
  db.prepare(`UPDATE services SET status = 'restoring', recovery_hold = 1 WHERE slug = 'drdb'`).run();
  const fifth = reconcileOnBoot(db);
  assert.equal(fifth.restoreAll, null);
  assert.deepEqual(fifth.services, ['drdb']);
  assert.equal(statuses()[3], 'drdb:error:held');
});

test('interrupted moves: a message per resource, apps back on their server, leftovers known', async () => {
  const { writeMove, readMoves, leftoverOf, leftoverGone, keptOn, keptCopy } =
    await import('../../src/servers/move-journal.ts');
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE projects (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '');
    CREATE TABLE services (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '');
    CREATE TABLE backups (id INTEGER PRIMARY KEY, status TEXT, message TEXT NOT NULL DEFAULT '', finished_at TEXT);
    CREATE TABLE apps (id INTEGER PRIMARY KEY, slug TEXT, server_id INTEGER, port_a INTEGER, port_b INTEGER);
    CREATE TABLE app_routes (id INTEGER PRIMARY KEY, app_id INTEGER, domain TEXT);
    CREATE TABLE route_hosts (domain TEXT PRIMARY KEY, server_id INTEGER);
  `);
  db.prepare(`INSERT INTO services (slug, status) VALUES ('db1', 'restoring'), ('db2', 'running')`).run();
  db.prepare(`INSERT INTO projects (slug, status) VALUES ('p1', 'restoring')`).run();
  db.prepare(`INSERT INTO apps (id, slug, server_id, port_a, port_b) VALUES (1, 'web', 7, 55001, 55002)`).run();
  db.prepare(`INSERT INTO app_routes (app_id, domain) VALUES (1, 'hooks.example.com')`).run();
  db.prepare(`INSERT INTO route_hosts (domain, server_id) VALUES ('hooks.example.com', 7)`).run();
  const base = {
    fromName: 'main',
    toName: 'eu-2',
    from: null,
    to: 7,
    status: 'running' as const,
    created: false,
    switched: false,
    sourceStopped: false,
    sourceDeleted: false,
    stoppedApps: [] as string[],
  };
  // A service cut off while restoring on the target; its app stopped for the freeze.
  writeMove(db, {
    ...base,
    id: 'm1',
    kind: 'service',
    slug: 'db1',
    phase: 'restore',
    created: true,
    sourceStopped: true,
    stoppedApps: ['web2'],
    startedAt: '2026-12-01T00:00:01Z',
  });
  // A service that had switched; cut off while its apps followed.
  writeMove(db, {
    ...base,
    id: 'm2',
    kind: 'service',
    slug: 'db2',
    phase: 'apps',
    switched: true,
    sourceStopped: true,
    stoppedApps: ['web3'],
    startedAt: '2026-12-01T00:00:02Z',
  });
  // A project cut off during its backup (stopped, nothing made on the target).
  writeMove(db, {
    ...base,
    id: 'm3',
    kind: 'project',
    slug: 'p1',
    phase: 'backup',
    sourceStopped: true,
    startedAt: '2026-12-01T00:00:03Z',
  });
  // An app cut off during its deploy on the target: back to its old ports.
  writeMove(db, {
    ...base,
    id: 'm4',
    kind: 'app',
    slug: 'web',
    phase: 'deploy',
    switched: true,
    created: true,
    ports: { a: 54001, b: 54002 },
    startedAt: '2026-12-01T00:00:04Z',
  });
  writeMove(db, {
    ...base,
    id: 'old',
    kind: 'service',
    slug: 'db9',
    phase: 'done',
    status: 'done',
    startedAt: '2026-11-01T00:00:00Z',
  });

  const r = reconcileOnBoot(db);
  assert.deepEqual(r.moves.sort(), ['app web', 'project p1', 'service db1', 'service db2']);
  assert.ok(readMoves(db).every((x) => x.status !== 'running'));
  const svc = Object.fromEntries(
    (
      db.prepare('SELECT slug, status, status_message FROM services').all() as {
        slug: string;
        status: string;
        status_message: string;
      }[]
    ).map((x) => [x.slug, x]),
  );
  assert.equal(svc.db1.status, 'error');
  assert.match(
    svc.db1.status_message,
    /^Moving to eu-2 was interrupted by a restart of Hangar \(step: restore\)\. It is still on main\./,
  );
  assert.match(svc.db1.status_message, /start it\./);
  assert.match(svc.db1.status_message, /Start these apps again: web2\./);
  assert.match(svc.db1.status_message, /unfinished copy on eu-2 is removed by the next move there/);
  assert.equal(svc.db2.status, 'running', 'it runs on the target');
  assert.match(svc.db2.status_message, /^Moved to eu-2, but a restart of Hangar interrupted the end of the move/);
  assert.match(svc.db2.status_message, /The original is kept on main, stopped, until you remove it\./);
  assert.match(svc.db2.status_message, /move them to eu-2 \(web3\)/);
  const p1 = db.prepare(`SELECT status, status_message FROM projects WHERE slug = 'p1'`).get() as {
    status: string;
    status_message: string;
  };
  assert.equal(p1.status, 'error');
  assert.match(p1.status_message, /It may be stopped there: start it\./);
  assert.doesNotMatch(p1.status_message, /unfinished copy/);
  assert.deepEqual(
    { ...db.prepare(`SELECT server_id, port_a, port_b FROM apps WHERE slug = 'web'`).get() },
    { server_id: null, port_a: 54001, port_b: 54002 },
  );
  assert.equal((db.prepare('SELECT server_id FROM route_hosts').get() as { server_id: number | null }).server_id, null);

  // The unfinished copy of db1 on server 7 is a leftover a later move may
  // remove (it never served anything). db2's original on the main server is
  // kept: no move removes it, only an admin.
  assert.equal(leftoverOf(db, 'service', 'db1', 7)?.id, 'm1');
  assert.equal(leftoverOf(db, 'service', 'db1', null), undefined);
  assert.equal(leftoverOf(db, 'service', 'db2', null), undefined, 'a kept original is no leftover');
  assert.equal(leftoverOf(db, 'service', 'db2', 7), undefined);
  assert.equal(keptOn(db, 'service', 'db2', null)?.id, 'm2');
  assert.deepEqual(keptCopy(readMoves(db).find((x) => x.id === 'm2')!), {
    server: null,
    serverName: 'main',
    role: 'original',
  });
  assert.equal(keptOn(db, 'service', 'db1', 7), undefined, 'an unfinished copy is not kept');
  assert.equal(leftoverOf(db, 'project', 'p1', 7), undefined, 'nothing was made there');
  assert.equal(leftoverOf(db, 'service', 'other', 7), undefined);
  leftoverGone(db, leftoverOf(db, 'service', 'db1', 7)!);
  assert.equal(leftoverOf(db, 'service', 'db1', 7), undefined);
  assert.equal(keptOn(db, 'service', 'db2', null)?.id, 'm2', 'still kept');
  // Nothing left to reconcile.
  assert.deepEqual(reconcileOnBoot(db).moves, []);
});

test('a service restore cut off by a restart says where the data from before it is kept', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE projects (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '');
    CREATE TABLE services (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '');
    CREATE TABLE backups (id INTEGER PRIMARY KEY, status TEXT, message TEXT NOT NULL DEFAULT '', finished_at TEXT);
  `);
  db.prepare(`INSERT INTO services (slug, status) VALUES ('cache', 'restoring'), ('db', 'starting')`).run();
  assert.deepEqual(reconcileOnBoot(db).services, ['cache', 'db']);
  const msg = (slug: string) =>
    (db.prepare('SELECT status_message FROM services WHERE slug = ?').get(slug) as { status_message: string })
      .status_message;
  assert.match(msg('cache'), /label=hangar\.prerestore=cache/);
  assert.match(msg('db'), /^Interrupted by a restart of Hangar while starting it\./);
});

test('interrupted app move: a deploy that went live before the restart keeps the app on the target', async () => {
  const { writeMove, readMoves, leftoverOf, keptOn } = await import('../../src/servers/move-journal.ts');
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE projects (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '');
    CREATE TABLE services (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '');
    CREATE TABLE backups (id INTEGER PRIMARY KEY, status TEXT, message TEXT NOT NULL DEFAULT '', finished_at TEXT);
    CREATE TABLE apps (id INTEGER PRIMARY KEY, slug TEXT, server_id INTEGER, port_a INTEGER, port_b INTEGER);
    CREATE TABLE app_routes (id INTEGER PRIMARY KEY, app_id INTEGER, domain TEXT);
    CREATE TABLE route_hosts (domain TEXT PRIMARY KEY, server_id INTEGER);
    CREATE TABLE deployments (id INTEGER PRIMARY KEY, status TEXT);
  `);
  db.prepare(
    `INSERT INTO apps (id, slug, server_id, port_a, port_b) VALUES (1, 'live-there', 7, 55001, 55002), (2, 'still-building', 7, 55003, 55004)`,
  ).run();
  db.prepare(`INSERT INTO deployments (id, status) VALUES (41, 'live'), (42, 'building')`).run();
  const base = {
    fromName: 'main',
    toName: 'eu-2',
    from: null,
    to: 7,
    status: 'running' as const,
    phase: 'deploy',
    kind: 'app' as const,
    created: true,
    switched: true,
    sourceStopped: false,
    sourceDeleted: false,
    stoppedApps: [] as string[],
  };
  writeMove(db, {
    ...base,
    id: 'a1',
    slug: 'live-there',
    deploymentId: 41,
    ports: { a: 54001, b: 54002 },
    startedAt: '2026-12-01T00:00:01Z',
  });
  writeMove(db, {
    ...base,
    id: 'a2',
    slug: 'still-building',
    deploymentId: 42,
    ports: { a: 54003, b: 54004 },
    startedAt: '2026-12-01T00:00:02Z',
  });
  reconcileOnBoot(db);
  const apps = db.prepare('SELECT slug, server_id, port_a FROM apps ORDER BY id').all();
  assert.deepEqual(
    apps.map((a) => ({ ...a })),
    [
      { slug: 'live-there', server_id: 7, port_a: 55001 },
      { slug: 'still-building', server_id: null, port_a: 54003 },
    ],
  );
  const moves = Object.fromEntries(readMoves(db).map((m) => [m.id, m]));
  assert.match(
    moves.a1.message ?? '',
    /^Moved to eu-2; a restart of Hangar interrupted the end of the move\. The original is kept on main \(it may still be running there\) until you remove it\./,
  );
  assert.match(moves.a2.message ?? '', /the app stays on main/);
  // The original of the app that moved is kept (an admin removes it); the
  // unfinished copy of the other is a leftover the next move there removes.
  assert.equal(keptOn(db, 'app', 'live-there', null)?.id, 'a1');
  assert.equal(leftoverOf(db, 'app', 'live-there', null), undefined);
  assert.equal(leftoverOf(db, 'app', 'still-building', 7)?.id, 'a2');
});

test('interrupted app move: stopped for its persistent folders, it is left stopped and says so', async () => {
  const { writeMove, readMoves } = await import('../../src/servers/move-journal.ts');
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE projects (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '');
    CREATE TABLE services (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '');
    CREATE TABLE backups (id INTEGER PRIMARY KEY, status TEXT, message TEXT NOT NULL DEFAULT '', finished_at TEXT);
    CREATE TABLE apps (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, server_id INTEGER, port_a INTEGER, port_b INTEGER);
    CREATE TABLE app_routes (id INTEGER PRIMARY KEY, app_id INTEGER, domain TEXT);
    CREATE TABLE route_hosts (domain TEXT PRIMARY KEY, server_id INTEGER);
    CREATE TABLE deployments (id INTEGER PRIMARY KEY, app_id INTEGER, status TEXT, trigger TEXT, error TEXT, finished_at TEXT);
  `);
  db.prepare(
    `INSERT INTO apps (id, slug, status, server_id, port_a, port_b) VALUES (1, 'files', 'live', NULL, 54001, 54002)`,
  ).run();
  writeMove(db, {
    id: 'f1',
    kind: 'app',
    slug: 'files',
    from: null,
    fromName: 'main',
    to: 7,
    toName: 'eu-2',
    status: 'running',
    phase: 'restore',
    created: true,
    switched: false,
    sourceStopped: true,
    sourceDeleted: false,
    stoppedApps: ['files'],
    prev: { deployment: 3, active: 54001 },
    ports: { a: 54001, b: 54002 },
    startedAt: '2026-12-01T00:00:01Z',
  });
  reconcileOnBoot(db);
  assert.deepEqual(
    { ...db.prepare('SELECT status, server_id FROM apps').get() },
    { status: 'stopped', server_id: null },
  );
  const text = readMoves(db)[0].message ?? '';
  assert.match(text, /the app stays on main\..* It was stopped for the move: start it\.$/);
  assert.deepEqual(
    { ...db.prepare('SELECT app_id, status, error FROM deployments').get() },
    { app_id: 1, status: 'failed', error: text },
  );
});

test('interrupted moves: the registry placement decides whether it switched (journal and placement disagree)', async () => {
  const { writeMove, readMoves, keptOn } = await import('../../src/servers/move-journal.ts');
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE projects (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '', server_id INTEGER);
    CREATE TABLE services (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '', server_id INTEGER);
    CREATE TABLE backups (id INTEGER PRIMARY KEY, status TEXT, message TEXT NOT NULL DEFAULT '', finished_at TEXT);
  `);
  // A core from before the switch was one transaction: the registry already
  // points at the target, the journal says it did not switch.
  db.prepare(
    `INSERT INTO services (slug, status, server_id) VALUES ('ahead', 'restoring', 7), ('behind', 'restoring', NULL)`,
  ).run();
  const base = {
    kind: 'service' as const,
    fromName: 'main',
    toName: 'eu-2',
    from: null,
    to: 7,
    status: 'running' as const,
    phase: 'switch',
    created: true,
    sourceStopped: true,
    sourceDeleted: false,
    stoppedApps: [] as string[],
    marked: true,
  };
  writeMove(db, { ...base, id: 's1', slug: 'ahead', switched: false, startedAt: '2026-12-01T00:00:01Z' });
  // And the other way round.
  writeMove(db, { ...base, id: 's2', slug: 'behind', switched: true, startedAt: '2026-12-01T00:00:02Z' });
  reconcileOnBoot(db);
  const moves = Object.fromEntries(readMoves(db).map((m) => [m.id, m]));
  assert.equal(moves.s1.switched, true);
  assert.match(moves.s1.message ?? '', /^Moved to eu-2, but a restart of Hangar interrupted/);
  assert.equal(keptOn(db, 'service', 'ahead', null)?.id, 's1', 'its original is kept on main');
  assert.equal(moves.s2.switched, false);
  assert.match(moves.s2.message ?? '', /It is still on main\./);
  assert.equal(keptOn(db, 'service', 'behind', null), undefined);
});

test('a stale settling never overwrites a newer record: compare-and-set on its revision', async () => {
  const { writeMove, readMoves, patchMove, keptCopy } = await import('../../src/servers/move-journal.ts');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  writeMove(db, {
    id: 'm1',
    kind: 'service',
    slug: 'db',
    from: null,
    to: 7,
    fromName: 'main',
    toName: 'eu-2',
    phase: 'cleanup',
    status: 'failed',
    created: true,
    switched: true,
    sourceStopped: true,
    sourceDeleted: false,
    stoppedApps: [],
    marked: true,
    waitingProxy: true,
    startedAt: '2026-12-01T00:00:00Z',
  });
  // A settling reads the record, then waits for the proxy...
  const seen = readMoves(db)[0];
  assert.equal(seen.rev, 1);
  // ...meanwhile "start the original again" switches back.
  writeMove(db, { ...seen, switched: false, reverted: true, status: 'done', phase: 'done' });
  // Its late answer is not written over that.
  assert.equal(patchMove(db, 'm1', seen.rev, { waitingProxy: false }), null);
  const now = readMoves(db)[0];
  assert.equal(now.rev, 2);
  assert.equal(now.reverted, true);
  assert.equal(now.switched, false);
  assert.equal(keptCopy(now)?.role, 'copy', 'the moved copy is kept, not the original');
  // On the record as it is now, it applies.
  assert.equal(patchMove(db, 'm1', now.rev, { waitingProxy: false })?.rev, 3);
  assert.equal(patchMove(db, 'gone', 1, { waitingProxy: false }), null);
});

test('an app move cut off after its switch keeps the proxy wait recorded with it: the original is not removable yet', async () => {
  const { writeMove, reconcileMoves, keptCopy } = await import('../../src/servers/move-journal.ts');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  db.exec(`CREATE TABLE deployments (id INTEGER PRIMARY KEY, status TEXT)`);
  db.prepare(`INSERT INTO deployments (id, status) VALUES (5, 'live')`).run();
  writeMove(db, {
    id: 'a1',
    kind: 'app',
    slug: 'web',
    from: null,
    to: 7,
    fromName: 'main',
    toName: 'eu-2',
    phase: 'deploy',
    status: 'running',
    created: true,
    switched: true,
    sourceStopped: false,
    sourceDeleted: false,
    stoppedApps: [],
    marked: true,
    deploymentId: 5,
    ports: { a: 3001, b: 3002 },
    waitingProxy: true,
    startedAt: '2026-12-01T00:00:00Z',
  });
  const [r] = reconcileMoves(db);
  assert.equal(r.phase, 'cleanup');
  assert.equal(keptCopy(r)?.role, 'original');
  assert.equal(r.waitingProxy, true, 'settleMoves stops the original once the address follows');
});

test('"start the original again" cut off by a restart: the resource never reads as running, so the other copy stays', async () => {
  const { writeMove, readMoves, keptCopy } = await import('../../src/servers/move-journal.ts');
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE projects (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '', server_id INTEGER);
    CREATE TABLE services (id INTEGER PRIMARY KEY, slug TEXT, status TEXT, status_message TEXT NOT NULL DEFAULT '', server_id INTEGER);
    CREATE TABLE backups (id INTEGER PRIMARY KEY, status TEXT, message TEXT NOT NULL DEFAULT '', finished_at TEXT);
  `);
  // switched-back: placement on the original (main), but the status is the
  // moved copy's "running" (a core from before the switch back wrote
  // "starting" in the same transaction). now: the same, written by this core.
  // stopping: cut off while the moved copy stopped (placement still there).
  // A project cut off the same way after its switch back.
  db.prepare(
    `INSERT INTO services (slug, status, server_id) VALUES ('switched-back', 'running', NULL), ('now', 'starting', NULL), ('stopping', 'running', 7)`,
  ).run();
  db.prepare(`INSERT INTO projects (slug, status, server_id) VALUES ('proj', 'running', NULL)`).run();
  const base = {
    kind: 'service' as const,
    fromName: 'main',
    toName: 'eu-2',
    from: null,
    to: 7,
    status: 'running' as const,
    created: true,
    sourceStopped: true,
    sourceDeleted: false,
    stoppedApps: [] as string[],
    marked: true,
    startedAt: '2026-12-01T00:00:00Z',
  };
  const back = { phase: 'revert-start', switched: false, reverted: true };
  writeMove(db, { ...base, ...back, id: 's1', slug: 'switched-back' });
  writeMove(db, { ...base, ...back, id: 's2', slug: 'now' });
  writeMove(db, { ...base, id: 's3', slug: 'stopping', phase: 'revert', switched: true });
  writeMove(db, { ...base, ...back, id: 'p1', kind: 'project', slug: 'proj' });
  reconcileOnBoot(db);
  const status = (table: string, slug: string) =>
    db.prepare(`SELECT status, status_message AS message FROM ${table} WHERE slug = ?`).get(slug) as {
      status: string;
      message: string;
    };
  for (const [table, slug] of [
    ['services', 'switched-back'],
    ['services', 'now'],
    ['services', 'stopping'],
    ['projects', 'proj'],
  ]) {
    assert.equal(status(table, slug).status, 'error', `${slug}: not running until someone starts it`);
    assert.match(status(table, slug).message, /^Starting the original on main again was interrupted/);
  }
  const moves = Object.fromEntries(readMoves(db).map((m) => [m.id, m]));
  // The copy each keeps is the other one: it is removable only once this one runs (move/kept.ts removeBlockers).
  assert.equal(keptCopy(moves.s1)?.role, 'copy');
  assert.equal(keptCopy(moves.s2)?.role, 'copy');
  assert.equal(keptCopy(moves.s3)?.role, 'original');
  assert.equal(keptCopy(moves.p1)?.role, 'copy');
});
