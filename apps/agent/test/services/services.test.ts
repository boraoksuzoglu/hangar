import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { composeImages } from '../../src/supabase/upgrade.ts';
import { completeSqlDump, fill, freezeStops, listTemplates, liveTar } from '../../src/services/services.ts';
import { renderSize } from '../../src/services/sizes.ts';
import { composeVolumes } from '../../src/services/compose-volumes.ts';

const TPL = path.resolve(import.meta.dirname, '../../../../templates/services');

test('every service template is complete and follows the Hangar conventions', async () => {
  const templates = await listTemplates();
  assert.deepEqual(
    templates.map((t) => t.id),
    ['postgres', 'mariadb', 'mongodb', 'redis', 'wordpress', 'umami', 'plausible', 'uptime-kuma'],
  );
  for (const t of templates) {
    const compose = fs.readFileSync(path.join(TPL, t.id, 'compose.yml'), 'utf8');
    const services = Object.keys(composeImages(compose));
    assert.ok(services.includes(t.main), `${t.id}: main service ${t.main}`);
    assert.match(compose, /^name: hangar_svc_\$\{HANGAR_SLUG\}$/m, `${t.id}: project name`);
    assert.match(compose, /container_name: hangar-svc-\$\{HANGAR_SLUG\}/, `${t.id}: main container name`);
    assert.match(compose, /name: hangar-svc-\$\{HANGAR_SLUG\}/, `${t.id}: network name`);
    assert.equal(
      (compose.match(/hangar\.service: \$\{HANGAR_SLUG\}/g) ?? []).length,
      services.length,
      `${t.id}: every container labelled`,
    );
    assert.equal(
      (compose.match(/mem_limit:/g) ?? []).length,
      services.length,
      `${t.id}: every container has a memory limit`,
    );
    assert.equal(
      (compose.match(/^\s+cpus: \$\{HANGAR_CPUS:-0\}$/gm) ?? []).length,
      services.length,
      `${t.id}: every container takes the optional CPU limit`,
    );
    for (const m of compose.matchAll(/^\s+- "?([^":\s]*):?\$\{HANGAR_PORT\}/gm))
      assert.ok(['${HANGAR_BIND}', '127.0.0.1'].includes(m[1]), `${t.id}: port binds to ${m[1]}`);
    assert.ok(!/^\s+- "?\d+:\d+/m.test(compose), `${t.id}: no port published on all interfaces`);
    assert.ok(t.tcp || t.web, `${t.id}: tcp or web`);
    if (t.category === 'database') assert.ok(t.connection && t.tcp, `${t.id}: databases are linkable`);
    for (const step of t.backup) {
      if ('service' in step) assert.ok(services.includes(step.service), `${t.id}: backup step service ${step.service}`);
      if (step.type === 'volume')
        assert.match(compose, new RegExp(`^  ${step.volume}:`, 'm'), `${t.id}: volume ${step.volume}`);
      if (step.type === 'volume')
        for (const s of step.stop ?? []) assert.ok(services.includes(s), `${t.id}: stop ${s}`);
    }
    // Every ${VAR} the compose file needs is set by Hangar or the manifest.
    const known = new Set([
      'HANGAR_SLUG',
      'HANGAR_BIND',
      'HANGAR_PORT',
      'HANGAR_MEM',
      'HANGAR_URL',
      ...Object.keys(t.defaults),
      ...Object.keys(t.secrets),
      ...Object.keys(renderSize(t.id, 'small', { fresh: true }).env),
    ]);
    for (const m of compose.matchAll(/(?<!\$)\$\{([A-Z0-9_]+)(:-[^}]*)?\}/g))
      if (!m[2]) assert.ok(known.has(m[1]), `${t.id}: \${${m[1]}} is never set`);
  }
});

test('WordPress: the web installer is blocked, the files are copied without stopping the site', async () => {
  const dir = path.join(TPL, 'wordpress');
  const compose = fs.readFileSync(path.join(dir, 'compose.yml'), 'utf8');
  assert.match(compose, /\.\/apache\.conf:\/etc\/apache2\/conf-enabled\//);
  assert.match(
    fs.readFileSync(path.join(dir, 'apache.conf'), 'utf8'),
    /<Directory \/var\/www\/html\/wp-admin>\s+<FilesMatch "\^\(install\|setup-config\)\\\.php\$">\s+Require all denied/,
  );
  const step = (await listTemplates()).find((t) => t.id === 'wordpress')!.backup.find((s) => s.type === 'volume')!;
  assert.ok(step.type === 'volume' && step.live);
  assert.equal(
    liveTar(step.live),
    "tar -C '/var/www/html' --exclude='./wp-content/cache' -cf - . ; s=$?; [ $s -le 1 ]",
  );
});

test('a mariadb-dump file counts as complete only with its last line', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-sql-'));
  const file = (name: string, data: Buffer) => {
    fs.writeFileSync(path.join(tmp, name), data);
    return path.join(tmp, name);
  };
  const sql = `CREATE TABLE t (a int);\n${'INSERT INTO t VALUES (1);\n'.repeat(5000)}`;
  const whole = gzipSync(`${sql}-- Dump completed on 2026-01-01  0:00:00\n`);
  assert.equal(await completeSqlDump(file('ok.gz', whole)), true);
  assert.equal(await completeSqlDump(file('no-end.gz', gzipSync(sql))), false);
  assert.equal(await completeSqlDump(file('cut.gz', whole.subarray(0, whole.length - 20))), false);
  assert.equal(await completeSqlDump(file('text.gz', Buffer.from('not gzip'))), false);
  fs.rmSync(tmp, { recursive: true });
});

test('connection URLs fill from the env', () => {
  const env = new Map([
    ['POSTGRES_USER', 'app'],
    ['POSTGRES_PASSWORD', 'pw'],
    ['POSTGRES_DB', 'app'],
  ]);
  assert.equal(
    fill('postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@${HOST}:${PORT}/${POSTGRES_DB}', env, {
      HOST: 'hangar-svc-db',
      PORT: '5432',
    }),
    'postgresql://app:pw@hangar-svc-db:5432/app',
  );
});

test('named volumes of each template (the group canvas lists them under the service)', async () => {
  const byId = Object.fromEntries((await listTemplates()).map((t) => [t.id, t.volumes]));
  assert.deepEqual(byId.postgres, [{ name: 'data', service: 'postgres', path: '/var/lib/postgresql/data' }]);
  assert.deepEqual(byId.redis, [{ name: 'data', service: 'redis', path: '/data' }]);
  assert.deepEqual(
    byId.mongodb?.map((v) => v.name),
    ['data', 'config'],
    'the bind-mounted mongosh.conf is not a volume',
  );
  assert.deepEqual(
    byId.plausible?.map((v) => `${v.service}:${v.name}`).sort(),
    [
      'plausible:plausible-data',
      'plausible_db:db-data',
      'plausible_events_db:event-data',
      'plausible_events_db:event-logs',
    ].sort(),
  );
  // Only named volumes declared at the top level.
  const text =
    'services:\n  app:\n    image: x\n    volumes:\n      - ./conf:/etc/conf:ro\n      - cache:/cache\n      - other:/other\n    environment:\n      - A=1:/x\nvolumes:\n  cache:\n';
  assert.deepEqual(composeVolumes(text), [{ name: 'cache', service: 'app', path: '/cache' }]);
});

test('freezeStops: a frozen backup stops the writers, keeps what the steps read', async () => {
  const t = Object.fromEntries((await listTemplates()).map((x) => [x.id, x]));
  const services = (id: string) =>
    [
      ...fs
        .readFileSync(path.resolve(import.meta.dirname, `../../../../templates/services/${id}/compose.yml`), 'utf8')
        .split('\nvolumes:')[0]
        .matchAll(/^ {2}([a-z_]+):$/gm),
    ].map((m) => m[1]);
  // Databases: the only container is the one dumped.
  assert.deepEqual(freezeStops(services('postgres'), t.postgres.backup), []);
  assert.deepEqual(freezeStops(services('redis'), t.redis.backup), []);
  assert.deepEqual(freezeStops(services('mongodb'), t.mongodb.backup), []);
  assert.deepEqual(freezeStops(services('mariadb'), t.mariadb.backup), []);
  // Web apps: the app stops, its database stays up for pg_dump.
  assert.deepEqual(freezeStops(services('umami'), t.umami.backup), ['umami']);
  assert.deepEqual(freezeStops(services('wordpress'), t.wordpress.backup), ['wordpress']);
  assert.deepEqual(freezeStops(services('plausible'), t.plausible.backup).sort(), ['plausible', 'plausible_events_db']);
  assert.deepEqual(freezeStops(services('uptime-kuma'), t['uptime-kuma'].backup), ['kuma']);
  assert.deepEqual(freezeStops(['', 'db'], t.umami.backup), []);
});

test('inventories: a missing folder is "none", an unreadable one is an error (never an empty list)', async () => {
  const { readDirsOrNone } = await import('../../src/supabase/projects.ts');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-inv-'));
  try {
    fs.mkdirSync(path.join(tmp, 'b'));
    fs.mkdirSync(path.join(tmp, 'a'));
    fs.writeFileSync(path.join(tmp, 'file'), '');
    assert.deepEqual((await readDirsOrNone(tmp)).sort(), ['a', 'b']);
    assert.deepEqual(await readDirsOrNone(path.join(tmp, 'missing')), []);
    // Not a folder (ENOTDIR) stands in for any read error.
    await assert.rejects(readDirsOrNone(path.join(tmp, 'file')), /cannot read/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
