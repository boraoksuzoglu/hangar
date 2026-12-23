// Disaster recovery, agent side. Run by `./hangar restore-all` inside the
// agent container (it has $HANGAR_HOME and root):
//
//   node apps/agent/src/dr.ts stage [--force] [--at <YYYY-MM-DD/HHMMSSZ>]
//       Reads $HANGAR_HOME/restore/target.env (BACKUP_S3_*) and
//       $HANGAR_HOME/restore/identity (age private key), downloads the
//       newest Hangar backup (_hangar/…, or the one taken at --at) and
//       unpacks it into $HANGAR_HOME/restore/hangar. Prints a summary and,
//       with --at, which backup each project and service would come from.
//       Changes nothing else: the storage settings wait in
//       restore/backup.env.staged until install.
//   node apps/agent/src/dr.ts install [--rehearsal]
//       After the operator confirmed, with the core stopped: the storage
//       settings, the registry, GitHub App, notification settings, the
//       2FA/SMTP encryption key and the apps' env files are put in place
//       (and upload apps' code), and every project and service is marked
//       "restoring". The old hangar.env is kept next to the new one for
//       comparison. --rehearsal: the restored Hangar starts in rehearsal
//       mode (server backups/rehearsal.ts): no notifications, scheduled backups,
//       DNS changes, uptime checks or update checks until it is ended.
//       Recoverable at every step: what it replaces is saved first
//       (restore/previous-<time>/, never removed by Hangar), the new
//       registry is prepared and checked next to the live one and put in
//       place with a rename, and a journal (restore/install.json) says an
//       install is under way; while files are being replaced the core
//       does not start (data/.restore-installing). Run again, install
//       finishes the interrupted one from the staged copy, with the options
//       it was started with (rehearsal, --at). Once everything is in place
//       the journal says "installed": the core may start, and the install
//       can still be rolled back until the core answered on it (done).
//   node apps/agent/src/dr.ts done
//       The core started on the new registry: the install is over.
//       Run again in the "installed" phase, it only finishes what that
//       phase needs (the core's startup guard removed), so a crash between
//       the journal's "installed" and the guard's removal is resumable.
//   node apps/agent/src/dr.ts rollback
//       An install that did not end (done): put back what it saved
//       (registry, keys, settings, apps' env files and code, an earlier
//       restore's kept env files of joined servers) and end it. Journaled
//       too: before its first change the core's startup guard is put back
//       and the journal says "rolling-back", so a rollback cut off half-way
//       never lets the core start on a mixed generation, and only a
//       rollback (run again, it puts back everything once more) ends it.
//   node apps/agent/src/dr.ts pending | journal
//       Whether an install is under way (no | yes | installed | rollback),
//       and what it was started with.
//
// Joined servers: their projects, services and apps are not touched (the
// joined server usually survives and keeps running them; it reconnects to
// the restored panel by itself). The env files of their apps and services
// from the backup (servers/<name>/…) are kept in $HANGAR_HOME/restore/servers
// (0600) until that server connects: the core then puts back what it is
// missing (backups/env-files.ts) and the kept copies are removed. Their upload apps'
// code stays where it is: on the joined server, and in the bucket next to
// the registry backup (servers/<name>/apps/<slug>/source.tar.age), from
// where a lost joined server gets it back when it is rebuilt.

import fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { run } from './lib/exec.ts';
import { parseEnv, SLUG_RE } from './supabase/project-env.ts';
import { HANGAR_HOME } from './supabase/projects.ts';
import {
  download,
  listBackups,
  listObjects,
  rcloneEnv,
  REMOTE,
  spawnLogged,
  withIdentity,
  type S3,
} from './backups/backup.ts';
import { listServiceBackups } from './services/services.ts';
import { sourceMarkers } from './backups/drill-plan.ts';

const W = path.join(HANGAR_HOME, 'restore');
const STAGED = path.join(W, 'hangar');
const STAGED_TARGET = path.join(W, 'backup.env.staged');
const STAGED_FROM = path.join(STAGED, '.hangar-staged-from');
const STAGED_PLAN = path.join(STAGED, '.hangar-plan.json');
const JOURNAL = path.join(W, 'install.json');
const DATA = path.join(HANGAR_HOME, 'data');
// While it exists the core refuses to start (server lib/db.ts).
const GUARD = path.join(DATA, '.restore-installing');
// One generation of Hangar's own state: replaced together, saved together.
const DATA_FILES = ['hangar.db', 'hangar.db-wal', 'hangar.db-shm', 'github-app.json', 'notify.json', 'secret.key'];
const KEY_FILES = ['github-app.json', 'notify.json', 'secret.key'];
const AT_RE = /^\d{4}-\d{2}-\d{2}\/\d{6}Z$/;

// The backup a project or service comes back from: the newest complete one,
// at or before `at` when given (same rule as the core's dr.ts pickBackup).
const pickAt = <B extends { prefix: string; complete: boolean }>(list: B[], at: string | null) =>
  list.find((b) => b.complete && (!at || b.prefix.split('/').slice(-2).join('/') <= at)) ?? null;

// Only "not there" counts as absent: any other error reading the disk (a
// permission, an I/O error) stops the install or rollback, so a file that
// is there is never taken for one that is not (and then not saved, or
// removed by a rollback).
const absent = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');
async function lstatOrNone(p: string) {
  try {
    return await fs.lstat(p);
  } catch (e) {
    if (absent(e)) return null;
    throw new Error(`cannot read ${p}: ${(e as Error).message}`);
  }
}
async function readdirOrNone(p: string): Promise<string[]> {
  try {
    return await fs.readdir(p);
  } catch (e) {
    if (absent(e)) return [];
    throw new Error(`cannot read ${p}: ${(e as Error).message}`);
  }
}
// The staged tree comes out of a backup tarball: only real files and
// folders (no symlinks out of it) under names Hangar itself uses.
const isFile = async (p: string) => (await lstatOrNone(p))?.isFile() ?? false;
const isDir = async (p: string) => (await lstatOrNone(p))?.isDirectory() ?? false;
const stagedApps = async () => (await readdirOrNone(path.join(STAGED, 'apps'))).filter((a) => SLUG_RE.test(a));

function hasServerId(db: DatabaseSync, table: string) {
  return (db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).some(
    (c) => c.name === 'server_id',
  );
}

function counts(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const n = (t: string) => (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
    const names = (t: string) =>
      (db.prepare(`SELECT slug FROM ${t} ORDER BY slug`).all() as { slug: string }[]).map((r) => r.slug);
    // Registries from before joined servers have no server_id.
    const joined = (t: string) =>
      hasServerId(db, t)
        ? (
            db.prepare(`SELECT slug FROM ${t} WHERE server_id IS NOT NULL ORDER BY slug`).all() as { slug: string }[]
          ).map((r) => r.slug)
        : [];
    return {
      users: n('users'),
      projects: names('projects'),
      services: names('services'),
      apps: names('apps'),
      joined: { projects: joined('projects'), services: joined('services'), apps: joined('apps') },
    };
  } finally {
    db.close();
  }
}

async function stage(force: boolean, at: string | null) {
  const t = parseEnv(readFileSync(path.join(W, 'target.env'), 'utf8'));
  const identity = readFileSync(path.join(W, 'identity'), 'utf8');
  // The old server's backup.env as it is: BACKUP_S3_* or the older R2_* names.
  const get = (name: string) => t.get(`BACKUP_S3_${name}`) || t.get(`R2_${name}`) || '';
  const s3: S3 = {
    endpoint: get('ENDPOINT'),
    region: get('REGION') || 'auto',
    bucket: get('BUCKET'),
    accessKeyId: get('ACCESS_KEY_ID'),
    secretAccessKey: get('SECRET_ACCESS_KEY'),
  };
  if (!s3.endpoint || !s3.bucket || !s3.accessKeyId || !s3.secretAccessKey) throw new Error('target.env is incomplete');
  if (at !== null && !AT_RE.test(at)) throw new Error('--at must look like 2026-12-10/003012Z');

  if (existsSync(JOURNAL))
    throw new Error(
      'an earlier restore-all did not finish installing; finish it (./hangar restore-all --resume) or put back what it replaced (./hangar restore-all --rollback) first',
    );
  // This server must be empty, unless --force.
  const current = path.join(HANGAR_HOME, 'data', 'hangar.db');
  if (existsSync(current) && !force) {
    const c = counts(current);
    const n = c.projects.length + c.services.length + c.apps.length;
    if (n)
      throw new Error(
        `this Hangar already has ${c.projects.length} project(s), ${c.services.length} service(s), ${c.apps.length} app(s); restore-all is for an empty server (use --force to replace its registry)`,
      );
  }

  const ls = await run('rclone', ['lsf', '--max-depth', '1', `${REMOTE}:${s3.bucket}`], {
    timeoutMs: 60_000,
    env: rcloneEnv(s3),
  });
  if (ls.code !== 0) throw new Error(`cannot list the bucket: ${ls.stderr.trim().split('\n').pop()}`);

  // Same public key as before, so new backups stay readable with this key.
  const rec = await withIdentity(identity, (f) => run('age-keygen', ['-y', f]));
  const recipient = rec.stdout.trim();
  if (rec.code !== 0 || !recipient.startsWith('age1')) throw new Error('the private key is not valid');
  // Not the active settings yet: install puts them in place once confirmed.
  await fs.rm(STAGED_TARGET, { force: true });
  await fs.writeFile(
    STAGED_TARGET,
    [
      `BACKUP_S3_ENDPOINT=${s3.endpoint}`,
      `BACKUP_S3_REGION=${s3.region}`,
      `BACKUP_S3_BUCKET=${s3.bucket}`,
      `BACKUP_S3_ACCESS_KEY_ID=${s3.accessKeyId}`,
      `BACKUP_S3_SECRET_ACCESS_KEY=${s3.secretAccessKey}`,
      `BACKUP_AGE_RECIPIENT=${recipient}`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );

  const list = (await listBackups('_hangar', s3)).backups.filter((b) => 'hangar.tar.age' in b.objects);
  const pick = at ? list.find((b) => b.prefix === `_hangar/${at}`) : list[0];
  if (!pick)
    throw new Error(
      at
        ? `no Hangar backup at ${at}`
        : 'no Hangar backup (_hangar/…) in this bucket; it is made with the nightly backups',
    );
  await fs.rm(STAGED, { recursive: true, force: true });
  await fs.mkdir(STAGED, { recursive: true, mode: 0o700 });
  await withIdentity(identity, (f) =>
    download(s3, f, `${pick.prefix}/hangar.tar.age`, spawnLogged('tar', ['-C', STAGED, '-xf', '-'])),
  );
  const reg = path.join(STAGED, 'data', 'registry-backup.db');
  if (!existsSync(reg)) throw new Error('the Hangar backup has no registry');
  // Which backup this is, for install (not a name the tarball can hold).
  await fs.rm(STAGED_FROM, { recursive: true, force: true });
  await fs.writeFile(STAGED_FROM, pick.prefix, { mode: 0o600 });
  await fs.rm(STAGED_PLAN, { recursive: true, force: true });
  const c = counts(reg);

  // Which backup each of them comes back from (none: missing).
  const plan = { projects: {} as Record<string, string | null>, services: {} as Record<string, string | null> };
  for (const p of c.projects.filter((x) => !c.joined.projects.includes(x)))
    plan.projects[p] = pickAt((await listBackups(p, s3)).backups, at)?.prefix ?? null;
  for (const sv of c.services.filter((x) => !c.joined.services.includes(x)))
    plan.services[sv] = pickAt((await listServiceBackups(sv, s3)).backups, at)?.prefix ?? null;
  // dr apply restores exactly these (listing the bucket again later could
  // pick others): the plan goes into the install marker.
  await fs.writeFile(STAGED_PLAN, JSON.stringify({ at, plan }), { mode: 0o600 });
  const missing = Object.keys(plan.projects).filter((p) => !plan.projects[p]);
  const missingServices = Object.keys(plan.services).filter((x) => !plan.services[x]);
  // Env files of joined servers' apps and services in this backup.
  const serverEnv: Record<string, { apps: number; services: number }> = {};
  for (const name of await fs.readdir(path.join(STAGED, 'servers')).catch(() => [] as string[])) {
    const n = async (kind: string) =>
      (await fs.readdir(path.join(STAGED, 'servers', name, kind)).catch(() => [])).length;
    serverEnv[name] = { apps: await n('apps'), services: await n('services') };
  }
  // Joined servers' uploaded code, next to the tarball (a lost joined server
  // gets it back when it is rebuilt: server backups/dr.ts startRebuild).
  const sources: Record<string, number> = {};
  const lsSrc = await listObjects(s3, pick.prefix).catch(() => null);
  if (lsSrc)
    for (const m of sourceMarkers(lsSrc.map((o) => o.Path))) {
      const name = m.split('/')[1];
      sources[name] = (sources[name] ?? 0) + 1;
    }
  console.log(
    JSON.stringify(
      {
        from: pick.prefix,
        users: c.users,
        projects: c.projects,
        services: c.services,
        apps: c.apps,
        projectsWithoutBackup: missing,
        servicesWithoutBackup: missingServices,
        // With --at: what comes back from which backup (never one newer than --at).
        ...(at ? { pointInTime: at, plan } : {}),
        // Left on their joined servers (they come back when those connect).
        onJoinedServers: c.joined,
        joinedServerEnvFiles: serverEnv,
        joinedServerUploadedCode: sources,
        older: list.slice(1, 6).map((b) => b.prefix),
      },
      null,
      2,
    ),
  );
}

type Journal = {
  since: string;
  // "installing": files are being replaced (the core must not start).
  // "installed": all in place, the core may start; the install ends (done)
  // once the core answered on the new registry. Until then it can be rolled
  // back. Journals from before phases have none: "installing".
  // "rolling-back": a rollback is putting the saved generation back (the
  // core must not start); only a rollback ends it.
  phase?: 'installing' | 'installed' | 'rolling-back';
  rehearsal: boolean;
  at?: string | null; // restore-all --at, as staged
  from?: string; // the Hangar backup being installed
  previous: string; // restore/previous-<time>
  saved: string[]; // the files of the previous generation that existed (relative to HANGAR_HOME)
  // Every file the install may write (relative to HANGAR_HOME): a rollback
  // removes those that are not in `saved` (they did not exist before).
  replaced?: string[];
  // Whether restore/servers (an earlier restore's env files waiting for
  // joined servers) existed: it is put aside and back, never removed.
  servers?: boolean;
};

const readJournal = (): Journal | null => {
  try {
    return JSON.parse(readFileSync(JOURNAL, 'utf8')) as Journal;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`restore/install.json is damaged (${(e as Error).message}); put back ${W}/previous-* by hand`);
  }
};

/** Written in full and on disk before it replaces `file` (a crash leaves the old or the new one). */
async function writeDurable(file: string, text: string, mode = 0o600) {
  const tmp = `${file}.tmp-${process.pid}`;
  const fh = await fs.open(tmp, 'w', mode);
  try {
    await fh.writeFile(text);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmp, file);
}

/** `src` copied over `dst` in one rename, synced first (dst is never half written). */
async function putDurable(src: string, dst: string, mode: number, owner?: number) {
  const tmp = `${dst}.tmp-${process.pid}`;
  await fs.rm(tmp, { force: true });
  await fs.copyFile(src, tmp);
  const fh = await fs.open(tmp, 'r+');
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.chmod(tmp, mode);
  if (owner !== undefined) await own(tmp, owner);
  await fs.rename(tmp, dst);
}

const rel = (p: string) => path.relative(HANGAR_HOME, p);
// The core runs as uid 1000; the agent (root) hands it its files. Not as
// root (tests), files stay with whoever runs this.
const own = (file: string, uid: number) => (process.getuid?.() === 0 ? fs.chown(file, uid, uid) : Promise.resolve());

// 1. Everything the install replaces, copied aside before anything is
// touched: the registry with its WAL, the key files, the storage settings,
// and the env files and code of apps the backup brings back.
async function savePrevious(rehearsal: boolean): Promise<Journal> {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  let previous = '';
  const saved: string[] = [];
  const replaced: string[] = [];
  let servers: boolean;
  let staged: { at?: string | null } = {};
  let from = '';
  try {
    // What is being installed, for --resume to report and keep.
    if (await isFile(STAGED_PLAN)) staged = JSON.parse(await fs.readFile(STAGED_PLAN, 'utf8'));
    if (await isFile(STAGED_FROM)) from = (await fs.readFile(STAGED_FROM, 'utf8')).trim();
    // A folder of its own (0700): never one an earlier install left.
    previous = await fs.mkdtemp(path.join(W, `previous-${stamp}-`));
    const keep = async (file: string) => {
      replaced.push(rel(file));
      if (!(await isFile(file))) return;
      const to = path.join(previous, rel(file));
      await fs.mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
      await fs.copyFile(file, to);
      saved.push(rel(file));
    };
    for (const f of DATA_FILES) await keep(path.join(DATA, f));
    await keep(path.join(HANGAR_HOME, 'config', 'backup.env'));
    for (const a of await stagedApps()) await keep(path.join(HANGAR_HOME, 'apps', a, 'env'));
    servers = await isDir(path.join(W, 'servers'));
    await run('sync', [], { timeoutMs: 120_000 });
  } catch (e) {
    if (previous) await fs.rm(previous, { recursive: true, force: true });
    throw new Error(
      `could not save the current registry before replacing it; nothing was changed: ${(e as Error).message}`,
    );
  }
  const j: Journal = {
    since: new Date().toISOString(),
    phase: 'installing',
    rehearsal,
    at: staged.at ?? null,
    from,
    previous,
    saved,
    replaced,
    servers,
  };
  await writeDurable(JOURNAL, JSON.stringify(j, null, 2));
  await writeDurable(GUARD, `restore-all is installing; see ${JOURNAL}\n`, 0o644);
  return j;
}

// 2. The new registry, prepared and checked next to the live one (same
// disk), from the staged copy every time (an interrupted install prepares
// it again).
async function prepareRegistry(rehearsal: boolean): Promise<string> {
  const next = path.join(DATA, 'hangar.db.restore');
  for (const f of ['', '-wal', '-shm', '-journal']) await fs.rm(`${next}${f}`, { force: true });
  await fs.copyFile(path.join(STAGED, 'data', 'registry-backup.db'), next);
  const from = (await isFile(STAGED_FROM)) ? (await fs.readFile(STAGED_FROM, 'utf8')).trim() : '';
  let staged: { at?: string | null; plan?: unknown } = {};
  if (await isFile(STAGED_PLAN)) staged = JSON.parse(await fs.readFile(STAGED_PLAN, 'utf8'));
  const db = new DatabaseSync(next);
  try {
    // Only what lived on this (main) server: joined servers keep theirs.
    const main = (t: string) => (hasServerId(db, t) ? ' WHERE server_id IS NULL' : '');
    const and = (t: string) => (hasServerId(db, t) ? ' AND server_id IS NULL' : '');
    // Stopped before the disaster: stopped again once restored (server backups/dr.ts).
    const stoppedOf = (t: string) =>
      (
        db.prepare(`SELECT slug FROM ${t} WHERE status = 'stopped'${and(t)} ORDER BY slug`).all() as { slug: string }[]
      ).map((r) => r.slug);
    const stopped = { projects: stoppedOf('projects'), services: stoppedOf('services') };
    const msg = 'Disaster recovery: coming back from its backup';
    db.prepare(`UPDATE projects SET status = 'restoring', status_message = ?${main('projects')}`).run(msg);
    db.prepare(`UPDATE services SET status = 'restoring', status_message = ?${main('services')}`).run(msg);
    // The core's first start must leave these "restoring" rows to dr apply
    // (server system/recover.ts); dr apply removes the marker when it is done.
    db.prepare(
      `INSERT INTO kv (key, value) VALUES ('restore_all', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(JSON.stringify({ since: new Date().toISOString(), from, at: staged.at ?? null, plan: staged.plan, stopped }));
    // The registry was copied while its own backup was running: that is
    // the backup being restored, and it finished.
    if (from)
      db.prepare(
        `UPDATE backups SET status = 'ok', prefix = ?, finished_at = coalesce(finished_at, datetime('now')) WHERE project_slug = '_hangar' AND status = 'running'`,
      ).run(from);
    db.prepare(
      `UPDATE apps SET active_port = NULL, live_deployment_id = NULL, status = 'restoring'${main('apps')}`,
    ).run();
    // Old builds' images are not on this server.
    db.prepare(`UPDATE deployments SET status = 'cancelled' WHERE status IN ('queued', 'building', 'waiting')`).run();
    // Sessions and Studio tickets of the old server mean nothing here.
    db.prepare(`DELETE FROM sessions`).run();
    // A rehearsal: the copy must not act on the world until it is ended.
    if (rehearsal)
      db.prepare(
        `INSERT INTO kv (key, value) VALUES ('rehearsal', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(JSON.stringify({ since: new Date().toISOString() }));
    else db.prepare(`DELETE FROM kv WHERE key = 'rehearsal'`).run();
    // One file, nothing pending in a WAL, and sound.
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const ok = (db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
    if (ok !== 'ok') throw new Error(`the restored registry is damaged: ${ok}`);
  } finally {
    db.close();
  }
  for (const f of ['-wal', '-shm']) await fs.rm(`${next}${f}`, { force: true });
  const fh = await fs.open(next, 'r+');
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
  await own(next, 1000);
  await fs.chmod(next, 0o644);
  return next;
}

async function install(rehearsalArg: boolean) {
  // An interrupted install is finished with what it started with.
  let j = readJournal();
  if (j?.phase === 'rolling-back')
    throw new Error('a rollback of this install was interrupted; finish it: ./hangar restore-all --rollback');
  if (j?.phase === 'installed') {
    // All in place: what may be left is the guard (a crash between the
    // journal's "installed" and its removal). Removing it again is harmless.
    await fs.rm(GUARD, { force: true });
    console.log(`installed already (what it replaced is kept in ${j.previous}); the core may start`);
    return;
  }
  if (!(await isFile(path.join(STAGED, 'data', 'registry-backup.db'))) || !(await isFile(STAGED_TARGET)))
    throw new Error('nothing staged; run stage first');
  await fs.mkdir(DATA, { recursive: true });
  await fs.mkdir(path.join(HANGAR_HOME, 'config'), { recursive: true, mode: 0o700 });
  if (j) console.error(`restore-all: finishing the install interrupted at ${j.since}`);
  else j = await savePrevious(rehearsalArg);
  const rehearsal = j.rehearsal;

  const next = await prepareRegistry(rehearsal);
  // 3. In place, each file with one rename; the registry last (it is what
  // the core reads first), its old WAL removed just before (it is saved).
  await putDurable(STAGED_TARGET, path.join(HANGAR_HOME, 'config', 'backup.env'), 0o600);
  for (const f of KEY_FILES)
    if (await isFile(path.join(STAGED, 'data', f)))
      await putDurable(path.join(STAGED, 'data', f), path.join(DATA, f), 0o600, 1000);
  for (const f of ['hangar.db-wal', 'hangar.db-shm']) await fs.rm(path.join(DATA, f), { force: true });
  await fs.rename(next, path.join(DATA, 'hangar.db'));
  if (await isFile(path.join(STAGED, 'hangar.env')))
    await fs.copyFile(path.join(STAGED, 'hangar.env'), path.join(HANGAR_HOME, 'hangar.env.from-backup'));
  for (const a of await stagedApps()) {
    const src = path.join(STAGED, 'apps', a, 'env');
    if (!(await isFile(src))) continue;
    await fs.mkdir(path.join(HANGAR_HOME, 'apps', a), { recursive: true, mode: 0o700 });
    await putDurable(src, path.join(HANGAR_HOME, 'apps', a, 'env'), 0o600);
  }
  // Upload apps' code (Git apps are cloned again by their deploy). Code
  // already here goes into the saved generation (a rename, not a copy).
  for (const a of await stagedApps()) {
    const src = path.join(STAGED, 'apps', a, 'source');
    if (!(await isDir(src))) continue;
    const dst = path.join(HANGAR_HOME, 'apps', a, 'source');
    await fs.mkdir(path.join(HANGAR_HOME, 'apps', a), { recursive: true, mode: 0o700 });
    const aside = path.join(j.previous, 'apps', a, 'source');
    if ((await isDir(dst)) && !(await isDir(aside))) {
      await fs.mkdir(path.dirname(aside), { recursive: true, mode: 0o700 });
      await fs.rename(dst, aside);
    }
    const tmp = `${dst}.restore`;
    await fs.rm(tmp, { recursive: true, force: true });
    await fs.cp(src, tmp, { recursive: true });
    // No links out of the source folder (as with an uploaded archive).
    await run('find', [tmp, '-type', 'l', '-delete'], { timeoutMs: 60_000 });
    await fs.rm(dst, { recursive: true, force: true });
    await fs.rename(tmp, dst);
  }
  // Services' .env files stay staged: the agent creates each service with
  // its old passwords (services/<slug>/.env must not exist before that).
  // Joined servers' env files wait for their server (the staged dir is
  // removed when restore-all ends).
  // An earlier restore's kept env files go into the saved generation
  // (a rename), not away.
  const kept = path.join(W, 'servers');
  if (await isDir(path.join(STAGED, 'servers'))) {
    const aside = path.join(j.previous, 'restore-servers');
    if (await isDir(kept)) {
      if (await isDir(aside)) await fs.rm(kept, { recursive: true, force: true });
      else await fs.rename(kept, aside);
    }
    await fs.rename(path.join(STAGED, 'servers'), kept);
    await fs.chmod(kept, 0o700);
  }
  await run('sync', [], { timeoutMs: 120_000 });
  // All in place: the core may start (the guard goes), but the install is
  // not over until the core has started on the new registry (done): until
  // then --resume starts it again and --rollback puts back the old one.
  await writeDurable(JOURNAL, JSON.stringify({ ...j, phase: 'installed' }, null, 2));
  await fs.rm(GUARD, { force: true });
  console.log(`installed (what it replaced is kept in ${j.previous})`);
}

// The core started and answered on the new registry: the install is over
// (what it replaced stays in the saved generation, never removed by Hangar).
async function done() {
  const j = readJournal();
  if (!j) return;
  if (j.phase !== 'installed') throw new Error('the install is not finished; run restore-all --resume');
  await fs.rm(JOURNAL, { force: true });
  await fs.rm(STAGED_TARGET, { force: true });
}

// An interrupted install: what it saved goes back (files the old
// generation did not have are removed), and the install ends. Apps' code it
// put aside goes back too; code of apps the old registry did not have is
// left where it is.
async function rollback() {
  const j = readJournal();
  if (!j) throw new Error('no install to roll back (restore/install.json is not there)');
  if (j.phase === 'rolling-back' && !(await lstatOrNone(GUARD))) {
    // The guard goes only once everything is back: that rollback finished
    // and only its journal was left.
    await fs.rm(JOURNAL, { force: true });
    console.log(`rolled back: the registry from before restore-all is in place again (a copy stays in ${j.previous})`);
    return;
  }
  // Before the first change: the core must not start until every file of
  // the saved generation is back (it may have been removed once the install
  // was "installed"), and the journal says a rollback is under way (a
  // --resume would otherwise finish the install over a half-reverted one).
  await writeDurable(GUARD, `restore-all is rolling back; see ${JOURNAL}\n`, 0o644);
  if (j.phase !== 'rolling-back') await writeDurable(JOURNAL, JSON.stringify({ ...j, phase: 'rolling-back' }, null, 2));
  const back = async (relPath: string, mode: number, owner?: number) => {
    const file = path.join(HANGAR_HOME, relPath);
    if (j.saved.includes(relPath)) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await putDurable(path.join(j.previous, relPath), file, mode, owner);
    } else await fs.rm(file, { force: true });
  };
  // The registry with its own WAL: sidecars first, the database last.
  await back('data/hangar.db-wal', 0o644, 1000);
  await back('data/hangar.db-shm', 0o644, 1000);
  await back('data/hangar.db', 0o644, 1000);
  for (const f of KEY_FILES) await back(`data/${f}`, 0o600, 1000);
  await back('config/backup.env', 0o600);
  // Apps' env files: the saved ones back, those the install created (the
  // app had none before) removed. Older journals only know the saved ones.
  const appEnv = (x: string) => /^apps\/[^/]+\/env$/.test(x);
  for (const s of (j.replaced ?? j.saved).filter(appEnv)) await back(s, 0o600);
  // An earlier restore's kept env files for joined servers: back; the ones
  // this install brought removed if there were none before.
  const kept = path.join(W, 'servers');
  const aside = path.join(j.previous, 'restore-servers');
  if (await isDir(aside)) {
    await fs.rm(kept, { recursive: true, force: true });
    await fs.rename(aside, kept);
  } else if (j.servers === false) await fs.rm(kept, { recursive: true, force: true });
  for (const a of await readdirOrNone(path.join(j.previous, 'apps'))) {
    const aside = path.join(j.previous, 'apps', a, 'source');
    if (!SLUG_RE.test(a) || !(await isDir(aside))) continue;
    const dst = path.join(HANGAR_HOME, 'apps', a, 'source');
    await fs.rm(dst, { recursive: true, force: true });
    await fs.rename(aside, dst);
  }
  await fs.rm(path.join(DATA, 'hangar.db.restore'), { force: true });
  await run('sync', [], { timeoutMs: 120_000 });
  // The guard last but one: without it (and with this journal) the
  // rollback is known to be complete.
  await fs.rm(GUARD, { force: true });
  await fs.rm(JOURNAL, { force: true });
  console.log(`rolled back: the registry from before restore-all is in place again (a copy stays in ${j.previous})`);
}

const [cmd, ...args] = process.argv.slice(2);
const atIdx = args.indexOf('--at');
try {
  if (cmd === 'stage') await stage(args.includes('--force'), atIdx >= 0 ? args[atIdx + 1] : null);
  else if (cmd === 'install') await install(args.includes('--rehearsal'));
  else if (cmd === 'done') await done();
  else if (cmd === 'rollback') await rollback();
  // no | yes (files being replaced) | installed (waiting for the core to
  // start on it) | rollback (a rollback was cut off: only --rollback ends it)
  else if (cmd === 'pending') {
    const j = readJournal();
    console.log(!j ? 'no' : j.phase === 'installed' ? 'installed' : j.phase === 'rolling-back' ? 'rollback' : 'yes');
  }
  // What an unfinished install was started with: "<phase> <rehearsal 0|1> <at|-> <from|->".
  else if (cmd === 'journal') {
    const j = readJournal();
    if (!j) throw new Error('no install under way');
    console.log(`${j.phase ?? 'installing'} ${j.rehearsal ? 1 : 0} ${j.at || '-'} ${j.from || '-'}`);
  } else
    throw new Error(
      'usage: dr.ts stage [--force] [--at <date/time>] | install [--rehearsal] | done | rollback | pending | journal',
    );
} catch (e) {
  console.error(`restore-all: ${(e as Error).message}`);
  process.exit(1);
}
