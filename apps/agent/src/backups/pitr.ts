// Point-in-time recovery (PITR) for a project's database.
//
// When switched on, Postgres archives every finished WAL segment (at least
// every 5 minutes) into $PGDATA/hangar_wal; the agent ships them to the
// bucket (gzip + age) and deletes them locally. Once a day the agent takes a
// base backup (pg_backup_start/stop + a tar of the data directory; the
// projects have no replication access). In the bucket, one folder per
// archive generation (see pitr-plan.ts: a new one each time PITR is switched
// on, named after the database's system identifier):
//
//   <slug>/pitr/<generation>/base/<YYYY-MM-DD>/<HHMMSS>Z/{base.tar.gz.age, label.age, vault-key.age, manifest.json}
//   <slug>/pitr/<generation>/wal/<segment>.gz.age
//
// A base is published (its manifest written) only after the WAL it needs is
// in the bucket. Recovery never touches the live project: it makes a NEW
// project from the newest base backup before the chosen moment and replays
// that generation's WAL up to it; a moment the archive cannot reach is
// refused (the newest archived state is a separate, explicit choice). The
// copy keeps the source's keys (it is the same project, earlier), Vault's
// root key included: it is not in the data directory (vault-key.ts), so a
// base carries it as vault-key.age. Storage files and Edge Functions come
// from the source as it is now.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { runOk, withLock } from '../lib/exec.ts';
import { AgentError, HANGAR_HOME, projectDir } from '../supabase/projects.ts';
import { requireConfig, backupConfig } from './backup.ts';
import { GENERATION_RE } from '../lib/safe-names.ts';
import { newGeneration } from './pitr-plan.ts';
import { log } from '../lib/log.ts';
import { isProjectCopy } from '../failover/local.ts';
import {
  readMarker,
  msgOf,
  psql,
  ARCHIVE_COMMAND,
  dbIdentity,
  type Marker,
  writeMarker,
  patchMarker,
  marker,
  archiveDir,
  upgradeArchiveCommand,
  olderThan,
  DAY,
} from './pitr/common.ts';
import { shipOne, pendingWal, shipAside } from './pitr/wal.ts';
import { baseBackupLocked } from './pitr/base.ts';
export { ARCHIVE_COMMAND } from './pitr/common.ts';
export { shipAside } from './pitr/wal.ts';
export { pitrBaseBackup } from './pitr/base.ts';
export { type PitrIssue, pitrStatus } from './pitr/status.ts';
export { recoveryTargetTime, pitrRestore } from './pitr/restore.ts';

async function restartDb(slug: string) {
  const dir = projectDir(slug);
  await runOk('docker', ['compose', 'restart', 'db'], { cwd: dir, timeoutMs: 300_000 });
  await runOk('docker', ['compose', 'up', '-d', '--wait', '--wait-timeout', '300'], { cwd: dir, timeoutMs: 600_000 });
}

export async function enablePitr(slug: string) {
  if (!existsSync(path.join(projectDir(slug), '.env'))) throw new AgentError(404, `project ${slug} not found`);
  requireConfig();
  return withLock(slug, async () => {
    const prev = await readMarker(slug);
    // Switched off but not all uploaded yet: that WAL belongs to the old
    // generation, so it goes there before a new one starts.
    if (prev?.disabling) {
      try {
        await shipOne(slug, true);
        await finishDisable(slug);
      } catch (e) {
        throw new AgentError(
          409,
          `the previous point-in-time archive still has WAL to upload (${msgOf(e)}); try again when the backup storage is reachable`,
        );
      }
    }
    await psql(slug, `alter system set archive_mode = 'on'`);
    await psql(slug, `alter system set archive_command = '${ARCHIVE_COMMAND}'`);
    await psql(slug, `alter system set archive_timeout = '300'`);
    await restartDb(slug);
    const mode = (await psql(slug, 'show archive_mode')).trim();
    if (mode !== 'on') throw new AgentError(500, `archive_mode is ${mode}`);
    const id = await dbIdentity(slug);
    // Already on for this database: same generation. Otherwise a new one.
    const keep = prev && !prev.disabling && prev.generation && prev.systemId === id.systemId;
    const m: Marker = keep
      ? prev
      : {
          enabledAt: new Date().toISOString(),
          generation: newGeneration(id.systemId),
          systemId: id.systemId,
          timeline: id.timeline,
          walSegSize: id.segSize,
        };
    await writeMarker(slug, m);
    // A base backup right away, so recovery works from now on.
    try {
      const base = await baseBackupLocked(slug);
      return { enabled: true, generation: m.generation, base };
    } catch (e) {
      await patchMarker(slug, { lastError: msgOf(e) });
      throw e;
    }
  });
}

// Archiving stops at once; WAL already archived is uploaded before the
// local copy goes. If that upload fails (storage down), the files are kept
// and the marker says "disabling": pitrTick uploads them and finishes.
export async function disablePitr(slug: string) {
  return withLock(slug, async () => {
    // A damaged marker refuses before anything changes (readMarker).
    const m = await readMarker(slug);
    for (const k of ['archive_mode', 'archive_command', 'archive_timeout']) await psql(slug, `alter system reset ${k}`);
    await restartDb(slug);
    // No marker: nothing says which archive WAL left on the server belongs
    // to, so none is uploaded (or removed).
    if (!m) return { enabled: false };
    await writeMarker(slug, { ...m, disabling: true });
    try {
      await shipOne(slug, true);
      await finishDisable(slug);
    } catch (e) {
      const left = await pendingWal(slug).then(
        (l) => String(l.length),
        () => 'some',
      );
      await patchMarker(slug, { disabling: true, lastError: msgOf(e) });
      throw new AgentError(
        502,
        `archiving is off, but ${left} archived WAL file(s) could not be uploaded yet (${msgOf(e).slice(0, 200)}); they are kept and uploaded within minutes, then point-in-time recovery is off`,
      );
    }
    return { enabled: false };
  });
}

// The local archive goes only when it is readable and empty: a listing or a
// file that cannot be read is an error, never "nothing left".
async function finishDisable(slug: string) {
  const left = await pendingWal(slug);
  if (left.length) throw new Error(`${left.length} archived WAL file(s) are not uploaded yet`);
  await fs.rm(marker(slug), { force: true });
  await fs.rm(archiveDir(slug), { recursive: true, force: true });
}

// ---------------- with failover ----------------
// Both servers write to one archive, one after the other: a copy is the same
// database (same system identifier), and each takeover starts a timeline.
// Within a timeline the moments are recoverable from its first base backup
// on, so the server that took over takes one right away (pitrTick).

export type Archive = { enabledAt: string; generation: string; systemId: string; walSegSize?: number };

/** The archive a protected project writes to; null: point-in-time recovery is off. */
export async function archiveOf(slug: string): Promise<Archive | null> {
  const m = await readMarker(slug);
  if (!m || m.disabling) return null;
  if (!m.generation || !m.systemId)
    throw new AgentError(409, 'its archive is being converted; try again in a few minutes', 'FAILOVER_PITR_BUSY');
  return { enabledAt: m.enabledAt, generation: m.generation, systemId: m.systemId, walSegSize: m.walSegSize };
}

/** On the copy: where its WAL goes once it takes over. */
export async function joinArchive(slug: string, a: Archive | null) {
  const cur = await readMarker(slug).catch(() => null);
  if (!a) return fs.rm(marker(slug), { force: true });
  if (
    !GENERATION_RE.test(String(a.generation)) ||
    !/^[0-9]{1,20}$/.test(String(a.systemId)) ||
    !Number.isFinite(Date.parse(a.enabledAt)) ||
    (a.walSegSize !== undefined && !Number.isInteger(a.walSegSize))
  )
    throw new AgentError(400, 'invalid archive');
  if (cur?.generation === a.generation) return;
  const { enabledAt, generation, systemId, walSegSize } = a;
  await writeMarker(slug, { enabledAt, generation, systemId, walSegSize });
}

// Before a project's files are deleted (or a move removes the old copy),
// the WAL still waiting locally goes to the bucket: the archive keeps its
// tail. If that fails the project is not deleted, unless `discard`. The
// marker is checked whether or not storage is set up: a damaged one refuses
// (readMarker), and PITR on without (complete) storage settings refuses too,
// since the waiting WAL could go nowhere; only `discard` gives it up.
export async function pitrBeforeDelete(slug: string, discard = false) {
  if (discard) return;
  await withLock(slug, async () => {
    if (!(await readMarker(slug))) return;
    if (!backupConfig().s3) {
      const left = await pendingWal(slug).then(
        (l) => String(l.length),
        () => 'an unknown number of',
      );
      throw new AgentError(
        409,
        `point-in-time recovery is on for this project, but the backup storage is not set up (or its settings are incomplete), so its ${left} waiting WAL file(s) cannot be uploaded; the project was not deleted. Set the backup storage up again first (deleting a project without a last backup gives that WAL up)`,
      );
    }
    try {
      await shipOne(slug, true);
    } catch (e) {
      const left = await pendingWal(slug).then(
        (l) => String(l.length),
        () => 'some',
      );
      throw new AgentError(
        502,
        `${left} archived WAL file(s) of point-in-time recovery could not be uploaded (${msgOf(e).slice(0, 200)}); the project was not deleted. Try again when the backup storage is reachable`,
      );
    }
  });
}

// It went on from a copy: what it archives now does not continue the last base.
async function tookOverSince(slug: string, timeline?: number) {
  if (!timeline) return false;
  const now = await dbIdentity(slug).catch(() => null);
  return !!now && now.timeline > timeline;
}

// Every minute: ship WAL; once a day: a new base backup (after a failed one,
// the next try is 30 minutes later, or at once after a takeover). Under the project's lock, so a disable
// (or a restore of it) never runs alongside.
let shipping = false;

export async function pitrTick() {
  if (shipping || !backupConfig().s3) return;
  shipping = true;
  try {
    for (const slug of await fs.readdir(path.join(HANGAR_HOME, 'projects')).catch(() => [] as string[])) {
      try {
        await withLock(slug, () => shipAside(slug));
        if (isProjectCopy(slug)) continue; // the other server archives
        // Cheap check outside the lock; a damaged marker is an error (logged,
        // and shown by the status), never "PITR is off".
        if (!(await readMarker(slug))) continue;
        await withLock(slug, async () => {
          let cur = await readMarker(slug);
          if (!cur) return;
          if (cur.disabling) {
            await shipOne(slug, true);
            await finishDisable(slug);
            return;
          }
          // Switched on before generations: what is waiting goes to the old
          // layout, then a generation starts with a new base backup.
          if (!cur.generation) {
            await shipOne(slug);
            const id = await dbIdentity(slug);
            cur = {
              ...((await readMarker(slug)) ?? cur),
              generation: newGeneration(id.systemId),
              systemId: id.systemId,
              timeline: id.timeline,
              walSegSize: id.segSize,
              lastBase: undefined,
              lastBaseAttempt: undefined,
            };
            await writeMarker(slug, cur);
          }
          await upgradeArchiveCommand(slug).catch(() => {});
          await shipOne(slug);
          const failed = !cur.lastBase || cur.lastBase < (cur.lastBaseAttempt ?? '');
          // One that a switch or a crash cut off says nothing about this server now.
          if (
            failed &&
            !olderThan(cur.lastBaseAttempt, 30 * 60_000) &&
            !(await tookOverSince(slug, cur.attemptTimeline))
          )
            return;
          if (olderThan(cur.lastBase, DAY) || (await tookOverSince(slug, cur.timeline))) await baseBackupLocked(slug);
        });
      } catch (e) {
        await patchMarker(slug, { lastError: msgOf(e) }).catch(() => log.error('pitr', `${slug}: ${msgOf(e)}`));
      }
    }
  } finally {
    shipping = false;
  }
}
