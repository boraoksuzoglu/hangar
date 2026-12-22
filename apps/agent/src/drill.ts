// Restore drill, agent side: open the newest backups on this server in
// throwaway containers, check them, measure how long it takes, remove
// everything again. The core (server/drill.ts) decides what to open and
// calls this agent item by item; joined servers do their own part.
//
// Safety:
//   - Containers and volumes are named hangar-drill-<id>-<n>-<what> and
//     labelled hangar.drill=<id>: no network (--network none), no ports,
//     memory/CPU/pids limits. Files go to $HANGAR_HOME/drill/<id> (0700).
//   - Every item removes what it made (finally); the agent removes any
//     leftovers when it starts and when the core asks (sweep).
//   - One drill at a time on a server; an item refuses to start when the
//     disk would get too full (drill-plan.ts spaceCheck).
//   - Live resources are only read: row/key counts of running databases and
//     the number of Storage files. Nothing live is started, stopped or written.
//   - The private key comes with each request, goes to a 0600 file in
//     /dev/shm for the item (backup.ts withIdentity) and is removed right
//     after; it is never logged or kept.

import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { closeSync, existsSync, openSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { run, tail, type ExecResult } from './exec.ts';
import { AgentError, HANGAR_HOME, projectDir } from './projects.ts';
import { listObjects, rcloneEnv, REMOTE, requireConfig, withIdentity } from './backup.ts';
import { COUNT_SQL, parseCounts } from './counts.ts';
import { checkPgRestore } from './pg-restore-check.ts';
import { pgImage } from './verify.ts';
import { composeImages } from './upgrade.ts';
import { completeSqlDump, fill, templateManifest, MARIADB_RESTORE, SERVICE_SLUG_RE } from './services.ts';
import { parseEnv } from './project-env.ts';
import { projectBucket } from './storage-bucket.ts';
import * as P from './drill-plan.ts';
import { inside, isSafeObjectName, manifestObjectNames } from './safe-names.ts';
import { VAULT_KEY_OBJECT, parseVaultKey, vaultKeyDeclared } from './vault-key.ts';
import { agentConfig } from './config.ts';
import { folderManifest, FOLDERS_SOURCE_RE, folderVolumeHere } from './folders.ts';

const TEMPLATES = agentConfig().templates;
const DIR = path.join(HANGAR_HOME, 'drill');
const MEMORY = agentConfig().drillMemory;
const CPUS = agentConfig().drillCpus;
const HELPER = 'alpine:3';
// A claim the core stopped talking to (it crashed) frees the server after this.
const STALE_MS = 12 * 3600_000;

type Active = {
  id: string;
  touched: number;
  cancelled: boolean;
  busy: boolean;
  n: number;
  children: Set<ChildProcess>;
  containers: Set<string>;
  volumes: Set<string>;
};
let active: Active | null = null;

type ItemResult = {
  level: P.Level;
  checks: P.DrillCheck[];
  durations: P.Durations;
  bytes: number;
  backupAt: string | null;
  live: boolean;
  cancelled?: boolean;
};

function claim(id: unknown): Active {
  if (typeof id !== 'string' || !P.DRILL_ID_RE.test(id)) throw new AgentError(400, 'invalid drill id');
  if (active && active.id !== id) {
    if (Date.now() - active.touched < STALE_MS)
      throw new AgentError(409, 'another restore drill is running on this server');
    const old = active.id;
    void sweep(old).catch(() => {});
  }
  if (!active || active.id !== id)
    active = {
      id,
      touched: Date.now(),
      cancelled: false,
      busy: false,
      n: 0,
      children: new Set(),
      containers: new Set(),
      volumes: new Set(),
    };
  active.touched = Date.now();
  return active;
}

const stop = (a: Active) => {
  if (a.cancelled) throw new AgentError(409, 'drill cancelled');
};

// Like exec.run, but the process belongs to the drill (cancel kills it) and
// stdin can be a file.
function drun(
  a: Active,
  cmd: string,
  args: string[],
  opts: { input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<ExecResult> {
  stop(a);
  return new Promise((resolve) => {
    const fd = opts.input ? openSync(opts.input, 'r') : undefined;
    const child = spawn(cmd, args, { env: opts.env ?? process.env, stdio: [fd ?? 'ignore', 'pipe', 'pipe'] });
    a.children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (d) => {
      if (stdout.length < 4_000_000) stdout += d;
    });
    child.stderr!.on('data', (d) => {
      if (stderr.length < 5_000_000) stderr += d;
    });
    const timer = setTimeout(
      () => {
        stderr += `\n[timeout after ${opts.timeoutMs} ms]`;
        child.kill('SIGKILL');
      },
      opts.timeoutMs ?? 3 * 3600_000,
    );
    const done = (code: number) => {
      clearTimeout(timer);
      a.children.delete(child);
      if (fd !== undefined) closeSync(fd);
      resolve({ code, stdout, stderr });
    };
    child.on('error', (e) => {
      stderr += String(e);
      done(-1);
    });
    child.on('close', (code) => done(code ?? -1));
  });
}

async function drunOk(a: Active, cmd: string, args: string[], opts: Parameters<typeof drun>[3] = {}) {
  const r = await drun(a, cmd, args, opts);
  stop(a);
  if (r.code !== 0)
    throw new Error(`${cmd === 'docker' ? `docker ${args[0]}` : cmd} failed: ${tail(r.stderr || r.stdout, 4)}`);
  return r.stdout;
}

const labels = (a: Active) => ['--label', `${P.DRILL_LABEL}=${a.id}`];
const limits = ['--network', 'none', '--memory', MEMORY, '--cpus', CPUS, '--pids-limit', '2048'];

async function container(a: Active, name: string, args: string[]) {
  a.containers.add(name);
  await drunOk(a, 'docker', ['run', '-d', '--name', name, ...labels(a), ...limits, ...args], {
    timeoutMs: 30 * 60_000,
  });
}

async function volume(a: Active, name: string) {
  a.volumes.add(name);
  await drunOk(a, 'docker', ['volume', 'create', ...labels(a), name], { timeoutMs: 60_000 });
}

async function waitUntil(a: Active, what: string, ok: () => Promise<boolean>, seconds: number) {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    stop(a);
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`${what} did not start in ${seconds} s`);
}

async function removeItemResources(a: Active) {
  for (const c of a.containers) await run('docker', ['rm', '-f', '-v', c], { timeoutMs: 120_000 });
  a.containers.clear();
  for (const v of a.volumes) await run('docker', ['volume', 'rm', '-f', v], { timeoutMs: 120_000 });
  a.volumes.clear();
}

// Remove what drills left behind: every drill's (startup, core request) or one's.
export async function sweep(id?: string) {
  const ps = await run('docker', ['ps', '-a', '--filter', `label=${P.DRILL_LABEL}`, '--format', '{{.Names}}'], {
    timeoutMs: 60_000,
  });
  const vols = await run('docker', ['volume', 'ls', '--filter', `label=${P.DRILL_LABEL}`, '--format', '{{.Name}}'], {
    timeoutMs: 60_000,
  });
  const containers = P.sweepable(ps.stdout, id);
  const volumes = P.sweepable(vols.stdout, id);
  for (const c of containers) await run('docker', ['rm', '-f', '-v', c], { timeoutMs: 120_000 });
  for (const v of volumes) await run('docker', ['volume', 'rm', '-f', v], { timeoutMs: 120_000 });
  let dirs = 0;
  for (const d of await fs.readdir(DIR).catch(() => [] as string[])) {
    if (!P.DRILL_ID_RE.test(d) || (id && d !== id)) continue;
    await fs.rm(path.join(DIR, d), { recursive: true, force: true });
    dirs++;
  }
  return { containers: containers.length, volumes: volumes.length, dirs };
}

// ---------------- download + decrypt, timed ----------------

async function manifestOf(prefix: string): Promise<{
  objects: Record<string, number>;
  createdAt?: string;
  counts?: unknown;
  template?: string;
  vaultKey?: unknown;
}> {
  const { s3 } = requireConfig();
  const r = await run('rclone', ['cat', `${REMOTE}:${s3.bucket}/${prefix}/manifest.json`], {
    timeoutMs: 120_000,
    env: rcloneEnv(s3),
  });
  if (r.code !== 0) throw new AgentError(404, `no manifest at ${prefix}`);
  return JSON.parse(r.stdout);
}

// `names` come from the bucket (manifest.json): each must be a plain object
// name, and every local path stays inside `work`.
async function fetchObjects(a: Active, idFile: string, prefix: string, names: string[], work: string, d: P.Durations) {
  const { s3 } = requireConfig();
  for (const n of names)
    if (!isSafeObjectName(n))
      throw new Error(`unexpected object name in the backup: ${JSON.stringify(String(n).slice(0, 80))}`);
  await fs.mkdir(path.join(work, 'enc'), { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(work, 'plain'), { recursive: true, mode: 0o700 });
  let bytes = 0;
  const t0 = Date.now();
  for (const n of names) {
    const enc = inside(work, 'enc', n);
    const r = await drun(a, 'rclone', ['copyto', `${REMOTE}:${s3.bucket}/${prefix}/${n}`, enc], { env: rcloneEnv(s3) });
    stop(a);
    if (r.code !== 0) throw new Error(`${n}: download failed: ${tail(r.stderr, 3)}`);
    bytes += (await fs.stat(enc)).size;
  }
  d.downloadMs = Date.now() - t0;
  const t1 = Date.now();
  const out: Record<string, string> = {};
  for (const n of names) {
    const plain = inside(work, 'plain', n.replace(/\.age$/, ''));
    const enc = inside(work, 'enc', n);
    const r = await drun(a, 'age', ['-d', '-i', idFile, '-o', plain, enc]);
    stop(a);
    if (r.code !== 0) throw new Error(`${n}: decryption failed (wrong private key?): ${tail(r.stderr, 2)}`);
    await fs.rm(enc, { force: true });
    out[n] = plain;
  }
  d.decryptMs = Date.now() - t1;
  return { files: out, bytes };
}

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

async function ensureSpace(kind: P.SpaceItem['kind'], bytes: number) {
  const st = await fs.statfs(HANGAR_HOME);
  const c = P.spaceCheck(st.bavail * st.bsize, st.blocks * st.bsize, [{ kind, bytes }]);
  if (!c.ok)
    throw new AgentError(
      507,
      `not enough disk space: ${P.fmtBytes(c.free)} free, ~${P.fmtBytes(c.needed)} needed plus ${P.fmtBytes(c.reserve)} kept free`,
    );
}

const json = (s: string) => JSON.parse(s.trim().split('\n').filter(Boolean).pop() || '{}');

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

async function projectItem(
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
  // The same acceptance as a real restore (backup.ts restoreProject).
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

// ---------------- services ----------------

const MONGO_COUNT = `const o={};db.adminCommand({listDatabases:1}).databases.forEach(function(d){if(['admin','config','local'].indexOf(d.name)>=0)return;const s=db.getSiblingDB(d.name);s.getCollectionNames().forEach(function(c){if(c.indexOf('system.')!==0)o[d.name+'.'+c]=s.getCollection(c).estimatedDocumentCount()})});print(JSON.stringify(o))`;

// Exact rows per table, one "name<TAB>count" line each (information_schema only estimates them).
const MARIADB_COUNT = `set -e
export MYSQL_PWD="$MARIADB_ROOT_PASSWORD"
q=$(mariadb --user=root -N -r -e "SELECT CONCAT('SELECT ', QUOTE(table_name), ', COUNT(*) FROM ', CHAR(96), REPLACE(table_name, CHAR(96), CONCAT(CHAR(96), CHAR(96))), CHAR(96), ';') FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type IN ('BASE TABLE', 'SYSTEM VERSIONED')" "$MARIADB_DATABASE")
[ -z "$q" ] || mariadb --user=root -N -e "$q" "$MARIADB_DATABASE"`;

async function serviceItem(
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

// ---------------- persistent folders of apps ----------------

async function appItem(
  a: Active,
  n: number,
  slug: string,
  source: string,
  live: boolean,
  idFile: string,
  work: string,
  res: ItemResult,
) {
  const man = await folderManifest(source);
  res.backupAt = man.createdAt ?? null;
  await ensureSpace(
    'app',
    Object.values(man.objects).reduce((x, y) => x + y, 0),
  );
  const got = await fetchObjects(
    a,
    idFile,
    source,
    man.folders.map((f) => f.object),
    work,
    res.durations,
  );
  res.bytes = got.bytes;
  const t = Date.now();
  const count = 'find /v -type f | wc -l && du -sk /v | cut -f1';
  let k = 0;
  for (const f of man.folders) {
    k++;
    const inVolume = async (vol: string, ro: boolean, script: string, input?: string) => {
      const name = P.drillName(a.id, n * 10 + k, ro ? 'live' : 'load');
      a.containers.add(name);
      const mount = `type=volume,source=${vol},target=/v${ro ? ',readonly' : ''}`;
      const out = await drunOk(
        a,
        'docker',
        [
          'run',
          '--rm',
          '-i',
          '--name',
          name,
          ...labels(a),
          '--network',
          'none',
          '--mount',
          mount,
          HELPER,
          'sh',
          '-c',
          script,
        ],
        input ? { input } : {},
      );
      const [files, kb] = out
        .trim()
        .split('\n')
        .map((x) => Number(x.trim()));
      return { files, bytes: (kb || 0) * 1024 };
    };
    try {
      const vol = P.drillName(a.id, n * 10 + k, 'vol');
      await volume(a, vol);
      const r = await inVolume(vol, false, `tar -C /v -xf - && ${count}`, got.files[f.object]);
      const real = !r.files && live ? await folderVolumeHere(slug, f.path) : null;
      const now = real ? (await inVolume(real, true, count)).files : null;
      res.checks.push(P.folderCheck(f.path, r.files, r.bytes, now));
    } catch (e) {
      stop(a);
      res.checks.push({ name: f.path, level: 'error', detail: `not restored: ${(e as Error).message.slice(0, 300)}` });
    }
  }
  res.durations.restoreMs = Date.now() - t;
}

// ---------------- the core's calls ----------------

export async function drillPreflight(input: { id?: unknown; items?: unknown }) {
  if (typeof input.id !== 'string' || !P.DRILL_ID_RE.test(input.id)) throw new AgentError(400, 'invalid drill id');
  const items = (Array.isArray(input.items) ? input.items : []).filter(
    (i): i is { kind: P.ItemKind; bytes: number; template?: string } =>
      !!i && ['registry', 'project', 'service', 'app'].includes(i.kind) && typeof i.bytes === 'number',
  );
  const st = await fs.statfs(HANGAR_HOME);
  const total = st.blocks * st.bsize;
  const space = P.spaceCheck(st.bavail * st.bsize, total, items);
  const busy = !!active && active.id !== input.id && Date.now() - active.touched < STALE_MS;
  // Images the throwaway containers use (pulled on first use if missing).
  const want = new Set<string>();
  if (items.some((i) => i.kind === 'project')) want.add(await pgImage().catch(() => ''));
  if (items.some((i) => i.kind === 'app')) want.add(HELPER);
  for (const t of new Set(items.map((i) => i.template).filter((x): x is string => !!x && /^[a-z0-9-]+$/.test(x)))) {
    const tm = await templateManifest(t).catch(() => null);
    if (!tm) continue;
    const imgs = composeImages(
      await fs.readFile(path.join(TEMPLATES, 'services', t, 'compose.yml'), 'utf8').catch(() => ''),
    );
    for (const s of tm.backup) {
      if ('service' in s && imgs[s.service]) want.add(imgs[s.service]);
      if (s.type === 'redis' || s.type === 'volume') want.add(HELPER);
    }
  }
  want.delete('');
  const missingImages: string[] = [];
  for (const img of want)
    if ((await run('docker', ['image', 'inspect', '--format', '{{.Id}}', img], { timeoutMs: 30_000 })).code !== 0)
      missingImages.push(img);
  const docker =
    (await run('docker', ['version', '--format', '{{.Server.Version}}'], { timeoutMs: 30_000 })).code === 0;
  return { ...space, total, busy, docker, images: [...want], missingImages };
}

export async function drillBegin(input: { id?: unknown }) {
  const a = claim(input.id);
  await fs.mkdir(path.join(DIR, a.id), { recursive: true, mode: 0o700 });
  await fs.chmod(DIR, 0o700);
  return { ok: true };
}

export async function drillCancel(input: { id?: unknown }) {
  if (!active || active.id !== input.id) return { ok: true, running: false };
  const a = active;
  a.cancelled = true;
  for (const c of a.children) c.kill('SIGKILL');
  for (const c of a.containers) await run('docker', ['rm', '-f', '-v', c], { timeoutMs: 120_000 });
  return { ok: true, running: a.busy };
}

export async function drillEnd(input: { id?: unknown }) {
  if (typeof input.id !== 'string' || !P.DRILL_ID_RE.test(input.id)) throw new AgentError(400, 'invalid drill id');
  if (active?.id === input.id) {
    if (active.busy) await drillCancel(input);
    active = null;
  }
  return sweep(input.id);
}

// Startup and core restarts: nothing of an older drill can still be running.
export async function drillSweep() {
  if (active) await drillCancel({ id: active.id });
  active = null;
  return sweep();
}

const SOURCE_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/;
const SERVICE_SOURCE_RE = /^_services\/([a-z][a-z0-9-]{1,30}[a-z0-9])\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/;

// One project, service or app (its persistent folders): download, decrypt, restore into throwaway
// containers, check, remove. Failures come back as a result, not an error.
export async function drillItem(input: {
  id?: unknown;
  item?: { kind?: unknown; slug?: unknown; source?: unknown; live?: unknown };
  identity?: unknown;
}) {
  const a = claim(input.id);
  const it = input.item ?? {};
  const kind = it.kind;
  const slug = typeof it.slug === 'string' ? it.slug : '';
  const source = typeof it.source === 'string' ? it.source : '';
  if (
    kind === 'project'
      ? !SOURCE_RE.test(source) || !source.startsWith(`${slug}/`)
      : kind === 'service'
        ? SERVICE_SOURCE_RE.exec(source)?.[1] !== slug || !SERVICE_SLUG_RE.test(slug)
        : kind === 'app'
          ? FOLDERS_SOURCE_RE.exec(source)?.[1] !== slug
          : true
  )
    throw new AgentError(400, 'invalid drill item');
  if (a.busy) throw new AgentError(409, 'a drill item is already running on this server');
  a.busy = true;
  const n = ++a.n;
  const work = path.join(DIR, a.id, String(n));
  const res: ItemResult = {
    level: 'ok',
    checks: [],
    durations: { downloadMs: 0, decryptMs: 0, restoreMs: 0 },
    bytes: 0,
    backupAt: null,
    live: it.live === true,
  };
  try {
    await fs.mkdir(work, { recursive: true, mode: 0o700 });
    await withIdentity(typeof input.identity === 'string' ? input.identity : '', (idFile) =>
      kind === 'project'
        ? projectItem(a, n, slug, source, it.live === true, idFile, work, res)
        : (kind === 'app' ? appItem : serviceItem)(a, n, slug, source, it.live === true, idFile, work, res),
    );
  } catch (e) {
    res.cancelled = a.cancelled;
    res.checks.push({
      name: a.cancelled ? 'cancelled' : 'drill',
      level: a.cancelled ? 'warn' : 'error',
      detail: a.cancelled ? 'the drill was cancelled' : (e as Error).message.slice(0, 400),
    });
  } finally {
    await removeItemResources(a);
    await fs.rm(work, { recursive: true, force: true });
    a.busy = false;
    a.touched = Date.now();
  }
  res.level = res.cancelled ? 'warn' : P.levelOf(res.checks);
  return res;
}

// Paths in the registry tarball the core checks against (names only).
async function markers(root: string): Promise<string[]> {
  const out: string[] = [];
  const ls = (p: string) => fs.readdir(path.join(root, p), { withFileTypes: true }).catch(() => []);
  const there = (p: string) => existsSync(path.join(root, p));
  for (const e of await ls('data')) if (e.isFile()) out.push(`data/${e.name}`);
  if (there('hangar.env')) out.push('hangar.env');
  const tree = async (base: string) => {
    for (const e of await ls(`${base}apps`)) {
      for (const f of ['env', 'source'])
        if (there(`${base}apps/${e.name}/${f}`)) out.push(`${base}apps/${e.name}/${f}`);
    }
    for (const e of await ls(`${base}services`))
      if (there(`${base}services/${e.name}/.env`)) out.push(`${base}services/${e.name}/.env`);
  };
  await tree('');
  for (const s of await ls('servers')) if (s.isDirectory()) await tree(`servers/${s.name}/`);
  return out.sort();
}

// Hangar's own backup: decrypt, unpack, open the registry copy and compare
// it with the live registry (the core sends its summary).
export async function drillRegistry(input: { id?: unknown; source?: unknown; identity?: unknown; live?: unknown }) {
  const a = claim(input.id);
  const source = typeof input.source === 'string' ? input.source : '';
  if (!/^_hangar\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/.test(source)) throw new AgentError(400, 'invalid drill item');
  if (a.busy) throw new AgentError(409, 'a drill item is already running on this server');
  a.busy = true;
  const n = ++a.n;
  const work = path.join(DIR, a.id, String(n));
  const res: ItemResult = {
    level: 'ok',
    checks: [],
    durations: { downloadMs: 0, decryptMs: 0, restoreMs: 0 },
    bytes: 0,
    backupAt: null,
    live: true,
  };
  let summary: P.RegistrySummary | null = null;
  let files: string[] = [];
  try {
    await fs.mkdir(work, { recursive: true, mode: 0o700 });
    const { s3 } = requireConfig();
    // Recursive: joined servers' uploaded code sits under servers/ next to the tarball.
    const objects = Object.fromEntries(((await listObjects(s3, source)) ?? []).map((o) => [o.Path, o.Size]));
    const obj = 'hangar.tar.age' in objects ? 'hangar.tar.age' : 'hangar.db.age' in objects ? 'hangar.db.age' : null;
    if (!obj) throw new Error('the Hangar backup has neither hangar.tar.age nor hangar.db.age');
    if ('manifest.json' in objects) res.backupAt = (await manifestOf(source)).createdAt ?? null;
    if (!res.backupAt) {
      const m = /(\d{4}-\d{2}-\d{2})\/(\d{2})(\d{2})(\d{2})Z$/.exec(source)!;
      res.backupAt = `${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`;
    }
    await ensureSpace('registry', objects[obj]);
    await withIdentity(typeof input.identity === 'string' ? input.identity : '', async (idFile) => {
      const got = await fetchObjects(a, idFile, source, [obj], work, res.durations);
      res.bytes = got.bytes;
      const t = Date.now();
      let reg = got.files[obj];
      if (obj === 'hangar.tar.age') {
        const root = path.join(work, 'x');
        await fs.mkdir(root, { mode: 0o700 });
        await drunOk(a, 'tar', ['-C', root, '-xf', got.files[obj]]);
        files = [...(await markers(root)), ...P.sourceMarkers(Object.keys(objects))].sort();
        reg = path.join(root, 'data', 'registry-backup.db');
        if (!existsSync(reg)) throw new Error('the Hangar backup has no registry copy');
      }
      const db = new DatabaseSync(reg, { readOnly: true });
      try {
        const qc = (db.prepare('PRAGMA quick_check').get() as Record<string, string>) ?? {};
        const ok = Object.values(qc)[0] === 'ok';
        res.checks.push({
          name: 'registry',
          level: ok ? 'ok' : 'error',
          detail: ok ? 'opened, integrity check passed' : `integrity check: ${Object.values(qc)[0]}`,
        });
        summary = P.registrySummary(db);
      } finally {
        db.close();
      }
      const live = input.live as P.RegistrySummary | undefined;
      if (live && typeof live === 'object' && live.counts)
        res.checks.push(...P.compareRegistry(summary, live, res.backupAt));
      if (obj === 'hangar.tar.age') {
        const miss = ['data/secret.key', 'hangar.env'].filter((f) => !files.includes(f));
        res.checks.push(
          miss.length
            ? {
                name: 'files',
                level: 'warn',
                detail: `not in the backup: ${miss.join(', ')} (two-step sign-in, SMTP and channel secrets or the server settings must be entered by hand)`,
              }
            : {
                name: 'files',
                level: 'ok',
                detail: `the encryption key, hangar.env, ${files.filter((f) => /\/env$|\.env$/.test(f)).length} env files and the uploaded code of ${files.filter((f) => /\/source$/.test(f)).length} apps are present`,
              },
        );
      } else
        res.checks.push({
          name: 'files',
          level: 'warn',
          detail: 'old format: the registry only; no env files and no encryption key',
        });
      res.durations.restoreMs = Date.now() - t;
    });
  } catch (e) {
    res.cancelled = a.cancelled;
    res.checks.push({
      name: a.cancelled ? 'cancelled' : 'drill',
      level: a.cancelled ? 'warn' : 'error',
      detail: a.cancelled ? 'the drill was cancelled' : (e as Error).message.slice(0, 400),
    });
  } finally {
    await fs.rm(work, { recursive: true, force: true });
    a.busy = false;
    a.touched = Date.now();
  }
  res.level = res.cancelled ? 'warn' : P.levelOf(res.checks);
  return { ...res, summary, files };
}
