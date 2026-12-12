import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as P from './drill-plan.ts';

const GB = 1024 ** 3;

test('throwaway names: fixed shape, validated, sweep only takes drill names', () => {
  assert.equal(P.drillName('0a1b2c3d', 3, 'pg'), 'hangar-drill-0a1b2c3d-3-pg');
  assert.ok(P.isDrillName('hangar-drill-0a1b2c3d-12-redis'));
  for (const bad of [
    'hangar-drill-0a1b2c3d-1-pg; rm -rf /',
    'hangar-verify-0a1b2c3d',
    'hangar-svc-redis',
    'hangar-drill-XYZ-1-pg',
    'hangar-drill-0a1b2c3d-1-',
  ])
    assert.equal(P.isDrillName(bad), false, bad);
  assert.throws(() => P.drillName('nothex!!', 1, 'pg'));
  assert.throws(() => P.drillName('0a1b2c3d', -1, 'pg'));
  assert.throws(() => P.drillName('0a1b2c3d', 1, 'p g'));
  const listing = [
    'hangar-drill-0a1b2c3d-1-pg',
    '/hangar-drill-0a1b2c3d-2-vol',
    'hangar-drill-ffffffff-1-pg',
    'hangar-svc-cache',
    'hangar-demo-db-1',
    '',
  ].join('\n');
  assert.deepEqual(P.sweepable(listing), [
    'hangar-drill-0a1b2c3d-1-pg',
    'hangar-drill-0a1b2c3d-2-vol',
    'hangar-drill-ffffffff-1-pg',
  ]);
  assert.deepEqual(P.sweepable(listing, 'ffffffff'), ['hangar-drill-ffffffff-1-pg']);
});

test('space: the largest item counts (items run one by one), a reserve stays free', () => {
  const small = { kind: 'service' as const, bytes: 10 * 1024 ** 2 };
  const big = { kind: 'project' as const, bytes: 1 * GB };
  // 1 GB backup: download + decrypted + ×4 restored + an empty Supabase database.
  assert.equal(P.itemNeed(big), Math.ceil(6 * GB + 600 * 1024 ** 2));
  const c = P.spaceCheck(100 * GB, 200 * GB, [small, big]);
  assert.equal(c.needed, P.itemNeed(big));
  assert.equal(c.reserve, 10 * GB); // 5 % of 200 GB > 2 GB
  assert.equal(c.ok, true);
  assert.equal(P.spaceCheck(12 * GB, 200 * GB, [big]).ok, false, 'would leave less than the reserve');
  assert.equal(P.spaceCheck(9 * GB, 20 * GB, [big]).ok, true);
  assert.equal(P.spaceCheck(1 * GB, 20 * GB, []).needed, 0);
  assert.equal(P.fmtBytes(1.5 * GB), '1.5 GB');
  assert.equal(P.fmtBytes(300 * 1024 ** 2), '300 MB');
});

test('row counts: against the manifest exactly, against live with drift tolerated', () => {
  const restored = { 'public.orders': 1000, 'public.users': 50, 'auth.users': 40 };
  const ok = P.compareCounts(
    restored,
    { 'public.orders': 1003, 'public.users': 50, 'auth.users': 40 },
    { 'public.orders': 1100, 'public.users': 55, 'auth.users': 41 },
  );
  assert.deepEqual(
    ok.map((c) => c.level),
    ['ok', 'ok'],
  );
  const bad = P.compareCounts(restored, { 'public.orders': 1200, 'auth.users': 40 }, null);
  assert.equal(bad.length, 1);
  assert.equal(bad[0].level, 'error');
  assert.match(bad[0].detail, /public\.orders: yedekte 1200, açılan 1000/);
  // Big drops either way are flagged; small growth is not.
  const drift = P.compareCounts({ 'public.orders': 100, 'public.logs': 50_000 }, null, {
    'public.orders': 10_000,
    'public.logs': 400,
    'public.new': 300,
  });
  assert.equal(drift[1].level, 'warn');
  assert.match(drift[1].detail, /public\.orders: yedekte 100, canlıda 10000 \(yedek eksik kalır\)/);
  assert.match(drift[1].detail, /public\.logs: yedekte 50000, canlıda 400 \(canlıda silinmiş olabilir\)/);
  assert.match(drift[1].detail, /public\.new: canlıda 300, yedekte tablo yok/);
  assert.equal(P.compareCounts({}, null, null)[0].level, 'warn');
});

test('redis keys', () => {
  assert.equal(
    P.keyspaceKeys(
      '# Keyspace\r\ndb0:keys=12,expires=1,avg_ttl=0\r\ndb3:keys=5,expires=0,avg_ttl=0\r\n'.replace(/\r/g, ''),
    ),
    17,
  );
  assert.equal(P.keyspaceKeys('# Keyspace\n'), 0);
  assert.equal(P.compareKeys(17, 20).level, 'ok');
  assert.equal(P.compareKeys(10, 5000).level, 'warn');
  assert.equal(P.compareKeys(5000, 10).level, 'warn');
  assert.equal(P.compareKeys(0, null).level, 'warn');
});

function registry(old = false) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version VALUES (${old ? 11 : 20});
    CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT); INSERT INTO users (email) VALUES ('a@x'), ('b@x');
    CREATE TABLE projects (id INTEGER PRIMARY KEY, slug TEXT, domain TEXT); INSERT INTO projects (slug, domain) VALUES ('demo', 'demo.example.com');
    CREATE TABLE services (id INTEGER PRIMARY KEY, slug TEXT, template TEXT, domain TEXT ${old ? '' : ', server_id INTEGER'});
    CREATE TABLE apps (id INTEGER PRIMARY KEY, slug TEXT, repo_url TEXT, branch TEXT, domain TEXT ${old ? '' : ', github_installation_id INTEGER, server_id INTEGER'});
  `);
  if (old) {
    db.exec(
      `INSERT INTO services (slug, template) VALUES ('cache', 'redis'); INSERT INTO apps (slug, repo_url, branch, domain) VALUES ('site', 'https://g/x', 'main', 'site.example.com');`,
    );
    return db;
  }
  db.exec(`
    CREATE TABLE servers (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO servers VALUES (7, 'node-2');
    INSERT INTO services (slug, template, server_id) VALUES ('cache', 'redis', NULL), ('farsvc', 'redis', 7);
    INSERT INTO apps (slug, repo_url, branch, domain, github_installation_id, server_id) VALUES
      ('site', 'https://github.com/x/site', 'main', 'site.example.com', 5, NULL),
      ('up', '', 'main', NULL, NULL, NULL),
      ('farapp', '', 'main', 'far.example.com', NULL, 7);
    CREATE TABLE app_secret_files (app_id INTEGER, path TEXT); INSERT INTO app_secret_files VALUES (1, '/run/secrets/a'), (1, '/run/secrets/b');
    CREATE TABLE app_routes (id INTEGER PRIMARY KEY, app_id INTEGER); INSERT INTO app_routes (app_id) VALUES (2);
    CREATE TABLE groups (id INTEGER PRIMARY KEY); INSERT INTO groups VALUES (1);
    CREATE TABLE notify_channels (id INTEGER PRIMARY KEY); INSERT INTO notify_channels VALUES (1), (2);
    CREATE TABLE project_domains (id INTEGER PRIMARY KEY); INSERT INTO project_domains VALUES (1);
  `);
  return db;
}

test('registry summary: counts, names, servers; old registries without newer tables', () => {
  const s = P.registrySummary(registry());
  assert.equal(s.schemaVersion, 20);
  assert.deepEqual(s.counts, {
    users: 2,
    projects: 1,
    apps: 3,
    services: 2,
    servers: 1,
    groups: 1,
    addresses: 5,
    channels: 2,
    secretFiles: 2,
  });
  assert.deepEqual(s.services, [
    { slug: 'cache', template: 'redis', server: null },
    { slug: 'farsvc', template: 'redis', server: 'node-2' },
  ]);
  assert.deepEqual(
    s.apps.find((a) => a.slug === 'site'),
    {
      slug: 'site',
      server: null,
      repo: true,
      branch: 'main',
      github: true,
      domain: 'site.example.com',
      routes: 0,
      secretFiles: 2,
    },
  );
  assert.deepEqual(
    s.apps.find((a) => a.slug === 'up'),
    { slug: 'up', server: null, repo: false, branch: 'main', github: false, domain: null, routes: 1, secretFiles: 0 },
  );
  assert.equal(s.apps.find((a) => a.slug === 'farapp')!.server, 'node-2');
  const o = P.registrySummary(registry(true));
  assert.equal(o.schemaVersion, 11);
  assert.deepEqual(o.counts, {
    users: 2,
    projects: 1,
    apps: 1,
    services: 1,
    servers: 0,
    groups: 0,
    addresses: 2,
    channels: 0,
    secretFiles: 0,
  });
  assert.equal(o.apps[0].github, false);
});

test('registry comparison: age, schema, counts, what the backup lacks', () => {
  const live = P.registrySummary(registry());
  const now = new Date('2026-12-11T12:00:00Z');
  const same = P.compareRegistry(live, live, '2026-12-11T00:30:00Z', now);
  assert.deepEqual(
    same.map((c) => [c.name, c.level]),
    [
      ['yaş', 'ok'],
      ['şema', 'ok'],
      ['kayıt sayıları', 'ok'],
    ],
  );
  assert.match(same[0].detail, /12 saat önce/);
  const old = P.registrySummary(registry(true));
  const diff = P.compareRegistry(old, live, '2026-12-08T00:30:00Z', now);
  const by = Object.fromEntries(diff.map((c) => [c.name, c]));
  assert.equal(by['yaş'].level, 'warn');
  assert.match(by['yaş'].detail, /3 gün/);
  assert.match(by['şema'].detail, /yedek v11, açılınca v20'e yükseltilir/);
  assert.equal(by['kayıt sayıları'].level, 'warn');
  assert.match(by['kayıt sayıları'].detail, /uygulamalar 1 → 3/);
  assert.match(by['yedekte olmayanlar'].detail, /uygulama farapp, uygulama up, servis farsvc/);
  // A newer backup cannot be opened by an older Hangar; a week-old one is an error.
  const n = P.compareRegistry({ ...live, schemaVersion: 21 }, live, '2026-11-30T00:00:00Z', now);
  assert.equal(n.find((c) => c.name === 'şema')!.level, 'error');
  assert.equal(n.find((c) => c.name === 'yaş')!.level, 'error');
  // Something deleted since the backup would come back.
  const gone = P.compareRegistry(
    live,
    { ...live, projects: [], counts: { ...live.counts, projects: 0 } },
    '2026-12-11T00:30:00Z',
    now,
  );
  assert.match(gone.find((c) => c.name === 'artık olmayanlar')!.detail, /proje demo/);
});

test('apps: what a redeploy needs from the registry backup', () => {
  const s = P.registrySummary(registry());
  const app = (slug: string) => s.apps.find((a) => a.slug === slug)!;
  const files = [
    'data/registry-backup.db',
    'data/secret.key',
    'data/github-app.json',
    'apps/site/env',
    'apps/up/env',
    'apps/up/source',
    'servers/node-2/apps/farapp/env',
  ];
  const lv = (cs: P.DrillCheck[]) => Object.fromEntries(cs.map((c) => [c.name, c.level]));
  assert.deepEqual(lv(P.appChecks(app('site'), files, app('site'))), {
    kaynak: 'ok',
    'ortam değişkenleri': 'ok',
    'gizli dosyalar': 'ok',
    adres: 'ok',
  });
  assert.deepEqual(lv(P.appChecks(app('up'), files, app('up'))), {
    kaynak: 'ok',
    'ortam değişkenleri': 'ok',
    adres: 'ok',
  });
  const far = P.appChecks(app('farapp'), files, app('farapp'));
  assert.equal(far[0].level, 'warn');
  assert.match(far[0].detail, /yüklenen kod bu yedekte yok \(node-2 yedek sırasında bağlı değil miydi\?\)/);
  assert.equal(far[1].level, 'ok');
  // The joined server uploaded it next to the registry backup: ok.
  const farOk = P.appChecks(
    app('farapp'),
    [...files, ...P.sourceMarkers(['hangar.tar.age', 'servers/node-2/apps/farapp/source.tar.age'])],
    app('farapp'),
  );
  assert.deepEqual([farOk[0].level, farOk[0].detail], ['ok', 'yüklenen kod yedekte']);
  // Another server's code does not count.
  assert.equal(
    P.appChecks(
      app('farapp'),
      [...files, ...P.sourceMarkers(['servers/eu-2/apps/farapp/source.tar.age'])],
      app('farapp'),
    )[0].level,
    'warn',
  );
  // No GitHub App, no secret key, no env: gaps.
  const gaps = lv(P.appChecks(app('site'), ['apps/up/env'], { ...app('site'), domain: 'new.example.com' }));
  assert.deepEqual(gaps, { kaynak: 'error', 'ortam değişkenleri': 'warn', 'gizli dosyalar': 'error', adres: 'warn' });
  assert.equal(P.appChecks(null, files, app('site'))[0].level, 'error');
  // An app without env vars (a static site) needs no env file; unknown stays a warning.
  assert.equal(
    lv(P.appChecks(app('site'), ['data/github-app.json', 'data/secret.key'], app('site'), false))['ortam değişkenleri'],
    'ok',
  );
  assert.equal(
    lv(P.appChecks(app('site'), ['data/github-app.json', 'data/secret.key'], app('site'), true))['ortam değişkenleri'],
    'warn',
  );
  // Redis: an empty backup of a non-empty live Redis is worth a look.
  assert.equal(P.compareKeys(0, 8).level, 'warn');
  assert.equal(P.compareKeys(7, 8).level, 'ok');
  assert.equal(P.serviceEnvCheck('farsvc', 'node-2', ['servers/node-2/services/farsvc/.env']).level, 'ok');
  assert.equal(P.serviceEnvCheck('cache', null, ['servers/node-2/services/cache/.env']).level, 'warn');
});

test('recovery estimate: measured times plus setup, start-up and builds per server', () => {
  const e = P.estimateRecovery([
    {
      name: 'Ana sunucu',
      main: true,
      items: [
        { kind: 'registry', ms: 5000 },
        { kind: 'project', ms: 120_000 },
        { kind: 'service', ms: 30_000 },
      ],
      appBuildMs: [90_000, null],
    },
    { name: 'node-2', main: false, items: [{ kind: 'service', ms: 10_000 }], appBuildMs: [] },
  ]);
  const main = e.servers[0];
  assert.equal(main.setupMs, P.OVERHEAD.mainSetupMs + P.OVERHEAD.dnsMs);
  assert.equal(main.dataMs, 5000 + 120_000 + P.OVERHEAD.projectStartMs + 30_000 + P.OVERHEAD.serviceStartMs);
  assert.equal(main.appsMs, 90_000 + P.OVERHEAD.appBuildMs);
  assert.equal(e.servers[1].ms, P.OVERHEAD.nodeSetupMs + P.OVERHEAD.dnsMs + 10_000 + P.OVERHEAD.serviceStartMs);
  assert.equal(e.totalMs, main.ms + e.servers[1].ms);
  assert.equal(P.durText(45_000), '45 sn');
  assert.equal(P.durText(25 * 60_000), '25 dk');
  assert.equal(P.durText(95 * 60_000), '1 sa 35 dk');
  assert.equal(P.durText(120 * 60_000), '2 sa');
});

test('monthly slot: first Sunday of the month, 04:00 UTC', () => {
  // December 2026: the 1st is a Tuesday, the first Sunday the 6th.
  assert.equal(P.monthlySlot(new Date('2026-12-11T00:00:00Z')).toISOString(), '2026-12-06T04:00:00.000Z');
  assert.equal(P.monthlySlot(new Date('2026-12-06T03:59:00Z')).toISOString(), '2026-11-01T04:00:00.000Z');
  assert.equal(P.monthlySlot(new Date('2026-01-02T00:00:00Z')).toISOString(), '2025-12-07T04:00:00.000Z');
  assert.equal(P.nextMonthly(new Date('2026-12-11T00:00:00Z')).toISOString(), '2027-01-03T04:00:00.000Z');
  assert.equal(P.nextMonthly(new Date('2026-12-01T00:00:00Z')).toISOString(), '2026-12-06T04:00:00.000Z');
  assert.equal(P.monthlyDue(new Date('2026-12-06T05:00:00Z'), null), true);
  assert.equal(P.monthlyDue(new Date('2026-12-06T05:00:00Z'), '2026-12-06T04:15:00Z'), false);
  assert.equal(P.monthlyDue(new Date('2026-12-06T05:00:00Z'), '2026-11-29T10:00:00Z'), true);
  assert.equal(P.monthlyDue(new Date('2026-12-20T05:00:00Z'), '2026-12-10T10:00:00Z'), false);
});

test('levels', () => {
  assert.equal(P.worst(['ok', 'warn', 'ok']), 'warn');
  assert.equal(P.worst(['warn', 'error']), 'error');
  assert.equal(P.levelOf([]), 'error');
  assert.equal(P.levelOf([{ name: 'a', level: 'ok', detail: '' }]), 'ok');
});

test('uploaded code of joined servers: markers, newest per app, keys', () => {
  assert.equal(P.appSourceObject('node-2', 'farapp'), 'servers/node-2/apps/farapp/source.tar.age');
  assert.deepEqual(
    P.sourceMarkers([
      'hangar.tar.age',
      'manifest.json',
      'servers/node-2/apps/farapp/source.tar.age',
      'servers/node-2/apps/x/source.tar.age',
      'servers/node-2/apps/farapp/env',
      'servers/../apps/farapp/source.tar.age',
    ]),
    ['servers/node-2/apps/farapp/source'],
  );
  // A recursive listing of _hangar/: per app, finished backups newest first;
  // an unfinished one (no hangar.tar.age) and other servers do not count.
  const listing = [
    '2026-12-08/003000Z/hangar.tar.age',
    '2026-12-08/003000Z/servers/node-2/apps/farapp/source.tar.age',
    '2026-12-08/003000Z/servers/node-2/apps/oldapp/source.tar.age',
    '2026-12-09/003000Z/hangar.tar.age',
    '2026-12-09/003000Z/servers/node-2/apps/farapp/source.tar.age',
    '2026-12-09/003000Z/servers/eu-2/apps/other/source.tar.age',
    '2026-12-10/003000Z/servers/node-2/apps/farapp/source.tar.age',
    '2026-12-07/003000Z/hangar.db.age',
  ];
  const key = (at: string, slug: string) => `_hangar/${at}/servers/node-2/apps/${slug}/source.tar.age`;
  assert.deepEqual(P.appSourceKeys(listing, 'node-2'), {
    farapp: [key('2026-12-09/003000Z', 'farapp'), key('2026-12-08/003000Z', 'farapp')],
    oldapp: [key('2026-12-08/003000Z', 'oldapp')],
  });
  assert.deepEqual(P.appSourceKeys(listing, 'node-2', 1).farapp, [key('2026-12-09/003000Z', 'farapp')]);
  assert.deepEqual(P.appSourceKeys(listing, 'nope'), {});
  assert.deepEqual(P.appSourceKeys([], 'node-2'), {});
  assert.equal(
    P.isAppSourceKey('_hangar/2026-12-09/003000Z/servers/node-2/apps/farapp/source.tar.age', 'farapp'),
    true,
  );
  assert.equal(
    P.isAppSourceKey('_hangar/2026-12-09/003000Z/servers/node-2/apps/farapp/source.tar.age', 'other'),
    false,
  );
  assert.equal(P.isAppSourceKey('farapp/2026-12-09/003000Z/db.dump.age', 'farapp'), false);
  assert.equal(P.isAppSourceKey('_hangar/2026-12-09/003000Z/../../x/apps/farapp/source.tar.age', 'farapp'), false);
  assert.ok(P.REGISTRY_PREFIX_RE.test('_hangar/2026-12-09/003000Z'));
  assert.ok(!P.REGISTRY_PREFIX_RE.test('_hangar/2026-12-09/003000Z/x'));
});
