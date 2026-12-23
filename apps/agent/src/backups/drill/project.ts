// Restores a project for a drill.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { run, tail } from '../../lib/exec.ts';
import { projectDir } from '../../supabase/projects.ts';
import { COUNT_SQL, parseCounts } from '../../supabase/counts.ts';
import { checkPgRestore } from '../pg-restore-check.ts';
import { pgImage } from '../verify.ts';
import { projectBucket } from '../../supabase/storage-bucket.ts';
import * as P from '../drill-plan.ts';
import { manifestObjectNames } from '../../lib/safe-names.ts';
import { VAULT_KEY_OBJECT, parseVaultKey, vaultKeyDeclared } from '../../supabase/vault-key.ts';
import {
  type Active,
  stop,
  json,
  type ItemResult,
  manifestOf,
  ensureSpace,
  fetchObjects,
  container,
  waitUntil,
  drun,
  drunOk,
} from './common.ts';

async function walk(dir: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    for (const e of await fs.readdir(d, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) {
        files++;
        bytes += (await fs.lstat(p).catch(() => ({ size: 0 }))).size;
      }
    }
  }
  return { files, bytes };
}

// ---------------- Supabase projects ----------------

async function liveProjectCounts(a: Active, slug: string): Promise<Record<string, number> | null> {
  const dir = projectDir(slug);
  if (!existsSync(path.join(dir, '.env'))) return null;
  const ps = await run('docker', ['compose', 'ps', '--status', 'running', '--services'], {
    cwd: dir,
    timeoutMs: 60_000,
  });
  // A stopped project stays stopped: no live comparison.
  if (!ps.stdout.split('\n').includes('db')) return null;
  const r = await run(
    'docker',
    ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-tAc', COUNT_SQL],
    { cwd: dir, timeoutMs: 30 * 60_000 },
  );
  stop(a);
  return r.code === 0 ? json(r.stdout) : null;
}

export async function projectItem(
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
  await ensureSpace(
    'project',
    Object.values(man.objects).reduce((x, y) => x + y, 0),
  );
  const names = manifestObjectNames(man.objects);
  if (!names.includes('db.dump.age')) throw new Error('the backup has no database dump');
  const got = await fetchObjects(a, idFile, source, names, work, res.durations);
  res.bytes = got.bytes;
  const t = Date.now();
  const checks = res.checks;
  const name = P.drillName(a.id, n, 'pg');
  await container(a, name, ['-e', `POSTGRES_PASSWORD=${crypto.randomBytes(16).toString('hex')}`, await pgImage()]);
  await waitUntil(
    a,
    'Postgres',
    async () =>
      (
        await drun(a, 'docker', ['exec', name, 'pg_isready', '-U', 'supabase_admin', '-h', 'localhost'], {
          timeoutMs: 15_000,
        })
      ).code === 0,
    300,
  );
  // The image's init scripts run before the final start; give them a moment.
  await new Promise((r) => setTimeout(r, 5000));
  const psql = ['exec', '-i', name, 'psql', '-U', 'supabase_admin', '-h', 'localhost'];
  if (got.files['roles.sql.age'])
    await drun(a, 'docker', [...psql, '-d', 'postgres', '-q'], { input: got.files['roles.sql.age'] });
  await drunOk(a, 'docker', [...psql, '-d', 'template1', '-qc', 'drop database postgres with (force)'], {
    timeoutMs: 300_000,
  });
  const restore = await drun(
    a,
    'docker',
    ['exec', '-i', name, 'pg_restore', '-U', 'supabase_admin', '-h', 'localhost', '-d', 'template1', '--create'],
    { input: got.files['db.dump.age'] },
  );
  stop(a);
  // The same acceptance as a real restore (restore.ts restoreProject).
  const problems = checkPgRestore(restore.stderr, { supabase: true, exitCode: restore.code });
  const warnings = problems.tolerated.length;
  const counted = await drun(
    a,
    'docker',
    ['exec', name, 'psql', '-U', 'supabase_admin', '-h', 'localhost', '-d', 'postgres', '-tAc', COUNT_SQL],
    { timeoutMs: 60 * 60_000 },
  );
  stop(a);
  if (counted.code !== 0) {
    checks.push({
      name: 'database',
      level: 'error',
      detail: `not restored: ${tail(restore.stderr || counted.stderr, 3)}`,
    });
    res.durations.restoreMs = Date.now() - t;
    return;
  }
  const restored = json(counted.stdout) as Record<string, number>;
  checks.push(
    problems.critical.length
      ? {
          name: 'database',
          level: 'error',
          detail:
            `restored with ${problems.critical.length} error(s) on the data (a real restore would fail): ${problems.critical.slice(0, 3).join('; ')}`.slice(
              0,
              600,
            ),
        }
      : {
          name: 'database',
          level: 'ok',
          detail: `restored into a throwaway Postgres${warnings ? ` (${warnings} pg_restore warnings)` : ''}`,
        },
  );
  // Older backups carry the counts in their manifest; newer ones encrypted.
  const declared = (man.counts !== undefined && man.counts !== null) || !!got.files['counts.json.age'];
  const atBackup =
    man.counts !== undefined && man.counts !== null
      ? parseCounts(man.counts)
      : got.files['counts.json.age']
        ? parseCounts(await fs.readFile(got.files['counts.json.age'], 'utf8'))
        : null;
  // Counts the backup has but that cannot be read: an error, not "none".
  if (declared && !atBackup)
    checks.push({ name: 'row counts', level: 'error', detail: "the backup's row counts cannot be read" });
  else checks.push(...P.compareCounts(restored, atBackup, live ? await liveProjectCounts(a, slug) : null));

  if (got.files['storage.tar.age']) {
    const dir = path.join(work, 'storage');
    await fs.mkdir(dir, { mode: 0o700 });
    const x = await drun(a, 'tar', ['-C', dir, '-xf', got.files['storage.tar.age']]);
    stop(a);
    if (x.code !== 0)
      checks.push({ name: 'files', level: 'error', detail: `the Storage archive did not open: ${tail(x.stderr, 2)}` });
    else {
      const w = await walk(dir);
      const objects = Number(restored['storage.objects'] ?? 0);
      const liveFiles =
        live &&
        !(await projectBucket(projectDir(slug))) &&
        existsSync(path.join(projectDir(slug), 'volumes', 'storage'))
          ? (await walk(path.join(projectDir(slug), 'volumes', 'storage'))).files
          : null;
      const detail = `${w.files} files, ${P.fmtBytes(w.bytes)} restored; ${objects} Storage objects${liveFiles !== null ? `, ${liveFiles} files live` : ''}`;
      const level: P.Level =
        w.files < objects
          ? 'error'
          : liveFiles !== null && liveFiles - w.files > 100 && w.files < liveFiles * 0.5
            ? 'warn'
            : 'ok';
      checks.push({ name: 'files', level, detail: w.files < objects ? `missing: ${detail}` : detail });
    }
  } else checks.push({ name: 'files', level: 'error', detail: 'the backup has no Storage archive' });

  if (got.files['config.tar.age']) {
    const l = await drun(a, 'tar', ['-tf', got.files['config.tar.age']]);
    const list = l.stdout.split('\n');
    const fns = new Set(
      list
        .map((p) => /^(?:\.\/)?volumes\/functions\/([^/]+)\//.exec(p)?.[1])
        .filter((x): x is string => !!x && x !== 'main'),
    );
    const env = list.some((p) => /^(\.\/)?\.env$/.test(p));
    checks.push({
      name: 'settings',
      level: env ? 'ok' : 'error',
      detail: env
        ? `keys and settings present${fns.size ? `, ${fns.size} Edge Functions` : ''}`
        : 'no .env: it cannot be restored with the old keys',
    });
  } else checks.push({ name: 'settings', level: 'error', detail: 'the backup has no settings archive' });

  // Vault's key, when the manifest says the backup has it (vault-key.ts).
  if (vaultKeyDeclared(man)) {
    const f = got.files[VAULT_KEY_OBJECT];
    const ok = !!f && parseVaultKey(await fs.readFile(f, 'utf8').catch(() => '')) !== null;
    checks.push(
      ok
        ? { name: 'vault key', level: 'ok', detail: "Vault's key is present" }
        : {
            name: 'vault key',
            level: 'error',
            detail: `the backup says it carries Vault's key, but ${f ? 'it is not a valid key' : 'it is missing'}`,
          },
    );
  }
  res.durations.restoreMs = Date.now() - t;
}
