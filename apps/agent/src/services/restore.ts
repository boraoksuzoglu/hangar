// Restoring a service: tried on a copy first, and rolled back when it fails.

import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createGunzip } from 'node:zlib';
import { run, runOk, tail, withLock } from '../lib/exec.ts';
import { AgentError } from '../supabase/projects.ts';
import {
  REMOTE,
  feed,
  rcloneEnv,
  requireConfig,
  spawnLogged,
  stageObject,
  withIdentity,
  withStaging,
} from '../backups/backup.ts';
import {
  notProtected,
  readEnv,
  readManifest,
  serviceDir,
  composeOk,
  serviceStatus,
  fill,
  volumeName,
  HELPER_IMAGE,
  redisAofOn,
  serviceVolumes,
} from './common.ts';
import { type Step } from './templates.ts';

// An empty database first (with its collation): tables made after the backup
// do not stay behind. A binary value is twice as long in the dump: the packet
// limit is raised to its maximum while it loads.
export const MARIADB_RESTORE = `set -eo pipefail
export MYSQL_PWD="$MARIADB_ROOT_PASSWORD"
q() { mariadb --user=root -N -e "$1"; }
packet=$(q "SELECT @@GLOBAL.max_allowed_packet")
collation=$(q "SELECT default_collation_name FROM information_schema.schemata WHERE schema_name = '$MARIADB_DATABASE'")
q "SET GLOBAL max_allowed_packet = 1073741824; DROP DATABASE IF EXISTS \\\`$MARIADB_DATABASE\\\`; CREATE DATABASE \\\`$MARIADB_DATABASE\\\` \${collation:+COLLATE $collation}"
gunzip | mariadb --user=root --max-allowed-packet=1G "$MARIADB_DATABASE"
q "SET GLOBAL max_allowed_packet = $packet"`;

// Replace this service's data with a backup (of this or another service
// made from the same template). The live data is only touched once every
// object of the backup is downloaded, decrypted and checked, and a copy of
// the service's volumes is taken first: if anything fails after that, the
// copy is put back. The copy is removed once the service runs again on the
// restored data, or once it was put back. A copy that could not be put back
// (or one left by an agent that stopped half-way) is never removed by a
// later restore: each restore makes its own (restoreCopies), and only
// deleting the service removes them.
export async function restoreService(slug: string, input: { source: string; identity: string }) {
  notProtected(slug);
  const { s3 } = requireConfig();
  if (!/^_services\/[a-z][a-z0-9-]{1,30}[a-z0-9]\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/.test(input.source))
    throw new AgentError(400, 'invalid backup source');
  const [env, m] = await Promise.all([readEnv(slug), readManifest(slug)]);
  const man = await run('rclone', ['cat', `${REMOTE}:${s3.bucket}/${input.source}/manifest.json`], {
    timeoutMs: 60_000,
    env: rcloneEnv(s3),
  });
  if (man.code !== 0) throw new AgentError(404, 'backup not found');
  const backup = JSON.parse(man.stdout) as { template: string; objects: Record<string, number> };
  if (backup.template !== m.id)
    throw new AgentError(400, `this backup is of a ${backup.template} service, not ${m.id}`);
  for (const step of m.backup)
    if (!(`${step.file}.age` in (backup.objects ?? {}))) throw new AgentError(400, `backup has no ${step.file}`);
  const dir = serviceDir(slug);
  return withLock(`svc:${slug}`, () =>
    withIdentity(input.identity, (idFile) =>
      withStaging(async (stage) => {
        const report: string[] = [];
        // 1. Everything downloaded and checked; nothing live is touched yet.
        const files = new Map<Step, string>();
        for (const step of m.backup) {
          const file = path.join(stage, `${step.file}`);
          await stageObject(s3, idFile, `${input.source}/${step.file}.age`, file);
          await checkStaged(step, file);
          files.set(step, file);
        }
        // Copies an earlier restore left behind: kept, and said so.
        const earlier = await restoreCopies(slug);
        if (earlier.length)
          report.push(
            `copies of the data from an earlier restore that did not finish are kept: ${earlier.join(', ')} (remove them once checked: docker volume rm)`,
          );
        // 2. A copy of the live volumes, taken with the service stopped.
        await composeOk(slug, ['stop'], 300_000);
        let snaps: Snapshot[];
        try {
          snaps = await snapshotVolumes(slug);
        } catch (e) {
          await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600'], 15 * 60_000).catch(() => {});
          throw new AgentError(
            500,
            `could not copy the current data before the restore; nothing was changed: ${(e as Error).message}`,
          );
        }
        // 3. The restore; on any failure the copy goes back. Only the databases
        // the steps load into start first: the app may be broken (why someone
        // restores), and must not see half of its data. Not Redis: its step
        // replaces the files while it is stopped, and a damaged append-only
        // file would keep it from starting.
        const load = [
          ...new Set(m.backup.flatMap((st) => ('service' in st && st.type !== 'redis' ? [st.service] : []))),
        ];
        try {
          if (load.length) await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600', ...load], 15 * 60_000);
          for (const step of m.backup) await restoreStep(slug, dir, env, step, files.get(step)!, report);
          await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600'], 15 * 60_000);
        } catch (e) {
          const msg = (e as Error).message;
          try {
            await composeOk(slug, ['stop'], 300_000);
            await rollbackVolumes(snaps);
            await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600'], 15 * 60_000);
          } catch (e2) {
            throw new AgentError(
              500,
              `restore failed (${msg}) and putting the previous data back failed too (${(e2 as Error).message}); the previous data is kept in the Docker volume(s) ${snaps.map((x) => x.copy).join(', ')}`,
            );
          }
          await dropSnapshots(snaps);
          throw new AgentError(500, `restore failed; the previous data was put back: ${msg}`);
        }
        await dropSnapshots(snaps);
        return { ...(await serviceStatus(slug)), report };
      }),
    ),
  );
}

// A staged object that cannot be what its step needs is refused before the
// live data is touched (pg_dump archives are checked by pg_restore --list,
// which needs the running service: restoreStep).
async function checkStaged(step: Step, file: string) {
  if (step.type === 'volume') {
    const r = await run('tar', ['-tf', file], { timeoutMs: 3600_000 });
    if (r.code !== 0) throw new AgentError(400, `${step.file}: the archive is damaged: ${tail(r.stderr, 2)}`);
  } else if (step.type === 'mariadb_dump') {
    if (!(await completeSqlDump(file))) throw new AgentError(400, `${step.file}: not a complete mariadb-dump file`);
  } else if (step.type === 'redis') {
    const fh = await fs.open(file, 'r');
    try {
      const head = Buffer.alloc(5);
      await fh.read(head, 0, 5, 0);
      if (head.toString('latin1') !== 'REDIS') throw new AgentError(400, `${step.file}: not a Redis snapshot`);
    } finally {
      await fh.close();
    }
  }
}

/** A gzipped mariadb-dump that ran to its end (its last line says so). */
export async function completeSqlDump(file: string): Promise<boolean> {
  let end = '';
  try {
    for await (const c of createReadStream(file).pipe(createGunzip())) end = (end + (c as Buffer)).slice(-200);
  } catch {
    return false;
  }
  return SQL_DUMP_END.test(end);
}

export const SQL_DUMP_END = /^-- Dump completed/m;

// Deadlines of a service restore's steps: reading a dump's table of
// contents, and loading the data (the core waits 6 hours for the whole
// restore). A step past its deadline is stopped and is an error: the copy
// taken before goes back.
const CHECK_TIMEOUT_MS = 30 * 60_000;

const RESTORE_TIMEOUT_MS = 5 * 3600_000;

async function restoreStep(
  slug: string,
  dir: string,
  env: Map<string, string>,
  step: Step,
  file: string,
  report: string[],
) {
  if (step.type === 'pg_dump') {
    const exec = ['compose', 'exec', '-T', step.service, 'pg_restore'];
    // Only the table of contents is read; its listing is dropped.
    await feed(file, spawnLogged('docker', [...exec, '--list'], { cwd: dir }), {
      timeoutMs: CHECK_TIMEOUT_MS,
      partialInput: true,
    }).catch((e) => {
      throw new Error(`${step.file}: not a readable pg_dump archive: ${(e as Error).message}`);
    });
    // One transaction: any error rolls the whole restore back (the old data
    // stays as it was), instead of a half-restored database.
    await feed(
      file,
      spawnLogged(
        'docker',
        [
          ...exec,
          '-U',
          fill(step.user, env),
          '-d',
          fill(step.db, env),
          '--clean',
          '--if-exists',
          '--no-owner',
          '--single-transaction',
          '--exit-on-error',
        ],
        { cwd: dir },
      ),
      { timeoutMs: RESTORE_TIMEOUT_MS },
    ).catch((e) => {
      // One transaction locks every table it replaces: a database with many
      // thousands of them can exceed the lock table. Nothing was changed.
      const msg = (e as Error).message;
      if (/max_locks_per_transaction|out of shared memory/i.test(msg))
        throw new Error(
          `${step.file}: the database has more tables, indexes and sequences than one transaction can lock (PostgreSQL's max_locks_per_transaction); nothing was changed. Raise max_locks_per_transaction for this service and restore again: ${msg}`,
        );
      throw e;
    });
    report.push(`${step.file}: restored`);
  } else if (step.type === 'mongodump') {
    await feed(
      file,
      spawnLogged(
        'docker',
        [
          'compose',
          'exec',
          '-T',
          step.service,
          'mongorestore',
          '--quiet',
          '--username',
          fill(step.user, env),
          '--password',
          fill(step.password, env),
          '--authenticationDatabase',
          'admin',
          '--archive',
          '--gzip',
          '--drop',
        ],
        { cwd: dir },
      ),
      { timeoutMs: RESTORE_TIMEOUT_MS },
    );
    report.push(`${step.file}: restored`);
  } else if (step.type === 'mariadb_dump') {
    // Not one transaction (MySQL has none for tables): the copy of the volumes goes back if this fails.
    await feed(
      file,
      spawnLogged('docker', ['compose', 'exec', '-T', step.service, 'bash', '-c', MARIADB_RESTORE], { cwd: dir }),
      { timeoutMs: RESTORE_TIMEOUT_MS },
    );
    report.push(`${step.file}: restored`);
  } else if (step.type === 'redis') {
    await composeOk(slug, ['stop', step.service]);
    await feed(
      file,
      spawnLogged('docker', [
        'run',
        '--rm',
        '-i',
        '-v',
        `${volumeName(slug, 'data')}:/hangar-data`,
        HELPER_IMAGE,
        'sh',
        '-c',
        'rm -rf /hangar-data/appendonlydir /hangar-data/*.aof && cat > /hangar-data/dump.rdb',
      ]),
      { timeoutMs: RESTORE_TIMEOUT_MS },
    );
    // With AOF on, Redis would start empty and ignore the RDB: load it
    // with AOF off, then turn AOF on (Redis writes it from memory).
    const noAof = { ...process.env, HANGAR_REDIS_AOF: 'no' };
    await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '300', step.service], 600_000, noAof);
    // Cache mode runs without AOF: the RDB is all it needs.
    if (env.get('HANGAR_REDIS_AOF') !== 'no') await redisAofOn(slug, step.service);
    await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '300', step.service], 600_000);
    report.push(`${step.file}: restored`);
  } else if (step.type === 'volume') {
    await composeOk(slug, ['stop', ...(step.stop ?? [])], 300_000);
    await feed(
      file,
      spawnLogged('docker', [
        'run',
        '--rm',
        '-i',
        '-v',
        `${volumeName(slug, step.volume)}:/hangar-to`,
        HELPER_IMAGE,
        'sh',
        '-c',
        'find /hangar-to -mindepth 1 -delete && tar -C /hangar-to -xf -',
      ]),
      { timeoutMs: RESTORE_TIMEOUT_MS },
    );
    report.push(`${step.file}: restored`);
  }
}

// ---- copies of the live volumes, for putting them back after a failed restore ----

type Snapshot = { volume: string; copy: string };

const snapshotLabel = (slug: string) => `hangar.prerestore=${slug}`;

export const VOLUME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/;

export async function volumesLabelled(label: string): Promise<string[]> {
  const r = await run('docker', ['volume', 'ls', '-q', '--filter', `label=${label}`], { timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(`docker volume ls: ${tail(r.stderr, 2)}`);
  return r.stdout
    .split('\n')
    .map((v) => v.trim())
    .filter((v) => VOLUME_RE.test(v))
    .sort();
}

/** Pre-restore copies of a service's volumes that are still there (a restore that did not finish). */
export const restoreCopies = (slug: string) => volumesLabelled(snapshotLabel(slug));

/** Every service's leftover pre-restore copies (logged when the agent starts). */
export async function leftoverRestoreCopies(): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const v of await volumesLabelled('hangar.prerestore')) {
    const r = await run('docker', ['volume', 'inspect', '--format', '{{index .Labels "hangar.prerestore"}}', v], {
      timeoutMs: 60_000,
    });
    const slug = r.stdout.trim() || '?';
    (out[slug] ??= []).push(v);
  }
  return out;
}

// A name of its own for each restore's copy: a copy an earlier restore left
// (the last good data, if putting it back failed) is never replaced. Copies
// are told apart from live volumes by their label (hangar.prerestore), never
// by their name: a service may be called "prerestore-cache".
export const snapshotName = (volume: string, d = new Date()) =>
  `${volume}_prerestore_${d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.(\d+)Z$/, '$1Z')}`;

// The copy is checked as well as made: same number of files and folders on
// both sides (the service is stopped, nothing changes them meanwhile).
const COPY_CHECK =
  "a=$(cd /hangar-from && find . | wc -l | tr -d ' ') && b=$(cd /hangar-to && find . | wc -l | tr -d ' ') && " +
  '{ [ "$a" -eq "$b" ] || { echo "the copy is incomplete: $a entries in the source, $b in the copy" >&2; exit 1; }; }';

export async function copyVolume(from: string, to: string, wipe: boolean) {
  await runOk(
    'docker',
    [
      'run',
      '--rm',
      '-v',
      `${from}:/hangar-from:ro`,
      '-v',
      `${to}:/hangar-to`,
      HELPER_IMAGE,
      'sh',
      '-c',
      `${wipe ? 'find /hangar-to -mindepth 1 -delete && ' : ''}cp -a /hangar-from/. /hangar-to/ && ${COPY_CHECK}`,
    ],
    { timeoutMs: 6 * 3600_000 },
  );
}

async function snapshotVolumes(slug: string): Promise<Snapshot[]> {
  const out: Snapshot[] = [];
  try {
    const at = new Date();
    for (const volume of await serviceVolumes(slug)) {
      const copy = snapshotName(volume, at);
      // `docker volume create` of an existing name succeeds and keeps its
      // contents: never reuse one.
      const there = await run('docker', ['volume', 'inspect', copy], { timeoutMs: 60_000 });
      if (there.code === 0) throw new Error(`a volume named ${copy} already exists`);
      await runOk('docker', ['volume', 'create', '--label', snapshotLabel(slug), copy], { timeoutMs: 60_000 });
      out.push({ volume, copy });
      // Ours (labelled for this service) before anything goes into it: a
      // name Docker would create on the fly in `docker run -v` is not.
      const label = await run(
        'docker',
        ['volume', 'inspect', '--format', '{{index .Labels "hangar.prerestore"}}', copy],
        {
          timeoutMs: 60_000,
        },
      );
      if (label.code !== 0 || label.stdout.trim() !== slug) throw new Error(`the copy ${copy} could not be created`);
      await copyVolume(volume, copy, false);
    }
    return out;
  } catch (e) {
    await dropSnapshots(out);
    throw e;
  }
}

async function rollbackVolumes(snaps: Snapshot[]) {
  if (!snaps.length) throw new Error('there is no copy to put back');
  for (const s of snaps) await copyVolume(s.copy, s.volume, true);
}

async function dropSnapshots(snaps: Snapshot[]) {
  for (const s of snaps) await run('docker', ['volume', 'rm', '-f', s.copy], { timeoutMs: 120_000 });
}
