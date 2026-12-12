// Point-in-time recovery (PITR) for a project's database.
//
// When switched on, Postgres archives every finished WAL segment (at least
// every 5 minutes) into $PGDATA/hangar_wal; the agent ships them to the
// bucket (gzip + age) and deletes them locally. Once a day the agent takes a
// base backup (pg_backup_start/stop + a tar of the data directory; the
// projects have no replication access). In the bucket:
//
//   <slug>/pitr/base/<YYYY-MM-DD>/<HHMMSS>Z/{base.tar.gz.age, label.age, manifest.json}
//   <slug>/pitr/wal/<segment>.gz.age
//
// Recovery never touches the live project: it makes a NEW project from the
// newest base backup before the chosen moment and replays WAL up to it. The
// copy keeps the source's keys (it is the same project, earlier); Storage
// files and Edge Functions come from the source as it is now.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { run, runOk, tail, withLock } from './exec.ts';
import { patchEnv, urlValues } from './project-env.ts';
import { AgentError, HANGAR_HOME, projectDir, status } from './projects.ts';
import {
  download,
  pipeTo,
  rcloneEnv,
  REMOTE,
  requireConfig,
  spawnLogged,
  spawnToFile,
  stamp,
  upload,
  uploadPlain,
  withIdentity,
  backupConfig,
} from './backup.ts';
import { inside, WAL_NAME_RE, walObjectName } from './safe-names.ts';
import { stampNewProject } from './upgrade.ts';

const TEMPLATES = process.env.HANGAR_TEMPLATES ?? path.resolve(import.meta.dirname, '../../../templates');
const ARCHIVE = 'hangar_wal';
const RESTORE_WAL = 'hangar_restore_wal';
const marker = (slug: string) => path.join(projectDir(slug), '.hangar', 'pitr.json');
const dataDir = (slug: string) => path.join(projectDir(slug), 'volumes', 'db', 'data');
const SEG_RE = WAL_NAME_RE;

type Marker = {
  enabledAt: string;
  lastBase?: string;
  lastShipped?: string;
  lastShippedAt?: string;
  lastError?: string;
};

async function readMarker(slug: string): Promise<Marker | null> {
  try {
    return JSON.parse(await fs.readFile(marker(slug), 'utf8')) as Marker;
  } catch {
    return null;
  }
}
async function writeMarker(slug: string, m: Marker) {
  await fs.mkdir(path.dirname(marker(slug)), { recursive: true });
  await fs.writeFile(marker(slug), JSON.stringify(m, null, 2));
}

const psql = (slug: string, sql: string, timeoutMs = 120_000) =>
  runOk(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'db',
      'psql',
      '-U',
      'supabase_admin',
      '-d',
      'postgres',
      '-v',
      'ON_ERROR_STOP=1',
      '-tAc',
      sql,
    ],
    { cwd: projectDir(slug), timeoutMs },
  );

async function restartDb(slug: string) {
  const dir = projectDir(slug);
  await runOk('docker', ['compose', 'restart', 'db'], { cwd: dir, timeoutMs: 300_000 });
  await runOk('docker', ['compose', 'up', '-d', '--wait', '--wait-timeout', '300'], { cwd: dir, timeoutMs: 600_000 });
}

export async function enablePitr(slug: string) {
  if (!existsSync(path.join(projectDir(slug), '.env'))) throw new AgentError(404, `project ${slug} not found`);
  requireConfig();
  return withLock(slug, async () => {
    const dst = `/var/lib/postgresql/data/${ARCHIVE}`;
    await psql(slug, `alter system set archive_mode = 'on'`);
    await psql(slug, `alter system set archive_command = 'mkdir -p ${dst} && test ! -f ${dst}/%f && cp %p ${dst}/%f'`);
    await psql(slug, `alter system set archive_timeout = '300'`);
    await restartDb(slug);
    const mode = (await psql(slug, 'show archive_mode')).trim();
    if (mode !== 'on') throw new AgentError(500, `archive_mode is ${mode}`);
    await writeMarker(slug, { enabledAt: new Date().toISOString() });
    // A base backup right away, so recovery works from now on.
    const base = await baseBackupLocked(slug);
    return { enabled: true, base };
  });
}

export async function disablePitr(slug: string) {
  return withLock(slug, async () => {
    for (const k of ['archive_mode', 'archive_command', 'archive_timeout']) await psql(slug, `alter system reset ${k}`);
    await restartDb(slug);
    await shipOne(slug).catch(() => {});
    await fs.rm(marker(slug), { force: true });
    await fs.rm(path.join(dataDir(slug), ARCHIVE), { recursive: true, force: true });
    return { enabled: false };
  });
}

// Upload and delete the archived WAL files of one project.
async function shipOne(slug: string) {
  const { s3, recipient } = requireConfig();
  const dir = path.join(dataDir(slug), ARCHIVE);
  const files = (await fs.readdir(dir).catch(() => [] as string[])).filter((f) => SEG_RE.test(f)).sort();
  let shipped = 0;
  for (const f of files) {
    const gz = spawnLogged('gzip', ['-c', path.join(dir, f)]);
    gz.child.stdin!.end();
    await upload(s3, recipient, `${slug}/pitr/wal/${f}.gz.age`, { stdout: gz.child.stdout!, done: gz.done });
    await fs.rm(path.join(dir, f), { force: true });
    shipped++;
    const m = (await readMarker(slug)) ?? { enabledAt: new Date().toISOString() };
    await writeMarker(slug, { ...m, lastShipped: f, lastShippedAt: new Date().toISOString(), lastError: undefined });
  }
  return shipped;
}

// Base backup without replication access: pg_backup_start in a psql
// session, tar of the data directory from the host, pg_backup_stop (waits
// until the WAL it needs is archived) gives the backup_label.
async function baseBackupLocked(slug: string) {
  const { s3, recipient } = requireConfig();
  const dir = projectDir(slug);
  const prefix = `${slug}/pitr/base/${stamp()}`;
  const started = new Date();
  const sess = spawn(
    'docker',
    ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-At', '-v', 'ON_ERROR_STOP=1'],
    { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let buf = '';
  let err = '';
  const waiters: ((l: string) => void)[] = [];
  sess.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      waiters.shift()?.(line);
    }
  });
  sess.stderr.on('data', (d) => (err += d));
  const ask = (sql: string, ms: number) =>
    new Promise<string>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`psql: no answer (${tail(err, 3)})`)), ms);
      waiters.push((l) => {
        clearTimeout(t);
        resolve(l);
      });
      sess.stdin.write(sql + '\n');
    });
  try {
    const startLsn = await ask(`select pg_backup_start('hangar-${slug}', true);`, 10 * 60_000);
    // tar | gzip, no shell. tar's exit code is ignored: files change while
    // Postgres runs (the WAL replay repairs that).
    const tar = spawnLogged('tar', [
      '-C',
      dataDir(slug),
      '--warning=no-file-changed',
      '--warning=no-file-removed',
      '--ignore-failed-read',
      '--exclude=./pg_wal/*',
      `--exclude=./${ARCHIVE}/*`,
      `--exclude=./${RESTORE_WAL}`,
      '--exclude=./postmaster.pid',
      '--exclude=./postmaster.opts',
      '--exclude=./pg_replslot/*',
      '--exclude=./pg_stat_tmp/*',
      '-cf',
      '-',
      '.',
    ]);
    tar.child.stdin!.end();
    const gz = spawnLogged('gzip', ['-c']);
    tar.child.stdout!.pipe(gz.child.stdin!);
    const bytes = await upload(s3, recipient, `${prefix}/base.tar.gz.age`, {
      stdout: gz.child.stdout!,
      done: Promise.all([tar.done.catch(() => {}), gz.done]).then(() => {}),
    });
    const label64 = await ask(
      `select translate(encode(convert_to(labelfile, 'UTF8'), 'base64'), E'\\n', '') from pg_backup_stop(true);`,
      60 * 60_000,
    );
    const label = Buffer.from(label64.trim(), 'base64').toString('utf8');
    if (!label.includes('START WAL LOCATION')) throw new Error(`no backup label: ${tail(err, 3)}`);
    const lab = spawnLogged('cat', []);
    lab.child.stdin!.end(label);
    await upload(s3, recipient, `${prefix}/label.age`, { stdout: lab.child.stdout!, done: lab.done });
    const startFile = /\(file ([0-9A-F]{24})\)/.exec(label)?.[1] ?? '';
    const manifest = {
      format: 1,
      slug,
      prefix,
      startedAt: started.toISOString(),
      finishedAt: new Date().toISOString(),
      startLsn,
      startFile,
      bytes,
    };
    await uploadPlain(s3, `${prefix}/manifest.json`, JSON.stringify(manifest, null, 2));
    const m = (await readMarker(slug)) ?? { enabledAt: started.toISOString() };
    await writeMarker(slug, { ...m, lastBase: started.toISOString() });
    return manifest;
  } finally {
    sess.stdin.end('\\q\n');
    sess.kill();
  }
}

export const pitrBaseBackup = (slug: string) => withLock(slug, () => baseBackupLocked(slug));

// Every minute: ship WAL; once a day: a new base backup.
let shipping = false;
export async function pitrTick() {
  if (shipping || !backupConfig().s3) return;
  shipping = true;
  try {
    for (const slug of await fs.readdir(path.join(HANGAR_HOME, 'projects')).catch(() => [] as string[])) {
      const m = await readMarker(slug);
      if (!m) continue;
      try {
        await shipOne(slug);
        if (!m.lastBase || Date.now() - new Date(m.lastBase).getTime() > 24 * 3600_000) await pitrBaseBackup(slug);
      } catch (e) {
        await writeMarker(slug, { ...((await readMarker(slug)) ?? m), lastError: (e as Error).message.slice(0, 300) });
      }
    }
  } finally {
    shipping = false;
  }
}

type Obj = { Path: string; Size: number; ModTime: string };
// `wal`: only objects named like a WAL file (walObjectName); anything else
// under wal/ is in `unexpected` (the bucket is not trusted, see safe-names.ts).
async function listPitr(
  slug: string,
): Promise<{ bases: { prefix: string; startedAt: string }[]; wal: (Obj & { name: string })[]; unexpected: string[] }> {
  const { s3 } = requireConfig();
  const r = await run('rclone', ['lsjson', '--recursive', '--files-only', `${REMOTE}:${s3.bucket}/${slug}/pitr`], {
    timeoutMs: 120_000,
    env: rcloneEnv(s3),
  });
  if (r.code !== 0) {
    if (/not found/i.test(r.stderr)) return { bases: [], wal: [], unexpected: [] };
    throw new AgentError(502, `listing failed: ${tail(r.stderr)}`);
  }
  const all = JSON.parse(r.stdout || '[]') as Obj[];
  const bases = new Map<string, { prefix: string; files: Set<string> }>();
  for (const o of all) {
    const m = /^base\/(\d{4}-\d{2}-\d{2})\/(\d{2})(\d{2})(\d{2})Z\/(.+)$/.exec(o.Path);
    if (!m) continue;
    const key = `${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`;
    const b = bases.get(key) ?? { prefix: `${slug}/pitr/base/${m[1]}/${m[2]}${m[3]}${m[4]}Z`, files: new Set() };
    b.files.add(m[5]);
    bases.set(key, b);
  }
  return {
    bases: [...bases.entries()]
      .filter(([, b]) => b.files.has('manifest.json') && b.files.has('label.age'))
      .map(([at, b]) => ({ prefix: b.prefix, startedAt: at }))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
    wal: all
      .filter((o) => o.Path.startsWith('wal/'))
      .flatMap((o) => {
        const name = walObjectName(o.Path);
        return name ? [{ ...o, name }] : [];
      })
      .sort((a, b) => a.Path.localeCompare(b.Path)),
    unexpected: all.filter((o) => o.Path.startsWith('wal/') && !walObjectName(o.Path)).map((o) => o.Path),
  };
}

export async function pitrStatus(slug: string) {
  const m = await readMarker(slug);
  const pending = (await fs.readdir(path.join(dataDir(slug), ARCHIVE)).catch(() => [] as string[])).filter((f) =>
    SEG_RE.test(f),
  ).length;
  let range: { from: string | null; to: string | null; bases: number } = { from: null, to: null, bases: 0 };
  if (m && backupConfig().s3) {
    const l = await listPitr(slug).catch(() => null);
    if (l) range = { from: l.bases[0]?.startedAt ?? null, to: l.wal.at(-1)?.ModTime ?? null, bases: l.bases.length };
  }
  return { enabled: !!m, ...(m ?? {}), pending, range };
}

// A new project <target> = <source> at <time>.
export async function pitrRestore(
  source: string,
  target: string,
  input: { time?: string; identity?: string; gwPort?: number; publicUrl?: string },
) {
  const { s3 } = requireConfig();
  const src = projectDir(source);
  const dst = projectDir(target);
  if (!existsSync(path.join(src, '.env'))) throw new AgentError(404, `project ${source} not found`);
  if (existsSync(dst)) throw new AgentError(409, `project ${target} already exists`);
  const when = new Date(input.time ?? '');
  if (Number.isNaN(when.getTime())) throw new AgentError(400, 'invalid time');
  if (!Number.isInteger(input.gwPort)) throw new AgentError(400, 'invalid port');
  if (!/^https?:\/\/[^\s/']+$/.test(input.publicUrl ?? '')) throw new AgentError(400, 'invalid public URL');
  const l = await listPitr(source);
  // Hangar only ever writes WAL names there: anything else means someone else wrote to the bucket.
  if (l.unexpected.length)
    throw new AgentError(
      400,
      `unexpected object in the WAL archive: ${JSON.stringify(l.unexpected[0].slice(0, 80))}; restore refused`,
    );
  const base = [...l.bases].reverse().find((b) => new Date(b.startedAt) <= when);
  if (!base)
    throw new AgentError(
      400,
      `no base backup before ${when.toISOString()} (earliest: ${l.bases[0]?.startedAt ?? 'none'})`,
    );
  const lastWal = l.wal.at(-1) ? new Date(l.wal.at(-1)!.ModTime) : null;
  let toEnd = !lastWal || when >= lastWal;

  return withLock(target, () =>
    withIdentity(input.identity ?? '', async (idFile) => {
      const report: string[] = [`base backup ${base.startedAt}`];
      try {
        await fs.mkdir(dst, { recursive: true, mode: 0o700 });
        await fs.cp(path.join(TEMPLATES, 'supabase/upstream'), dst, { recursive: true });
        await fs.rm(path.join(dst, 'volumes/functions/hello'), { recursive: true, force: true });
        await fs.copyFile(path.join(TEMPLATES, 'supabase/hangar.override.yml'), path.join(dst, 'hangar.override.yml'));
        await run('chmod', ['-R', 'a+rX', dst]);
        await fs.chmod(dst, 0o700);
        await fs.rm(path.join(dst, '.env.example'), { force: true });
        await stampNewProject(target);
        // Same keys as the source: the roles' passwords live in the database.
        const env = patchEnv(await fs.readFile(path.join(src, '.env'), 'utf8'), {
          ...urlValues(input.publicUrl!),
          API_GW_HTTP_PORT: String(input.gwPort),
          KONG_HTTP_PORT: String(input.gwPort),
          HANGAR_GW_PORT: String(input.gwPort),
          HANGAR_SLUG: target,
          COMPOSE_PROJECT_NAME: `hangar-${target}`,
          POOLER_TENANT_ID: target,
          STUDIO_DEFAULT_PROJECT: target,
        });
        await fs.writeFile(path.join(dst, '.env'), env, { mode: 0o600 });

        const data = dataDir(target);
        await fs.mkdir(data, { recursive: true });
        // gunzip | tar and cat > file, without a shell.
        await download(
          s3,
          idFile,
          `${base.prefix}/base.tar.gz.age`,
          pipeTo(spawnLogged('gunzip', ['-c']), spawnLogged('tar', ['-C', data, '-xf', '-'])),
        );
        await fs.rm(path.join(data, 'backup_label'), { force: true });
        await download(s3, idFile, `${base.prefix}/label.age`, spawnToFile('cat', [], path.join(data, 'backup_label')));
        const label = await fs.readFile(path.join(data, 'backup_label'), 'utf8');
        const startFile = /\(file ([0-9A-F]{24})\)/.exec(label)?.[1];
        if (!startFile) throw new Error('backup label has no start WAL file');
        const st = await fs.stat(path.join(data, 'PG_VERSION'));
        await fs.rm(path.join(data, ARCHIVE), { recursive: true, force: true });
        const walDir = path.join(data, RESTORE_WAL);
        // A fresh folder: never one (or a link) that came out of the base tarball.
        await fs.rm(walDir, { recursive: true, force: true });
        await fs.mkdir(walDir, { mode: 0o700 });
        // WAL from the base backup's start up to a little after the moment.
        const limit = when.getTime() + 15 * 60_000;
        let n = 0;
        for (const o of l.wal) {
          const name = o.name;
          if (!name.endsWith('.history') && name.slice(0, 24) < startFile) continue;
          if (!toEnd && new Date(o.ModTime).getTime() > limit && !name.endsWith('.history')) break;
          await download(
            s3,
            idFile,
            `${source}/pitr/wal/${name}.gz.age`,
            spawnToFile('gunzip', ['-c'], inside(walDir, name)),
          );
          n++;
        }
        report.push(`${n} WAL file(s)`);
        const conf = [
          '',
          `restore_command = 'cp /var/lib/postgresql/data/${RESTORE_WAL}/%f %p'`,
          // Postgres wants "2026-12-09 10:39:27+00" here (not the ISO "T…Z" form).
          ...(toEnd
            ? []
            : [
                `recovery_target_time = '${when
                  .toISOString()
                  .replace('T', ' ')
                  .replace(/\.\d+Z$/, '+00')}'`,
              ]),
          `recovery_target_action = 'promote'`,
          `archive_mode = 'off'`,
          '',
        ].join('\n');
        await fs.appendFile(path.join(data, 'postgresql.auto.conf'), conf);
        await fs.writeFile(path.join(data, 'recovery.signal'), '');
        await run('chown', ['-R', `${st.uid}:${st.gid}`, data]);

        await runOk('docker', ['compose', 'up', '-d', 'db'], { cwd: dst, timeoutMs: 300_000 });
        let done = false;
        for (let i = 0; i < 720 && !done; i++) {
          await new Promise((r) => setTimeout(r, 5000));
          const q = await run(
            'docker',
            [
              'compose',
              'exec',
              '-T',
              'db',
              'psql',
              '-U',
              'supabase_admin',
              '-d',
              'postgres',
              '-tAc',
              'select pg_is_in_recovery()',
            ],
            { cwd: dst, timeoutMs: 30_000 },
          );
          if (q.code === 0 && q.stdout.trim() === 'f') done = true;
          const s = (await status(target)).services.find((x) => x.service === 'db');
          if (s && s.state !== 'running' && i > 6) {
            const logs = await run('docker', ['compose', 'logs', '--tail', '30', 'db'], {
              cwd: dst,
              timeoutMs: 30_000,
            });
            const text = logs.stdout + logs.stderr;
            // Nothing was committed between the last archived change and the
            // chosen moment (or it was not archived yet): the newest archived
            // state is the closest there is. Recover to the end instead.
            if (!toEnd && /recovery ended before configured recovery target was reached/.test(text)) {
              await runOk('docker', ['compose', 'stop', 'db'], { cwd: dst, timeoutMs: 120_000 });
              const auto = path.join(data, 'postgresql.auto.conf');
              await fs.writeFile(
                auto,
                (await fs.readFile(auto, 'utf8'))
                  .split('\n')
                  .filter((l) => !l.startsWith('recovery_target_time'))
                  .join('\n'),
              );
              await runOk('docker', ['compose', 'up', '-d', 'db'], { cwd: dst, timeoutMs: 300_000 });
              toEnd = true;
              report.push(`no archived change after ${when.toISOString()}; using the newest archived state`);
              i = 0;
              continue;
            }
            throw new Error(`recovery failed: ${tail(text, 8)}`);
          }
        }
        if (!done) throw new Error('recovery did not finish in an hour');
        const at = (await psql(target, `select coalesce(pg_last_xact_replay_timestamp()::text, now()::text)`)).trim();
        report.push(toEnd ? `recovered to the last archived moment (${at})` : `recovered to ${when.toISOString()}`);
        for (const k of [
          'restore_command',
          'recovery_target_time',
          'recovery_target_action',
          'archive_mode',
          'archive_command',
          'archive_timeout',
        ])
          await psql(target, `alter system reset ${k}`);
        await fs.rm(walDir, { recursive: true, force: true });

        // Files and functions as they are now in the source.
        await fs.rm(path.join(dst, 'volumes/storage'), { recursive: true, force: true });
        await runOk('cp', ['-a', path.join(src, 'volumes/storage'), path.join(dst, 'volumes/storage')], {
          timeoutMs: 3600_000,
        });
        for (const e of (
          await fs.readdir(path.join(src, 'volumes/functions'), { withFileTypes: true }).catch(() => [])
        ).filter((e) => e.isDirectory() && e.name !== 'main'))
          await runOk('cp', [
            '-a',
            path.join(src, 'volumes/functions', e.name),
            path.join(dst, 'volumes/functions', e.name),
          ]);
        if (existsSync(path.join(src, 'functions.env')))
          await runOk('cp', ['-a', path.join(src, 'functions.env'), path.join(dst, 'functions.env')]);
        report.push('Storage files and Edge Functions copied from the source as they are now');

        await runOk('docker', ['compose', 'restart', 'db'], { cwd: dst, timeoutMs: 300_000 });
        await runOk('docker', ['compose', 'up', '-d', '--wait', '--wait-timeout', '300'], {
          cwd: dst,
          timeoutMs: 600_000,
        });
        return { slug: target, report, recoveredTo: toEnd ? at : when.toISOString() };
      } catch (e) {
        await run('docker', ['compose', '--profile', '*', 'down', '-v', '--remove-orphans'], {
          cwd: dst,
          timeoutMs: 300_000,
        });
        await fs.rm(dst, { recursive: true, force: true });
        throw e instanceof AgentError ? e : new AgentError(500, (e as Error).message);
      }
    }),
  );
}
