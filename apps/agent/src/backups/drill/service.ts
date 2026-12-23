// Restores a service for a drill.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { run, tail } from '../../lib/exec.ts';
import { HANGAR_HOME } from '../../supabase/projects.ts';
import { COUNT_SQL } from '../../supabase/counts.ts';
import { checkPgRestore } from '../pg-restore-check.ts';
import { composeImages } from '../../supabase/upgrade.ts';
import { completeSqlDump, fill, templateManifest, MARIADB_RESTORE } from '../../services/services.ts';
import { parseEnv } from '../../supabase/project-env.ts';
import * as P from '../drill-plan.ts';
import { manifestObjectNames } from '../../lib/safe-names.ts';
import {
  type Active,
  type ItemResult,
  manifestOf,
  TEMPLATES,
  ensureSpace,
  fetchObjects,
  stop,
  container,
  waitUntil,
  drun,
  json,
  drunOk,
  volume,
  labels,
  HELPER,
} from './common.ts';

// ---------------- services ----------------

const MONGO_COUNT = `const o={};db.adminCommand({listDatabases:1}).databases.forEach(function(d){if(['admin','config','local'].indexOf(d.name)>=0)return;const s=db.getSiblingDB(d.name);s.getCollectionNames().forEach(function(c){if(c.indexOf('system.')!==0)o[d.name+'.'+c]=s.getCollection(c).estimatedDocumentCount()})});print(JSON.stringify(o))`;

// Exact rows per table, one "name<TAB>count" line each (information_schema only estimates them).
const MARIADB_COUNT = `set -e
export MYSQL_PWD="$MARIADB_ROOT_PASSWORD"
q=$(mariadb --user=root -N -r -e "SELECT CONCAT('SELECT ', QUOTE(table_name), ', COUNT(*) FROM ', CHAR(96), REPLACE(table_name, CHAR(96), CONCAT(CHAR(96), CHAR(96))), CHAR(96), ';') FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type IN ('BASE TABLE', 'SYSTEM VERSIONED')" "$MARIADB_DATABASE")
[ -z "$q" ] || mariadb --user=root -N -e "$q" "$MARIADB_DATABASE"`;

export async function serviceItem(
  a: Active,
  n: number,
  slug: string,
  source: string,
  live: boolean,
  idFile: string,
  work: string,
  res: ItemResult,
) {
  const man = await manifestOf(source);
  res.backupAt = man.createdAt ?? null;
  if (!man.template || !/^[a-z0-9-]+$/.test(man.template))
    throw new Error('the backup does not say which template it is of');
  const tm = await templateManifest(man.template).catch(() => null);
  if (!tm) throw new Error(`unknown template ${man.template}`);
  const images = composeImages(
    await fs.readFile(path.join(TEMPLATES, 'services', man.template, 'compose.yml'), 'utf8'),
  );
  await ensureSpace(
    'service',
    Object.values(man.objects).reduce((x, y) => x + y, 0),
  );
  const names = manifestObjectNames(man.objects);
  const got = await fetchObjects(a, idFile, source, names, work, res.durations);
  res.bytes = got.bytes;
  const t = Date.now();
  const checks = res.checks;
  const dir = path.join(HANGAR_HOME, 'services', slug);
  const liveEnv =
    live && existsSync(path.join(dir, '.env')) ? parseEnv(await fs.readFile(path.join(dir, '.env'), 'utf8')) : null;
  const liveExec = async (svc: string, args: string[]) => {
    if (!liveEnv) return null;
    const ps = await run('docker', ['compose', 'ps', '--status', 'running', '--services'], {
      cwd: dir,
      timeoutMs: 60_000,
    });
    if (!ps.stdout.split('\n').includes(svc)) return null;
    const r = await run('docker', ['compose', 'exec', '-T', svc, ...args], { cwd: dir, timeoutMs: 30 * 60_000 });
    stop(a);
    return r.code === 0 ? r.stdout : null;
  };
  let k = 0;
  for (const step of tm.backup) {
    const file = got.files[`${step.file}.age`];
    if (!file) {
      checks.push({ name: step.file, level: 'error', detail: 'not in the backup' });
      continue;
    }
    k++;
    if (step.type === 'pg_dump') {
      const image = images[step.service];
      if (!image) throw new Error(`no image for ${step.service}`);
      const name = P.drillName(a.id, n * 10 + k, 'pg');
      const pw = crypto.randomBytes(16).toString('hex');
      await container(a, name, ['-e', `POSTGRES_PASSWORD=${pw}`, '-e', 'POSTGRES_DB=drill', image]);
      await waitUntil(
        a,
        'Postgres',
        async () =>
          (
            await drun(a, 'docker', ['exec', name, 'pg_isready', '-U', 'postgres', '-h', 'localhost'], {
              timeoutMs: 15_000,
            })
          ).code === 0,
        300,
      );
      const ex = ['exec', '-i', '-e', `PGPASSWORD=${pw}`, name];
      const r = await drun(
        a,
        'docker',
        [...ex, 'pg_restore', '-U', 'postgres', '-h', 'localhost', '-d', 'drill', '--no-owner', '--no-privileges'],
        { input: file },
      );
      stop(a);
      // A real service restore runs in one transaction: any error fails it.
      const found = checkPgRestore(r.stderr, { supabase: false, exitCode: r.code });
      const problems = { critical: [...found.critical, ...found.tolerated], tolerated: [] as string[] };
      const warnings = 0;
      const c = await drun(
        a,
        'docker',
        [...ex, 'psql', '-U', 'postgres', '-h', 'localhost', '-d', 'drill', '-tAc', COUNT_SQL],
        { timeoutMs: 60 * 60_000 },
      );
      stop(a);
      if (c.code !== 0) {
        checks.push({ name: step.file, level: 'error', detail: `not restored: ${tail(r.stderr || c.stderr, 3)}` });
        continue;
      }
      checks.push(
        problems.critical.length
          ? {
              name: step.file,
              level: 'error',
              detail:
                `restored with ${problems.critical.length} error(s) on the data (a real restore would fail): ${problems.critical.slice(0, 3).join('; ')}`.slice(
                  0,
                  600,
                ),
            }
          : {
              name: step.file,
              level: 'ok',
              detail: `restored into a throwaway Postgres${warnings ? ` (${warnings} pg_restore warnings)` : ''}`,
            },
      );
      const liveOut = liveEnv
        ? await liveExec(step.service, [
            'psql',
            '-U',
            fill(step.user, liveEnv),
            '-d',
            fill(step.db, liveEnv),
            '-tAc',
            COUNT_SQL,
          ])
        : null;
      checks.push(
        ...P.compareCounts(json(c.stdout), null, liveOut ? json(liveOut) : null).map((x) => ({
          ...x,
          name: `${step.file}: ${x.name}`,
        })),
      );
    } else if (step.type === 'mariadb_dump') {
      if (!(await completeSqlDump(file))) {
        checks.push({ name: step.file, level: 'error', detail: 'the SQL dump is not complete' });
        continue;
      }
      const image = images[step.service];
      if (!image) throw new Error(`no image for ${step.service}`);
      const name = P.drillName(a.id, n * 10 + k, 'maria');
      const pw = crypto.randomBytes(16).toString('hex');
      await container(a, name, ['-e', `MARIADB_ROOT_PASSWORD=${pw}`, '-e', 'MARIADB_DATABASE=drill', image]);
      // Over TCP: the temporary server of the image's init only has a socket.
      await waitUntil(
        a,
        'MariaDB',
        async () =>
          (await drun(a, 'docker', ['exec', name, 'healthcheck.sh', '--connect'], { timeoutMs: 15_000 })).code === 0,
        300,
      );
      // The same script as a real restore.
      const r = await drun(a, 'docker', ['exec', '-i', name, 'bash', '-c', MARIADB_RESTORE], { input: file });
      stop(a);
      if (r.code !== 0) {
        checks.push({ name: step.file, level: 'error', detail: `not restored: ${tail(r.stderr, 3)}` });
        continue;
      }
      const c = await drunOk(a, 'docker', ['exec', name, 'bash', '-c', MARIADB_COUNT], { timeoutMs: 60 * 60_000 });
      checks.push({ name: step.file, level: 'ok', detail: 'restored into a throwaway MariaDB' });
      const liveOut = liveEnv ? await liveExec(step.service, ['bash', '-c', MARIADB_COUNT]) : null;
      checks.push(
        ...P.compareCounts(P.tabCounts(c), null, liveOut === null ? null : P.tabCounts(liveOut)).map((x) => ({
          ...x,
          name: `${step.file}: ${x.name}`,
        })),
      );
    } else if (step.type === 'mongodump') {
      const image = images[step.service];
      if (!image) throw new Error(`no image for ${step.service}`);
      const name = P.drillName(a.id, n * 10 + k, 'mongo');
      const pw = crypto.randomBytes(16).toString('hex');
      await container(a, name, [
        '-e',
        'MONGO_INITDB_ROOT_USERNAME=hangardrill',
        '-e',
        `MONGO_INITDB_ROOT_PASSWORD=${pw}`,
        image,
        '--wiredTigerCacheSizeGB',
        '0.25',
        '--setParameter',
        'diagnosticDataCollectionEnabled=false',
      ]);
      const auth = ['--quiet', '--username', 'hangardrill', '--password', pw, '--authenticationDatabase', 'admin'];
      // The image starts a temporary mongod for its init first: wait for the real one.
      await waitUntil(
        a,
        'MongoDB',
        async () => {
          const logs = await drun(a, 'docker', ['logs', name], { timeoutMs: 30_000 });
          if (!/init process complete/i.test(logs.stdout + logs.stderr)) return false;
          return (
            await drun(a, 'docker', ['exec', name, 'mongosh', ...auth, '--eval', "db.adminCommand('ping').ok"], {
              timeoutMs: 30_000,
            })
          ).stdout
            .trim()
            .endsWith('1');
        },
        300,
      );
      const r = await drun(a, 'docker', ['exec', '-i', name, 'mongorestore', ...auth, '--archive', '--gzip'], {
        input: file,
      });
      stop(a);
      const c = await drun(a, 'docker', ['exec', name, 'mongosh', ...auth, '--eval', MONGO_COUNT], {
        timeoutMs: 30 * 60_000,
      });
      stop(a);
      if (c.code !== 0) {
        checks.push({ name: step.file, level: 'error', detail: `not restored: ${tail(r.stderr || c.stderr, 3)}` });
        continue;
      }
      checks.push({
        name: step.file,
        level: r.code === 0 ? 'ok' : 'warn',
        detail:
          r.code === 0
            ? 'restored into a throwaway MongoDB'
            : `restored, mongorestore finished with warnings: ${tail(r.stderr, 2)}`,
      });
      const liveOut = liveEnv
        ? await liveExec(step.service, [
            'mongosh',
            '--quiet',
            '--username',
            fill(step.user, liveEnv),
            '--password',
            fill(step.password, liveEnv),
            '--authenticationDatabase',
            'admin',
            '--eval',
            MONGO_COUNT,
          ])
        : null;
      checks.push(
        ...P.compareCounts(json(c.stdout), null, liveOut ? json(liveOut) : null).map((x) => ({
          ...x,
          name: `${step.file}: ${x.name.replace('row', 'document')}`,
        })),
      );
    } else if (step.type === 'redis') {
      const image = images[step.service];
      if (!image) throw new Error(`no image for ${step.service}`);
      const vol = P.drillName(a.id, n * 10 + k, 'vol');
      await volume(a, vol);
      const load = P.drillName(a.id, n * 10 + k, 'load');
      a.containers.add(load);
      await drunOk(
        a,
        'docker',
        [
          'run',
          '--rm',
          '-i',
          '--name',
          load,
          ...labels(a),
          '--network',
          'none',
          '-v',
          `${vol}:/data`,
          HELPER,
          'sh',
          '-c',
          'cat > /data/dump.rdb',
        ],
        { input: file },
      );
      const name = P.drillName(a.id, n * 10 + k, 'redis');
      await container(a, name, [
        '-v',
        `${vol}:/data`,
        image,
        'redis-server',
        '--dir',
        '/data',
        '--dbfilename',
        'dump.rdb',
        '--appendonly',
        'no',
        '--save',
        '',
      ]);
      await waitUntil(
        a,
        'Redis',
        async () =>
          (await drun(a, 'docker', ['exec', name, 'redis-cli', 'ping'], { timeoutMs: 15_000 })).stdout.trim() ===
          'PONG',
        600,
      );
      const info = await drunOk(a, 'docker', ['exec', name, 'redis-cli', 'INFO', 'keyspace'], { timeoutMs: 60_000 });
      const keys = P.keyspaceKeys(info);
      checks.push({ name: step.file, level: 'ok', detail: 'loaded into a throwaway Redis' });
      const liveOut = liveEnv ? await liveExec(step.service, ['redis-cli', 'INFO', 'keyspace']) : null;
      checks.push({
        ...P.compareKeys(keys, liveOut === null ? null : P.keyspaceKeys(liveOut)),
        name: `${step.file}: anahtarlar`,
      });
    } else if (step.type === 'volume') {
      const vol = P.drillName(a.id, n * 10 + k, 'vol');
      await volume(a, vol);
      const load = P.drillName(a.id, n * 10 + k, 'load');
      a.containers.add(load);
      const out = await drunOk(
        a,
        'docker',
        [
          'run',
          '--rm',
          '-i',
          '--name',
          load,
          ...labels(a),
          '--network',
          'none',
          '-v',
          `${vol}:/v`,
          HELPER,
          'sh',
          '-c',
          'tar -C /v -xf - && find /v -type f | wc -l && du -sk /v | cut -f1',
        ],
        {
          input: file,
        },
      );
      const [files, kb] = out
        .trim()
        .split('\n')
        .map((x) => Number(x.trim()));
      checks.push({
        name: step.file,
        level: files > 0 ? 'ok' : 'warn',
        detail: files > 0 ? `${files} files, ${P.fmtBytes((kb || 0) * 1024)} restored` : 'the archive is empty',
      });
    }
  }
  const known = new Set(tm.backup.map((s) => `${s.file}.age`));
  const extra = names.filter((x) => !known.has(x));
  if (extra.length)
    checks.push({ name: 'template', level: 'warn', detail: `files the template does not know: ${extra.join(', ')}` });
  res.durations.restoreMs = Date.now() - t;
}
