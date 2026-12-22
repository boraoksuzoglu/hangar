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

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, runOk, tail, withLock } from './exec.ts';
import { COMPOSE_FILES, parseEnv, patchEnv, urlValues } from './project-env.ts';
import { AgentError, HANGAR_HOME, projectDir, status } from './projects.ts';
import {
  download,
  listObjects,
  rcloneEnv,
  REMOTE,
  pipeTo,
  declaredVaultKey,
  requireConfig,
  spawnLogged,
  link,
  spawnToFile,
  stamp,
  upload,
  uploadPlain,
  withIdentity,
  backupConfig,
  type S3,
} from './backup.ts';
import { GENERATION_RE, inside, WAL_NAME_RE, walObjectName } from './safe-names.ts';
import {
  DEFAULT_SEG_SIZE,
  chooseGenerations,
  LEGACY,
  newGeneration,
  parsePitrListing,
  pickBase,
  planWal,
  walHeader,
  walRange,
  windowOf,
  type Generation,
} from './pitr-plan.ts';
import { stampNewProject } from './upgrade.ts';
import { agentConfig } from './config.ts';
import { copyMailTemplates } from './mail-templates.ts';
import { log } from './log.ts';
import { isProjectCopy } from './failover-local.ts';
import { DROP_ROLE, HBA, withoutFailover } from './failover-pg.ts';
import { dropAside, walAside } from './failover-wal.ts';
import { copyStorageFiles } from './storage-bucket.ts';
import { ON_DISK, restoreFileTypes } from './storage-files.ts';
import { VAULT_KEY_OBJECT, captureVaultKey, readVaultKey, vaultUnreadable, writeVaultKey } from './vault-key.ts';

const TEMPLATES = agentConfig().templates;
const ARCHIVE = 'hangar_wal';
const RESTORE_WAL = 'hangar_restore_wal';
const marker = (slug: string) => path.join(projectDir(slug), '.hangar', 'pitr.json');
const dataDir = (slug: string) => path.join(projectDir(slug), 'volumes', 'db', 'data');
const archiveDir = (slug: string) => path.join(dataDir(slug), ARCHIVE);
const SEG_RE = WAL_NAME_RE;

type Marker = {
  enabledAt: string;
  // The archive generation WAL and bases go to, and the database it belongs
  // to. A marker from before generations has none: it ships to the old
  // layout until pitrTick starts a generation for it.
  generation?: string;
  systemId?: string;
  timeline?: number;
  walSegSize?: number;
  // Switched off, but archived WAL was not uploaded yet: it is kept and
  // shipped by pitrTick, which removes the marker once nothing is left.
  disabling?: boolean;
  lastBase?: string;
  lastBaseAttempt?: string;
  lastShipped?: string;
  lastShippedAt?: string;
  lastError?: string;
};

type Manifest = {
  format: number;
  slug?: string;
  prefix?: string;
  generation?: string;
  systemId?: string;
  timeline?: number;
  walSegSize?: number;
  // A fingerprint of the project's JWT secret: a later project with the same
  // name (new keys) never gets an earlier one's bases.
  keyId?: string;
  startedAt: string;
  finishedAt?: string;
  startLsn?: string;
  startFile?: string;
  stopFile?: string;
  bytes?: number;
  walVerified?: boolean;
  // vault-key.age is next to it (false: the project had none to carry;
  // absent: a base from before it was carried).
  vaultKey?: boolean;
};

const archivePrefix = (slug: string, m: Marker) => (m.generation ? `${slug}/pitr/${m.generation}` : `${slug}/pitr`);
const msgOf = (e: unknown) => (e as Error).message.slice(0, 300);
const MARKER_DAMAGED =
  'the point-in-time recovery marker (.hangar/pitr.json) is damaged, so it is unknown which archive the waiting WAL belongs to; nothing is uploaded or removed until it is repaired (see the PITR documentation)';
const errCode = (e: unknown) => (e as NodeJS.ErrnoException).code;

// The marker says which archive (generation, database) the waiting WAL goes
// to. Only a confirmed absence (no file) means "off": a marker that cannot
// be read or makes no sense throws, and everything that needs it (shipping,
// switching off, deleting the project) stops with that error until it is
// repaired; the WAL stays on the server. It is written to a temporary file
// and renamed, so a crash leaves the old or the new marker, never half of one.
async function readMarker(slug: string): Promise<Marker | null> {
  let text: string;
  try {
    text = await fs.readFile(marker(slug), 'utf8');
  } catch (e) {
    if (errCode(e) === 'ENOENT') return null;
    throw new AgentError(409, `${MARKER_DAMAGED}: it cannot be read (${msgOf(e)})`);
  }
  let m: Marker;
  try {
    m = JSON.parse(text) as Marker;
  } catch {
    throw new AgentError(409, `${MARKER_DAMAGED}: it is not valid JSON`);
  }
  if (
    !m ||
    typeof m !== 'object' ||
    typeof m.enabledAt !== 'string' ||
    (m.generation !== undefined && !GENERATION_RE.test(String(m.generation))) ||
    (m.systemId !== undefined && !/^[0-9]{1,20}$/.test(String(m.systemId))) ||
    // A generation is always written with its database.
    (m.generation !== undefined && m.systemId === undefined)
  )
    throw new AgentError(409, `${MARKER_DAMAGED}: its contents are not a marker`);
  return m;
}
async function writeMarker(slug: string, m: Marker) {
  await fs.mkdir(path.dirname(marker(slug)), { recursive: true });
  const tmp = `${marker(slug)}.tmp`;
  const fh = await fs.open(tmp, 'w', 0o600);
  try {
    await fh.writeFile(JSON.stringify(m, null, 2));
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmp, marker(slug));
}
async function patchMarker(slug: string, patch: Partial<Marker>) {
  const m = await readMarker(slug);
  if (m) await writeMarker(slug, { ...m, ...patch });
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

// The database's system identifier (new for every initdb: a moved,
// restored or re-created project has another one), timeline and WAL
// segment size.
async function dbIdentity(slug: string) {
  const out = (
    await psql(
      slug,
      `select system_identifier::text || ' ' || (select timeline_id from pg_control_checkpoint())::text || ' ' || current_setting('wal_segment_size') from pg_control_system()`,
    )
  ).trim();
  const m = /^([0-9]{1,20}) ([0-9]+) ([0-9]+)(B|kB|MB|GB)$/.exec(out);
  if (!m) throw new AgentError(500, `cannot read the database's identity (${out.slice(0, 80) || 'no answer'})`);
  const unit = { B: 1, kB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }[m[4] as 'B' | 'kB' | 'MB' | 'GB'];
  return { systemId: m[1], timeline: Number(m[2]), segSize: Number(m[3]) * unit };
}

async function keyIdOf(slug: string): Promise<string | undefined> {
  const env = parseEnv(await fs.readFile(path.join(projectDir(slug), '.env'), 'utf8').catch(() => ''));
  const secret = env.get('JWT_SECRET');
  return secret ? createHash('sha256').update(`hangar-pitr:${secret}`).digest('hex').slice(0, 16) : undefined;
}

// Postgres copies each finished WAL segment under a temporary name and
// renames it: the shipper (which only takes WAL names) never sees a file
// that is still being written.
const ARCHIVE_DST = `/var/lib/postgresql/data/${ARCHIVE}`;
export const ARCHIVE_COMMAND = `mkdir -p ${ARCHIVE_DST} && test ! -f ${ARCHIVE_DST}/%f && cp %p ${ARCHIVE_DST}/%f.tmp && mv ${ARCHIVE_DST}/%f.tmp ${ARCHIVE_DST}/%f`;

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

// The WAL files waiting in the local archive. No folder yet: none. Any other
// failure to read it throws (an unreadable archive is not an empty one).
async function pendingWal(slug: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(archiveDir(slug));
  } catch (e) {
    if (errCode(e) === 'ENOENT') return [];
    throw new Error(`cannot read the local WAL archive: ${msgOf(e)}`);
  }
  return names.filter((f) => SEG_RE.test(f)).sort();
}

// A segment of another database never goes into this archive (the
// generation is one database's history): it is kept and reported.
async function checkWalIdentity(m: Marker, file: string, name: string) {
  if (!m.systemId || !/^[0-9A-F]{24}(?:\.partial)?$/.test(name)) return;
  const fh = await fs.open(file, 'r');
  const buf = Buffer.alloc(40);
  const n = await fh.read(buf, 0, 40, 0).then(
    (r) => r.bytesRead,
    async (e) => {
      await fh.close();
      throw e;
    },
  );
  await fh.close();
  const h = walHeader(buf.subarray(0, n), os.endianness() === 'LE');
  if (!h)
    throw new AgentError(409, `${name} in the local WAL archive is not a WAL segment; it is kept and not uploaded`);
  if (h.systemId !== m.systemId)
    throw new AgentError(
      409,
      `${name} in the local WAL archive belongs to another database (system identifier ${h.systemId}, this archive: ${m.systemId}); it is kept and not uploaded. Move it out of ${ARCHIVE} by hand, then turn point-in-time recovery off and on`,
    );
}

async function uploadWal(s3: S3, recipient: string, prefix: string, name: string, file: string) {
  const gz = spawnLogged('gzip', ['-c', file]);
  gz.child.stdin!.end();
  await upload(s3, recipient, `${prefix}/wal/${name}.gz.age`, { stdout: gz.child.stdout!, done: gz.done });
  await fs.rm(file, { force: true });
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

/** WAL from the time the database ran on this server, put aside by the guard. */
export async function shipAside(slug: string) {
  const files = await walAside(projectDir(slug));
  if (!files.length) return;
  const { s3, recipient } = requireConfig();
  const segSize = (await readMarker(slug).catch(() => null))?.walSegSize ?? DEFAULT_SEG_SIZE;
  for (const { generation, name, file } of files) {
    // Cut short by whatever stopped the copying: the whole one is on the other server.
    if (/^[0-9A-F]{24}(\.partial)?$/.test(name) && (await fs.stat(file)).size !== segSize) {
      await fs.rm(file, { force: true });
      continue;
    }
    await checkWalIdentity({ enabledAt: '', generation, systemId: generation.split('-')[0] }, file, name);
    await uploadWal(s3, recipient, `${slug}/pitr/${generation}`, name, file);
  }
  await dropAside(projectDir(slug));
}

// Upload and delete the archived WAL files of one project (a file is only
// deleted after its upload succeeded). A file changed in the last 30 seconds
// is left for the next run (archive commands from before the rename above
// write in place), unless `all` (archiving is already off). A file that
// cannot be read stops the run with an error.
async function shipOne(slug: string, all = false) {
  const { s3, recipient } = requireConfig();
  const dir = archiveDir(slug);
  let shipped = 0;
  for (const f of await pendingWal(slug)) {
    const file = path.join(dir, f);
    let st;
    try {
      st = await fs.stat(file);
    } catch (e) {
      if (errCode(e) === 'ENOENT') continue;
      throw new Error(`cannot read ${f} in the local WAL archive: ${msgOf(e)}`);
    }
    if (!all && Date.now() - st.mtimeMs < 30_000) continue;
    // No marker: which archive this WAL belongs to is unknown; it stays.
    const m = await readMarker(slug);
    if (!m) throw new Error('point-in-time recovery has no marker; the waiting WAL is kept and not uploaded');
    await checkWalIdentity(m, file, f);
    await uploadWal(s3, recipient, archivePrefix(slug, m), f, file);
    shipped++;
    await patchMarker(slug, { lastShipped: f, lastShippedAt: new Date().toISOString(), lastError: undefined });
  }
  return shipped;
}

// WAL names in the bucket under one generation.
async function remoteWal(s3: S3, genPrefix: string) {
  const listed = (await listObjects(s3, `${genPrefix}/wal`)) ?? [];
  return new Set(
    listed.flatMap((o) => {
      const n = walObjectName(`wal/${o.Path}`);
      return n ? [n] : [];
    }),
  );
}

// Base backup without replication access: pg_backup_start in a psql
// session, tar of the data directory from the host, pg_backup_stop (waits
// until the WAL it needs is archived locally) gives the backup_label. That
// WAL is then uploaded and checked in the bucket; only then is the manifest
// written, which is what makes the base usable.
async function baseBackupLocked(slug: string) {
  const { s3, recipient } = requireConfig();
  const m = await readMarker(slug);
  if (!m?.generation) throw new AgentError(409, 'point-in-time recovery is not on');
  await patchMarker(slug, { lastBaseAttempt: new Date().toISOString() });
  const id = await dbIdentity(slug);
  if (id.systemId !== m.systemId)
    throw new AgentError(
      409,
      `the database is not the one this archive belongs to (system identifier ${id.systemId}, archive: ${m.systemId}); turn point-in-time recovery off and on`,
    );
  await upgradeArchiveCommand(slug).catch(() => {});
  const dir = projectDir(slug);
  const gen = archivePrefix(slug, m);
  const prefix = `${gen}/base/${stamp()}`;
  const started = new Date();
  // Vault's root key is not in the data directory (vault-key.ts). Read
  // first: a key that cannot be read while Vault holds secrets fails the
  // base backup before anything is uploaded.
  const vaultKey = await captureVaultKey(dir);
  const sess = spawn(
    'docker',
    ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-At', '-v', 'ON_ERROR_STOP=1'],
    { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let buf = '';
  let err = '';
  let ended = false;
  const waiters: { answer: (l: string) => void; fail: (e: Error) => void }[] = [];
  sess.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      waiters.shift()?.answer(line);
    }
  });
  sess.stderr.on('data', (d) => (err += d));
  sess.stdin.on('error', () => {});
  // psql gone (container down, connection lost): no answer will come.
  sess.on('close', () => {
    ended = true;
    for (const w of waiters.splice(0)) w.fail(new Error(`psql ended: ${tail(err, 3) || 'no answer'}`));
  });
  const ask = (sql: string, ms: number) =>
    new Promise<string>((resolve, reject) => {
      if (ended) return reject(new Error(`psql ended: ${tail(err, 3) || 'no answer'}`));
      const t = setTimeout(() => reject(new Error(`psql: no answer (${tail(err, 3)})`)), ms);
      waiters.push({
        answer: (l) => {
          clearTimeout(t);
          resolve(l);
        },
        fail: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
      sess.stdin.write(sql + '\n');
    });
  try {
    const startLsn = await ask(`select pg_backup_start('hangar-${slug}', true);`, 10 * 60_000);
    // tar | gzip, no shell. Files that change or vanish while Postgres runs
    // are expected (the WAL replay repairs them): GNU tar exits 1 for those.
    // A file it cannot read is exit 2 and fails the base backup (an
    // incomplete base must never get a manifest).
    const tar = spawnLogged(
      'tar',
      [
        '-C',
        dataDir(slug),
        '--warning=no-file-changed',
        '--warning=no-file-removed',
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
      ],
      { okCodes: [0, 1] },
    );
    tar.child.stdin!.end();
    const gz = spawnLogged('gzip', ['-c']);
    link(tar.child.stdout!, gz.child);
    const bytes = await upload(s3, recipient, `${prefix}/base.tar.gz.age`, {
      stdout: gz.child.stdout!,
      done: Promise.all([tar.done, gz.done]).then(() => {}),
    });
    // "<stop WAL file> <label in base64>"
    const stop = (
      await ask(
        `select pg_walfile_name(lsn) || ' ' || translate(encode(convert_to(labelfile, 'UTF8'), 'base64'), E'\\n', '') from pg_backup_stop(true);`,
        60 * 60_000,
      )
    ).trim();
    const finishedAt = new Date().toISOString();
    const [stopFile = '', label64 = ''] = stop.split(' ');
    const label = Buffer.from(label64, 'base64').toString('utf8');
    if (!label.includes('START WAL LOCATION')) throw new Error(`no backup label: ${tail(err, 3)}`);
    const startFile = /\(file ([0-9A-F]{24})\)/.exec(label)?.[1] ?? '';
    // Throws on a stop file that is not a segment after the start one.
    const required = walRange(startFile, stopFile, id.segSize);
    const lab = spawnLogged('cat', []);
    lab.child.stdin!.end(label);
    await upload(s3, recipient, `${prefix}/label.age`, { stdout: lab.child.stdout!, done: lab.done });
    if (vaultKey) {
      const k = spawnLogged('cat', []);
      k.child.stdin!.end(vaultKey);
      await upload(s3, recipient, `${prefix}/${VAULT_KEY_OBJECT}`, { stdout: k.child.stdout!, done: k.done });
    }
    // The WAL from the start to the end of the backup must be in the bucket
    // before the base counts: archived locally is not enough.
    await shipOne(slug, true);
    const have = await remoteWal(s3, gen);
    const missing = required.filter((n) => !have.has(n));
    if (missing.length)
      throw new Error(
        `the WAL this base backup needs is not in the backup storage (${missing.slice(0, 3).join(', ')}); the base backup is not used`,
      );
    const manifest: Manifest = {
      format: 2,
      slug,
      prefix,
      generation: m.generation,
      systemId: id.systemId,
      timeline: id.timeline,
      walSegSize: id.segSize,
      keyId: await keyIdOf(slug),
      startedAt: started.toISOString(),
      finishedAt,
      startLsn,
      startFile,
      stopFile,
      bytes,
      walVerified: true,
      vaultKey: vaultKey !== null,
    };
    await uploadPlain(s3, `${prefix}/manifest.json`, JSON.stringify(manifest, null, 2));
    await patchMarker(slug, {
      lastBase: started.toISOString(),
      timeline: Number.parseInt(startFile.slice(0, 8), 16),
      lastError: undefined,
    });
    return manifest;
  } finally {
    sess.stdin.end('\\q\n');
    sess.kill();
  }
}

export const pitrBaseBackup = (slug: string) => withLock(slug, () => baseBackupLocked(slug));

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

// Projects switched on before the archive command renamed its files get the
// new command (a reload is enough), once per agent start.
const commandChecked = new Set<string>();
async function upgradeArchiveCommand(slug: string) {
  if (commandChecked.has(slug)) return;
  const cur = (await psql(slug, 'show archive_command')).trim();
  if (cur.includes(`${ARCHIVE_DST}/%f`) && !cur.includes('.tmp')) {
    await psql(slug, `alter system set archive_command = '${ARCHIVE_COMMAND}'`);
    await psql(slug, 'select pg_reload_conf()');
  }
  commandChecked.add(slug);
}

const DAY = 24 * 3600_000;
const olderThan = (iso: string | undefined, ms: number) => !iso || Date.now() - new Date(iso).getTime() > ms;

// It went on from a copy: what it archives now does not continue the last base.
async function tookOverSince(slug: string, m: Marker) {
  if (!m.timeline) return false;
  const now = await dbIdentity(slug).catch(() => null);
  return !!now && now.timeline > m.timeline;
}

// Every minute: ship WAL; once a day: a new base backup (after a failed one,
// the next try is 30 minutes later). Under the project's lock, so a disable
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
          if (failed && !olderThan(cur.lastBaseAttempt, 30 * 60_000)) return;
          if (olderThan(cur.lastBase, DAY) || (await tookOverSince(slug, cur))) await baseBackupLocked(slug);
        });
      } catch (e) {
        await patchMarker(slug, { lastError: msgOf(e) }).catch(() => log.error('pitr', `${slug}: ${msgOf(e)}`));
      }
    }
  } finally {
    shipping = false;
  }
}

// Manifests never change once written: read each once. One that cannot be
// read (storage error) or is damaged throws: it is unknown, not absent (the
// listing showed it), and a base is never skipped for that without a word.
const manifests = new Map<string, Manifest>();
async function readManifest(s3: S3, prefix: string): Promise<Manifest> {
  const hit = manifests.get(prefix);
  if (hit) return hit;
  const r = await run('rclone', ['cat', `${REMOTE}:${s3.bucket}/${prefix}/manifest.json`], {
    timeoutMs: 60_000,
    env: rcloneEnv(s3),
  });
  if (r.code !== 0) throw new Error(`its manifest cannot be read (${tail(r.stderr, 2) || `exit ${r.code}`})`);
  let m: Manifest;
  try {
    m = JSON.parse(r.stdout) as Manifest;
  } catch {
    throw new Error('its manifest is damaged');
  }
  if (!m || typeof m !== 'object' || typeof m.startedAt !== 'string') throw new Error('its manifest is damaged');
  if (manifests.size > 5000) manifests.clear();
  manifests.set(prefix, m);
  return m;
}

// A base of an earlier project that had this name (other keys) is not this
// project's past.
const otherProject = (man: Manifest, keyId: string | undefined) => !!man.keyId && !!keyId && man.keyId !== keyId;
// Bases from before Hangar recorded the database and the keys in the
// manifest (and the legacy layout): which project and database they belong
// to cannot be checked, so they are only used when chosen explicitly.
const fullIdentity = (man: Manifest, keyId: string | undefined) =>
  !!man.systemId && !!man.generation && !!man.keyId && !!keyId;

async function listPitr(slug: string) {
  const { s3 } = requireConfig();
  return parsePitrListing(slug, (await listObjects(s3, `${slug}/pitr`)) ?? []);
}

// Per generation: from the end of its oldest base to the newest WAL of the
// unbroken run after its newest base (by upload time).
// A manifest that cannot be read throws (the status shows it as a listing
// problem): a period is never left out because it could not be checked.
// `legacy`: its identity is incomplete, so a restore uses it only when it is
// chosen explicitly. `current`: the period the project archives into now.
async function windowsOf(s3: S3, generations: Generation[], keyId: string | undefined, current?: string) {
  const out: {
    generation: string;
    from: string | null;
    to: string | null;
    bases: number;
    legacy: boolean;
    current: boolean;
  }[] = [];
  for (const g of generations) {
    if (!g.bases.length) continue;
    const read = (prefix: string) =>
      readManifest(s3, prefix).catch((e) => {
        throw new Error(`base backup ${prefix}: ${msgOf(e)}`);
      });
    const oldest = await read(g.bases[0].prefix);
    const newest = g.bases.length > 1 ? await read(g.bases.at(-1)!.prefix) : oldest;
    if (otherProject(newest, keyId)) continue;
    out.push({
      generation: g.id,
      ...windowOf(g.wal, oldest, newest),
      bases: g.bases.length,
      legacy: g.id === LEGACY || !fullIdentity(newest, keyId),
      current: g.id === current,
    });
  }
  return out.sort((a, b) => (a.from ?? '').localeCompare(b.from ?? ''));
}

export type PitrIssue = 'storage' | 'list' | 'local' | 'error' | 'backlog' | 'base' | 'marker';

// The state as it is, failures included: `state` is disabled, enabled,
// degraded (on, but something needs attention: `issues`) or disabling
// (off, WAL still being uploaded). `range.to` is the newest moment the
// bucket is known to reach; `lastShippedAt` is the last upload.
export async function pitrStatus(slug: string) {
  const issues: PitrIssue[] = [];
  // A damaged marker: on (protection is not taken for off), needs attention.
  let markerError: string | null = null;
  let m: Marker | null;
  try {
    m = await readMarker(slug);
  } catch (e) {
    markerError = (e as Error).message;
    issues.push('marker');
    m = { enabledAt: '' };
  }
  let pending: number | null;
  let oldestPendingAt: string | null = null;
  let localError: string | null = null;
  try {
    const files = await pendingWal(slug);
    pending = files.length;
    const times = await Promise.all(
      files.map((f) =>
        fs.stat(path.join(archiveDir(slug), f)).then(
          (s) => s.mtimeMs,
          () => Infinity,
        ),
      ),
    );
    const oldest = Math.min(...times);
    if (Number.isFinite(oldest)) oldestPendingAt = new Date(oldest).toISOString();
  } catch (e) {
    pending = null;
    localError = msgOf(e);
  }
  let range: { from: string | null; to: string | null; bases: number } = { from: null, to: null, bases: 0 };
  let windows: Awaited<ReturnType<typeof windowsOf>> = [];
  // A listing that fails is shown (listError), not taken for an empty archive.
  let listError: string | null = null;
  const s3 = backupConfig().s3;
  if (m && !s3) issues.push('storage');
  if (m && s3) {
    try {
      windows = await windowsOf(s3, (await listPitr(slug)).generations, await keyIdOf(slug), m.generation);
      range = {
        from: windows[0]?.from ?? null,
        to: windows.at(-1)?.to ?? null,
        bases: windows.reduce((n, w) => n + w.bases, 0),
      };
    } catch (e) {
      listError = msgOf(e);
      issues.push('list');
    }
  }
  if (m) {
    if (localError) issues.push('local');
    if (m.lastError) issues.push('error');
    if (oldestPendingAt && Date.now() - new Date(oldestPendingAt).getTime() > 15 * 60_000) issues.push('backlog');
    if (!m.disabling && !markerError && olderThan(m.lastBase, DAY + 2 * 3600_000)) issues.push('base');
  }
  const state = !m ? 'disabled' : m.disabling ? 'disabling' : issues.length ? 'degraded' : 'enabled';
  return {
    ...(m ?? {}),
    state,
    enabled: !!m && !m.disabling,
    disabling: !!m?.disabling,
    issues,
    pending,
    oldestPendingAt,
    range,
    windows,
    listError,
    localError,
    markerError,
  };
}

// Postgres wants "2026-12-09 10:39:27.9+00" in recovery_target_time (not the
// ISO "T…Z" form); the fraction of a second is kept (a moment at .900 is
// not .000: the commits in between belong to it).
export const recoveryTargetTime = (when: Date) => when.toISOString().replace('T', ' ').replace(/Z$/, '+00');

// A new project <target> = <source> at <time>, or (`latest`, an explicit
// choice) at the newest state its archive reaches. `generation`: the archive
// period to take it from, chosen explicitly (otherwise see chooseGenerations).
export async function pitrRestore(
  source: string,
  target: string,
  input: {
    time?: string;
    latest?: boolean;
    generation?: string;
    identity?: string;
    gwPort?: number;
    publicUrl?: string;
  },
) {
  const { s3 } = requireConfig();
  const src = projectDir(source);
  const dst = projectDir(target);
  if (!existsSync(path.join(src, '.env'))) throw new AgentError(404, `project ${source} not found`);
  if (existsSync(dst)) throw new AgentError(409, `project ${target} already exists`);
  const latest = input.latest === true;
  const when = latest ? new Date() : new Date(input.time ?? '');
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
  if (input.generation !== undefined && !(input.generation === LEGACY || GENERATION_RE.test(input.generation)))
    throw new AgentError(400, 'invalid archive period');
  const keyId = await keyIdOf(source);
  // The period the project archives into now (none when PITR is off). A
  // damaged marker leaves it unknown: the newest state then needs an
  // explicit period (chooseGenerations); a moment reads the bucket.
  let current: string | undefined;
  let currentUnknown = false;
  try {
    current = (await readMarker(source))?.generation;
  } catch {
    currentUnknown = true;
  }
  const chosen = chooseGenerations(l.generations, { explicit: input.generation, latest, current, currentUnknown });
  if ('error' in chosen) throw new AgentError(400, chosen.error);
  const explicit = !!input.generation;
  // The newest base (of the generations in question) that had FINISHED by
  // then. One that cannot be read, or (unless its period was chosen
  // explicitly) has incomplete identity, is not stepped over: refused.
  const bases = chosen.use.flatMap((g) => g.bases);
  let base;
  try {
    base = await pickBase(bases, when, async (b) => {
      const man = await readManifest(s3, b.prefix);
      if (otherProject(man, keyId)) return null;
      if (!explicit && !fullIdentity(man, keyId))
        throw new Error(
          `it was made before Hangar recorded which database and project a base backup belongs to; choose its archive period (${b.generation}) explicitly to use it`,
        );
      return man.finishedAt ?? null;
    });
  } catch (e) {
    throw new AgentError(409, `restore refused: ${(e as Error).message}`);
  }
  if (!base)
    throw new AgentError(
      400,
      `no base backup finished before ${when.toISOString()} (earliest started: ${bases.map((b) => b.startedAt).sort()[0] ?? 'none'})`,
    );
  const man = await readManifest(s3, base.prefix);
  const gen = chosen.use.find((g) => g.id === base.generation)!;
  const segSize = man.walSegSize ?? DEFAULT_SEG_SIZE;
  if (!man.startFile) throw new AgentError(400, `the base backup ${base.prefix} has no start WAL file in its manifest`);
  // Only this generation's WAL, from the base's first segment on, without
  // holes up to the moment: otherwise refused before anything is made.
  const plan = planWal(gen.wal, man.startFile, { when: latest ? null : when, segSize });
  if ('error' in plan) {
    const closed = !latest && gen.id !== current && gen.wal.length > 0;
    throw new AgentError(
      400,
      closed
        ? `the archive of that period ends at ${gen.wal.at(-1)!.ModTime} (point-in-time recovery was off after it, or the database was replaced): ${when.toISOString()} cannot be reached; choose an earlier moment`
        : plan.error,
    );
  }

  return withLock(target, () =>
    withIdentity(input.identity ?? '', async (idFile) => {
      const report: string[] = [
        `base backup ${base.startedAt} (finished ${base.finishedAt}) of the archive period ${gen.id}${explicit ? ' (chosen explicitly)' : ''}`,
      ];
      // A base whose manifest says it carries Vault's key: read and checked
      // before anything is made (missing or not valid fails the copy).
      const baseVaultKey = man.vaultKey === true ? await declaredVaultKey(s3, idFile, base.prefix) : null;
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
          COMPOSE_FILE: COMPOSE_FILES, // the original may be protected by failover, the copy is not
          ...ON_DISK, // never the bucket of the original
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
        // Before anything starts: this .env may already turn their file server on.
        await copyMailTemplates(src, dst);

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
        if (startFile !== man.startFile)
          throw new Error(`the backup label starts at ${startFile}, its manifest at ${man.startFile}`);
        const st = await fs.stat(path.join(data, 'PG_VERSION'));
        await fs.rm(path.join(data, ARCHIVE), { recursive: true, force: true });
        const walDir = path.join(data, RESTORE_WAL);
        // A fresh folder: never one (or a link) that came out of the base tarball.
        await fs.rm(walDir, { recursive: true, force: true });
        await fs.mkdir(walDir, { mode: 0o700 });
        // WAL from the base backup's start up to a little after the moment
        // (by upload time, which can lag behind when shipping was held up:
        // what is left out here is fetched if the replay runs short).
        let later = plan.later;
        const fetch = async (names: string[]) => {
          for (const name of names)
            await download(
              s3,
              idFile,
              `${gen.prefix}/wal/${name}.gz.age`,
              spawnToFile('gunzip', ['-c'], inside(walDir, name)),
            );
        };
        await fetch(plan.fetch);
        report.push(`${plan.fetch.length} WAL file(s)`);
        const conf = [
          '',
          `restore_command = 'cp /var/lib/postgresql/data/${RESTORE_WAL}/%f %p'`,
          ...(latest ? [] : [`recovery_target_time = '${recoveryTargetTime(when)}'`]),
          `recovery_target_action = 'promote'`,
          `archive_mode = 'off'`,
          '',
        ].join('\n');
        const auto = path.join(data, 'postgresql.auto.conf');
        await fs.writeFile(auto, withoutFailover(await fs.readFile(auto, 'utf8')) + conf);
        await fs.rm(path.join(data, HBA), { force: true });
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
            if (!latest && /recovery ended before configured recovery target was reached/.test(text)) {
              await runOk('docker', ['compose', 'stop', 'db'], { cwd: dst, timeoutMs: 120_000 });
              // WAL left out by upload time first: replay on with the same target.
              if (later.length) {
                await fetch(later);
                report.push(`${later.length} more WAL file(s) (uploaded late)`);
                later = [];
                await run('chown', ['-R', `${st.uid}:${st.gid}`, walDir]);
                await runOk('docker', ['compose', 'up', '-d', 'db'], { cwd: dst, timeoutMs: 300_000 });
                i = 0;
                continue;
              }
              // Nothing archived shows a change after the moment (the WAL
              // fetched is one unbroken run): the newest archived state may
              // be older than it (WAL not uploaded yet), so it is not taken
              // in its place without being asked for.
              throw new AgentError(
                400,
                `the archive has no change after ${when.toISOString()} yet, so that moment cannot be confirmed: wait a few minutes and try again, or restore the newest archived state`,
              );
            }
            throw new Error(`recovery failed (the database log is in the agent log)\n--- db log ---\n${tail(text, 8)}`);
          }
        }
        if (!done) throw new Error('recovery did not finish in an hour');
        const at = (await psql(target, `select coalesce(pg_last_xact_replay_timestamp()::text, now()::text)`)).trim();
        report.push(
          latest
            ? `recovered to the newest archived moment of that period (${at})`
            : `recovered to ${when.toISOString()}`,
        );
        for (const k of [
          'restore_command',
          'recovery_target_time',
          'recovery_target_action',
          'archive_mode',
          'archive_command',
          'archive_timeout',
        ])
          await psql(target, `alter system reset ${k}`);
        await psql(target, DROP_ROLE);
        await fs.rm(walDir, { recursive: true, force: true });

        // Vault's key: the replay does not use it, but the copy's database
        // made a new one on its first start, and with that one Vault's
        // secrets cannot be read. It goes in before the copy serves anyone.
        // A base without it (from before bases carried it, or made while the
        // project had none): the source's key as it is now (the same
        // project), when its database runs.
        let vaultKey: string | null = null;
        let vaultWhy: string;
        if (baseVaultKey) {
          vaultKey = baseVaultKey;
          vaultWhy = "even with the base backup's Vault key";
        } else {
          vaultKey = await readVaultKey(src);
          const none =
            man.vaultKey === false
              ? 'the base backup carries no Vault key (the project had none to carry when it was made)'
              : "the base backup does not carry Vault's key (made by an older Hangar)";
          vaultWhy = vaultKey
            ? `${none}, and the source's key as it is now does not fit`
            : `${none}, and the source's key could not be read (is its database running?)`;
        }
        if (vaultKey) {
          // Restarts the database: the settings reset above take effect too.
          await writeVaultKey(dst, vaultKey);
          report.push(baseVaultKey ? "Vault's key restored" : "Vault's key taken from the source as it is now");
        }

        // Files and functions as they are now in the source.
        // By the copy's database: the source's may be what is broken.
        await copyStorageFiles(src, dst, dst);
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
        report.push('Storage files, Edge Functions and Auth e-mail templates copied from the source as they are now');

        if (!vaultKey) await runOk('docker', ['compose', 'restart', 'db'], { cwd: dst, timeoutMs: 300_000 });
        await runOk('docker', ['compose', 'up', '-d', '--wait', '--wait-timeout', '300'], {
          cwd: dst,
          timeoutMs: 600_000,
        });
        await restoreFileTypes(dst).catch((e: Error) =>
          report.push(`warning: the types of the Storage files could not be restored: ${e.message}`),
        );
        const vault = await vaultUnreadable(dst, vaultWhy);
        if (vault) report.push(`warning: ${vault}`);
        return { slug: target, report, recoveredTo: latest ? at : when.toISOString() };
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
