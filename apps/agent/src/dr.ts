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
//       mode (server/rehearsal.ts): no notifications, scheduled backups,
//       DNS changes, uptime checks or update checks until it is ended.
//
// Joined servers: their projects, services and apps are not touched (the
// joined server usually survives and keeps running them; it reconnects to
// the restored panel by itself). The env files of their apps and services
// from the backup (servers/<name>/…) are kept in $HANGAR_HOME/restore/servers
// (0600) until that server connects: the core then puts back what it is
// missing (envfiles.ts) and the kept copies are removed. Their upload apps'
// code stays where it is: on the joined server, and in the bucket next to
// the registry backup (servers/<name>/apps/<slug>/source.tar.age), from
// where a lost joined server gets it back when it is rebuilt.

import fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { run } from './exec.ts';
import { parseEnv, SLUG_RE } from './project-env.ts';
import { HANGAR_HOME } from './projects.ts';
import { download, listBackups, listObjects, rcloneEnv, REMOTE, spawnLogged, withIdentity, type S3 } from './backup.ts';
import { listServiceBackups } from './services.ts';
import { sourceMarkers } from './drill-plan.ts';

const W = path.join(HANGAR_HOME, 'restore');
const STAGED = path.join(W, 'hangar');
const STAGED_TARGET = path.join(W, 'backup.env.staged');
const STAGED_FROM = path.join(STAGED, '.hangar-staged-from');
const AT_RE = /^\d{4}-\d{2}-\d{2}\/\d{6}Z$/;

// The backup a project or service comes back from: the newest complete one,
// at or before `at` when given (same rule as the core's dr.ts pickBackup).
const pickAt = <B extends { prefix: string; complete: boolean }>(list: B[], at: string | null) =>
  list.find((b) => b.complete && (!at || b.prefix.split('/').slice(-2).join('/') <= at)) ?? null;

// The staged tree comes out of a backup tarball: only real files and
// folders (no symlinks out of it) under names Hangar itself uses.
const isFile = async (p: string) => (await fs.lstat(p).catch(() => null))?.isFile() ?? false;
const isDir = async (p: string) => (await fs.lstat(p).catch(() => null))?.isDirectory() ?? false;
const stagedApps = async () =>
  (await fs.readdir(path.join(STAGED, 'apps')).catch(() => [] as string[])).filter((a) => SLUG_RE.test(a));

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
  const c = counts(reg);

  // Which backup each of them comes back from (none: missing).
  const plan = { projects: {} as Record<string, string | null>, services: {} as Record<string, string | null> };
  for (const p of c.projects.filter((x) => !c.joined.projects.includes(x)))
    plan.projects[p] = pickAt((await listBackups(p, s3)).backups, at)?.prefix ?? null;
  for (const sv of c.services.filter((x) => !c.joined.services.includes(x)))
    plan.services[sv] = pickAt((await listServiceBackups(sv, s3)).backups, at)?.prefix ?? null;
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
  // gets it back when it is rebuilt: server/dr.ts startRebuild).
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

async function install(rehearsal: boolean) {
  if (!(await isFile(path.join(STAGED, 'data', 'registry-backup.db'))) || !(await isFile(STAGED_TARGET)))
    throw new Error('nothing staged; run stage first');
  // The storage settings, now that the operator confirmed.
  await fs.mkdir(path.join(HANGAR_HOME, 'config'), { recursive: true, mode: 0o700 });
  await fs.copyFile(STAGED_TARGET, path.join(HANGAR_HOME, 'config', 'backup.env'));
  await fs.chmod(path.join(HANGAR_HOME, 'config', 'backup.env'), 0o600);
  await fs.rm(STAGED_TARGET, { force: true });
  const data = path.join(HANGAR_HOME, 'data');
  await fs.mkdir(data, { recursive: true });
  for (const f of ['hangar.db', 'hangar.db-wal', 'hangar.db-shm']) await fs.rm(path.join(data, f), { force: true });
  await fs.copyFile(path.join(STAGED, 'data', 'registry-backup.db'), path.join(data, 'hangar.db'));
  for (const f of ['github-app.json', 'notify.json', 'secret.key'])
    if (await isFile(path.join(STAGED, 'data', f))) await fs.copyFile(path.join(STAGED, 'data', f), path.join(data, f));
  for (const f of ['hangar.db', 'github-app.json', 'notify.json', 'secret.key']) {
    const p = path.join(data, f);
    if (!existsSync(p)) continue;
    await fs.chown(p, 1000, 1000);
    await fs.chmod(p, f === 'hangar.db' ? 0o644 : 0o600);
  }
  if (await isFile(path.join(STAGED, 'hangar.env')))
    await fs.copyFile(path.join(STAGED, 'hangar.env'), path.join(HANGAR_HOME, 'hangar.env.from-backup'));
  for (const a of await stagedApps()) {
    const src = path.join(STAGED, 'apps', a, 'env');
    if (!(await isFile(src))) continue;
    await fs.mkdir(path.join(HANGAR_HOME, 'apps', a), { recursive: true, mode: 0o700 });
    await fs.copyFile(src, path.join(HANGAR_HOME, 'apps', a, 'env'));
    await fs.chmod(path.join(HANGAR_HOME, 'apps', a, 'env'), 0o600);
  }
  // Upload apps' code (Git apps are cloned again by their deploy).
  for (const a of await stagedApps()) {
    const src = path.join(STAGED, 'apps', a, 'source');
    if (!(await isDir(src))) continue;
    await fs.mkdir(path.join(HANGAR_HOME, 'apps', a), { recursive: true, mode: 0o700 });
    await fs.rm(path.join(HANGAR_HOME, 'apps', a, 'source'), { recursive: true, force: true });
    await fs.cp(src, path.join(HANGAR_HOME, 'apps', a, 'source'), { recursive: true });
    // No links out of the source folder (as with an uploaded archive).
    await run('find', [path.join(HANGAR_HOME, 'apps', a, 'source'), '-type', 'l', '-delete'], { timeoutMs: 60_000 });
  }
  // Services' .env files stay staged: the agent creates each service with
  // its old passwords (services/<slug>/.env must not exist before that).
  // Joined servers' env files wait for their server (the staged dir is
  // removed when restore-all ends).
  const kept = path.join(W, 'servers');
  await fs.rm(kept, { recursive: true, force: true });
  if (existsSync(path.join(STAGED, 'servers'))) {
    await fs.rename(path.join(STAGED, 'servers'), kept);
    await fs.chmod(kept, 0o700);
  }

  const from = (await isFile(STAGED_FROM)) ? (await fs.readFile(STAGED_FROM, 'utf8')).trim() : '';
  const db = new DatabaseSync(path.join(data, 'hangar.db'));
  try {
    // Only what lived on this (main) server: joined servers keep theirs.
    const main = (t: string) => (hasServerId(db, t) ? ' WHERE server_id IS NULL' : '');
    const msg = 'Disaster recovery: coming back from its backup';
    db.prepare(`UPDATE projects SET status = 'restoring', status_message = ?${main('projects')}`).run(msg);
    db.prepare(`UPDATE services SET status = 'restoring', status_message = ?${main('services')}`).run(msg);
    // The core's first start must leave these "restoring" rows to dr apply
    // (server/recover.ts); dr apply removes the marker when it is done.
    db.prepare(
      `INSERT INTO kv (key, value) VALUES ('restore_all', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(JSON.stringify({ since: new Date().toISOString(), from }));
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
    db.prepare(`UPDATE deployments SET status = 'cancelled' WHERE status IN ('queued', 'building')`).run();
    // Sessions and Studio tickets of the old server mean nothing here.
    db.prepare(`DELETE FROM sessions`).run();
    // A rehearsal: the copy must not act on the world until it is ended.
    if (rehearsal)
      db.prepare(
        `INSERT INTO kv (key, value) VALUES ('rehearsal', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(JSON.stringify({ since: new Date().toISOString() }));
    else db.prepare(`DELETE FROM kv WHERE key = 'rehearsal'`).run();
  } finally {
    db.close();
  }
  await fs.chown(path.join(data, 'hangar.db'), 1000, 1000);
  console.log('installed');
}

const [cmd, ...args] = process.argv.slice(2);
const atIdx = args.indexOf('--at');
try {
  if (cmd === 'stage') await stage(args.includes('--force'), atIdx >= 0 ? args[atIdx + 1] : null);
  else if (cmd === 'install') await install(args.includes('--rehearsal'));
  else throw new Error('usage: dr.ts stage [--force] [--at <date/time>] | install [--rehearsal]');
} catch (e) {
  console.error(`restore-all: ${(e as Error).message}`);
  process.exit(1);
}
