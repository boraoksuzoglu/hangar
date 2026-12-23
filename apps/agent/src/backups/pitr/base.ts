// Base backups.

import { spawn } from 'node:child_process';
import { tail, withLock } from '../../lib/exec.ts';
import { AgentError, projectDir } from '../../supabase/projects.ts';
import { requireConfig, spawnLogged, link, stamp, upload, uploadPlain } from '../backup.ts';
import { walRange } from '../pitr-plan.ts';
import { VAULT_KEY_OBJECT, captureVaultKey } from '../../supabase/vault-key.ts';
import {
  readMarker,
  patchMarker,
  dbIdentity,
  upgradeArchiveCommand,
  archivePrefix,
  dataDir,
  ARCHIVE,
  RESTORE_WAL,
  type Manifest,
  keyIdOf,
} from './common.ts';
import { shipOne, remoteWal } from './wal.ts';

// Base backup without replication access: pg_backup_start in a psql
// session, tar of the data directory from the host, pg_backup_stop (waits
// until the WAL it needs is archived locally) gives the backup_label. That
// WAL is then uploaded and checked in the bucket; only then is the manifest
// written, which is what makes the base usable.
export async function baseBackupLocked(slug: string) {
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
  await patchMarker(slug, { attemptTimeline: id.timeline });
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
