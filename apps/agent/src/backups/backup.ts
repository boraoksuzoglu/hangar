// Encrypted backups to S3-compatible storage (Cloudflare R2, S3, B2, MinIO…).
//
// Per project and run, under <slug>/<YYYY-MM-DD>/<HHMMSS>Z/:
//   db.dump.age       pg_dump -Fc of the "postgres" database
//   storage.tar.age   Storage files (file backend)
//   config.tar.age    .env + hangar.override.yml (keys, settings), Edge
//                     Functions (volumes/functions without Supabase's main
//                     router) and their secrets (functions.env)
//   counts.json.age   row counts per table, for verification (they name
//                     the schemas and tables, so they are encrypted too)
//   vault-key.age     Vault's root key (vault-key.ts): the secrets in the
//                     dump decrypt only with it
//   manifest.json     object names and sizes, timestamps, versions, the
//                     public key and whether Vault's key is in it (no
//                     secrets, no table names; not encrypted)
// Everything is encrypted on this machine with age to a public key; the
// private key is never on the server. Objects are only ever added: retention
// is the bucket's lifecycle rule and the bucket lock protects them.

import fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { run, runOk, tail, withLock } from '../lib/exec.ts';
import { SLUG_RE } from '../supabase/project-env.ts';
import { AgentError, HANGAR_HOME, projectDir, status } from '../supabase/projects.ts';
import { projectVersion } from '../supabase/upgrade.ts';
import { COUNT_SQL, parseCounts } from '../supabase/counts.ts';
import { VAULT_KEY_OBJECT, captureVaultKey } from '../supabase/vault-key.ts';
import { storageArchive } from '../supabase/storage-bucket.ts';
import { validateServers, withPrivateDir, writeServerEnvTree } from './env-files.ts';
import { countMailTemplates } from '../supabase/mail-templates.ts';
import { requireConfig } from './target.ts';
import { spawnLogged, upload, uploadPlain, REMOTE, rcloneEnv, withIdentity, download } from './bucket.ts';
import { TEMPLATES, listBackups } from './common.ts';
export {
  REMOTE,
  rcloneEnv,
  spawnLogged,
  link,
  pipeTo,
  spawnToFile,
  upload,
  uploadPlain,
  type ListedObject,
  listObjects,
  withIdentity,
  download,
  STAGING,
  withStaging,
  sweepStaging,
  stageObject,
  feed,
  readSmall,
} from './bucket.ts';
export {
  type S3,
  backupConfig,
  backupConfigFile,
  writeBackupConfigFile,
  backupTarget,
  testBackupTarget,
  setBackupTarget,
  backupStatus,
  requireConfig,
} from './target.ts';
export { listBackups, backupCounts } from './common.ts';
export { type RestoreInput, declaredVaultKey, restoreProject } from './restore.ts';

export function stamp(d = new Date()) {
  const iso = d.toISOString();
  return `${iso.slice(0, 10)}/${iso.slice(11, 19).replace(/:/g, '')}Z`;
}

async function dbRunning(slug: string) {
  return (await status(slug)).services.some((s) => s.service === 'db' && s.state === 'running');
}

export async function backupProject(slug: string) {
  const { s3, recipient } = requireConfig();
  const dir = projectDir(slug);
  if (!existsSync(path.join(dir, '.env'))) throw new AgentError(404, `project ${slug} not found`);
  return withLock(slug, async () => {
    const prefix = `${slug}/${stamp()}`;
    const started = Date.now();
    let startedDb = false;
    if (!(await dbRunning(slug))) {
      await runOk('docker', ['compose', 'up', '-d', '--wait', 'db'], { cwd: dir, timeoutMs: 300_000 });
      startedDb = true;
    }
    try {
      const objects: Record<string, number> = {};
      // Vault's root key lives outside the database (vault-key.ts); without
      // it the restored secrets cannot be decrypted. Read first: a key that
      // cannot be read while Vault holds secrets fails the backup before
      // anything is uploaded. A project whose image has no such key has
      // nothing to carry.
      const vaultKey = await captureVaultKey(dir);
      // Row counts, for checking the backup later (verify.ts).
      const cnt = await run(
        'docker',
        ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-tAc', COUNT_SQL],
        { cwd: dir, timeoutMs: 600_000 },
      );
      const counts = cnt.code === 0 ? parseCounts(cnt.stdout.trim() || '{}') : null;
      // They name every schema and table and how many rows it has: encrypted
      // like the data, never in the plain manifest.
      if (counts) {
        const c = spawnLogged('cat', []);
        c.child.stdin!.end(JSON.stringify(counts));
        objects['counts.json.age'] = await upload(s3, recipient, `${prefix}/counts.json.age`, {
          stdout: c.child.stdout!,
          done: c.done,
        });
      }
      const dump = spawnLogged(
        'docker',
        ['compose', 'exec', '-T', 'db', 'pg_dump', '-U', 'supabase_admin', '-d', 'postgres', '-Fc'],
        { cwd: dir },
      );
      dump.child.stdin!.end();
      objects['db.dump.age'] = await upload(s3, recipient, `${prefix}/db.dump.age`, {
        stdout: dump.child.stdout!,
        done: dump.done,
      });

      // Roles are cluster-wide, so pg_dump does not include them (custom roles
      // made by the user). No passwords: the restored project sets its own.
      const roles = spawnLogged(
        'docker',
        ['compose', 'exec', '-T', 'db', 'pg_dumpall', '-U', 'supabase_admin', '--roles-only', '--no-role-passwords'],
        { cwd: dir },
      );
      roles.child.stdin!.end();
      objects['roles.sql.age'] = await upload(s3, recipient, `${prefix}/roles.sql.age`, {
        stdout: roles.child.stdout!,
        done: roles.done,
      });

      if (vaultKey) {
        const k = spawnLogged('cat', []);
        k.child.stdin!.end(vaultKey);
        objects[VAULT_KEY_OBJECT] = await upload(s3, recipient, `${prefix}/${VAULT_KEY_OBJECT}`, {
          stdout: k.child.stdout!,
          done: k.done,
        });
      }

      const storage = await storageArchive(dir);
      objects['storage.tar.age'] = await upload(s3, recipient, `${prefix}/storage.tar.age`, storage);

      const configFiles = [
        '.env',
        'hangar.override.yml',
        ...(existsSync(path.join(dir, 'functions.env')) ? ['functions.env'] : []),
        ...(existsSync(path.join(dir, 'volumes/functions')) ? ['volumes/functions'] : []),
        ...(existsSync(path.join(dir, 'mail-templates')) ? ['mail-templates'] : []),
      ];
      const config = spawnLogged('tar', ['-C', dir, '--exclude=volumes/functions/main', '-cf', '-', ...configFiles]);
      config.child.stdin!.end();
      objects['config.tar.age'] = await upload(s3, recipient, `${prefix}/config.tar.age`, {
        stdout: config.child.stdout!,
        done: config.done,
      });

      const manifest = {
        format: 1,
        slug,
        prefix,
        createdAt: new Date(started).toISOString(),
        durationMs: Date.now() - started,
        objects,
        // Restore and verification hold the backup to this (vaultKeyDeclared).
        vaultKey: vaultKey !== null,
        mailTemplates: await countMailTemplates(dir),
        // In the database, but not in the project's bucket.
        ...(storage.missing.n ? { storageMissing: storage.missing.n } : {}),
        encryption: { tool: 'age', recipient },
        supabase: { ...supabaseVersionInfo(), project: await projectVersion(slug).catch(() => null) },
      };
      await uploadPlain(s3, `${prefix}/manifest.json`, JSON.stringify(manifest, null, 2));
      return manifest;
    } finally {
      if (startedDb) await run('docker', ['compose', 'stop', 'db'], { cwd: dir, timeoutMs: 120_000 });
    }
  });
}

function supabaseVersionInfo() {
  try {
    const y = readFileSync(path.join(TEMPLATES, '..', 'supabase-versions.yaml'), 'utf8');
    return { upstreamCommit: /commit:\s*(\S+)/.exec(y)?.[1] ?? null };
  } catch {
    return { upstreamCommit: null };
  }
}

// Hangar's own state, for rebuilding a server: the registry copy made by
// the core, the files next to it (GitHub App, notifications, the key of the
// 2FA secrets), hangar.env, every app's env (and an upload app's source) and
// every service's .env. Apps and
// services on joined servers keep their env files there: the core collects
// them over its connections and passes them in (`servers`); they go into the
// same tarball under servers/<name>/ (laid out in a private temp dir for
// tar, removed right after). Their upload apps' code is not passed through:
// each joined server uploads it itself under this backup's prefix
// (apps/source-backup.ts), so the core picks the prefix (`prefix`) before asking
// them, and `sources` names what they uploaded (for the manifest).
// While failover has the core run on another server, `fetch`: the registry
// copy comes from there; `registryOnly`: this is that server, and only the
// core's own files belong to it.
export async function backupHangar(
  input: { servers?: unknown; prefix?: unknown; sources?: unknown; fetch?: unknown; registryOnly?: unknown } = {},
) {
  if (input.fetch !== true) return backupRegistry(input);
  const copy = path.join(HANGAR_HOME, 'data/registry-backup.db');
  await (await import('../servers/node.ts')).fetchFromPanel('registry-backup.db', copy);
  return backupRegistry(input).finally(() => fs.rm(copy, { force: true }));
}

async function backupRegistry(input: {
  servers?: unknown;
  prefix?: unknown;
  sources?: unknown;
  registryOnly?: unknown;
}) {
  const own = input.registryOnly !== true;
  const { s3, recipient } = requireConfig();
  const servers = validateServers(input?.servers);
  if (
    input?.prefix !== undefined &&
    (typeof input.prefix !== 'string' || !/^_hangar\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/.test(input.prefix))
  )
    throw new AgentError(400, 'invalid prefix');
  const sources = validateSources(input?.sources);
  const prefix = typeof input?.prefix === 'string' ? input.prefix : `_hangar/${stamp()}`;
  const rel: string[] = [];
  const add = (p: string) => existsSync(path.join(HANGAR_HOME, p)) && rel.push(p);
  for (const f of [
    'data/registry-backup.db',
    'data/github-app.json',
    'data/notify.json',
    'data/secret.key',
    ...(own ? ['hangar.env'] : []),
  ])
    add(f);
  // Upload apps keep their only copy of the code here (apps/<slug>/source):
  // without it they could not be built again on a new server.
  const kept = (dir: string) => (own ? fs.readdir(path.join(HANGAR_HOME, dir)).catch(() => []) : []);
  for (const a of await kept('apps')) {
    add(`apps/${a}/env`);
    add(`apps/${a}/source`);
  }
  for (const sv of await kept('services')) add(`services/${sv}/.env`);
  if (!rel.includes('data/registry-backup.db'))
    throw new AgentError(400, 'the registry copy (data/registry-backup.db) is missing');
  return withPrivateDir(async (tmp) => {
    const extra = await writeServerEnvTree(tmp, servers);
    const tar = spawnLogged('tar', [
      '-C',
      HANGAR_HOME,
      '-cf',
      '-',
      ...rel,
      ...(extra.length ? ['-C', tmp, ...extra] : []),
    ]);
    tar.child.stdin!.end();
    const bytes = await upload(s3, recipient, `${prefix}/hangar.tar.age`, {
      stdout: tar.child.stdout!,
      done: tar.done,
    });
    const files = [...rel, ...extra];
    // Names only (no contents): which joined servers' files are in it.
    const perServer: Record<string, { apps: string[]; services: string[]; sources?: string[] }> = Object.fromEntries(
      servers.map((s) => [s.name, { apps: Object.keys(s.apps), services: Object.keys(s.services) }]),
    );
    for (const [name, slugs] of Object.entries(sources))
      perServer[name] = { ...(perServer[name] ?? { apps: [], services: [] }), sources: slugs };
    await uploadPlain(
      s3,
      `${prefix}/manifest.json`,
      JSON.stringify({ createdAt: new Date().toISOString(), files, servers: perServer }, null, 2),
    );
    return { prefix, bytes, files: files.length };
  });
}

// server name -> slugs of the apps whose code that server uploaded.
function validateSources(v: unknown): Record<string, string[]> {
  if (v === undefined) return {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new AgentError(400, 'sources: an object is expected');
  const out: Record<string, string[]> = {};
  for (const [name, slugs] of Object.entries(v as Record<string, unknown>)) {
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(name)) throw new AgentError(400, 'sources: invalid server name');
    if (!Array.isArray(slugs) || slugs.length > 1000 || slugs.some((x) => typeof x !== 'string' || !SLUG_RE.test(x)))
      throw new AgentError(400, 'sources: invalid slugs');
    out[name] = slugs as string[];
  }
  return out;
}

// Back up a file from $HANGAR_HOME (the registry copy made by the core).
export async function backupFile(relPath: string, name: string) {
  const { s3, recipient } = requireConfig();
  const file = path.resolve(HANGAR_HOME, relPath);
  if (!file.startsWith(path.join(HANGAR_HOME, 'data') + path.sep))
    throw new AgentError(400, 'only files under data/ can be backed up');
  if (!/^[a-z0-9._-]+$/.test(name)) throw new AgentError(400, 'invalid name');
  const prefix = `_hangar/${stamp()}`;
  const cat = spawnLogged('cat', [file]);
  cat.child.stdin!.end();
  const bytes = await upload(s3, recipient, `${prefix}/${name}.age`, { stdout: cat.child.stdout!, done: cat.done });
  return { prefix, bytes };
}

/**
 * Projects that have a folder of backups in the bucket (their slugs). For
 * restoring without the registry backup (server backups/backups.ts backupSources):
 * a new installation knows none of them.
 */
export async function listBackupSlugs(): Promise<{ slugs: string[] }> {
  const { s3 } = requireConfig();
  const r = await run('rclone', ['lsf', '--dirs-only', '--max-depth', '1', `${REMOTE}:${s3.bucket}`], {
    timeoutMs: 120_000,
    env: rcloneEnv(s3),
  });
  if (r.code !== 0) throw new AgentError(502, `cannot list the bucket: ${tail(r.stderr, 2)}`);
  const slugs = r.stdout
    .split('\n')
    .map((l) => l.trim().replace(/\/$/, ''))
    .filter((n) => SLUG_RE.test(n));
  return { slugs: [...new Set(slugs)].sort() };
}

// A joined server that is gone, rebuilt on a new machine (server backups/dr.ts
// rebuildServer): its apps' and services' env files from the newest registry
// backup that holds them (servers/<name>/…). Only that server's part is
// unpacked, into a private temp dir removed right after; the contents go
// back to the core in the answer and are never logged.
// `skip` ({after, upTo}, YYYY-MM-DD/HHMMSSZ): registry backups taken in that
// window are of a timeline a point-in-time restore-all abandoned: not used.
export async function serverEnvFromBackup(input: { identity?: unknown; server?: unknown; skip?: unknown }) {
  const { s3 } = requireConfig();
  const server =
    typeof input.server === 'string' && /^[a-z0-9][a-z0-9-]{0,30}$/.test(input.server) ? input.server : null;
  if (!server) throw new AgentError(400, 'invalid server name');
  const STAMP = /^\d{4}-\d{2}-\d{2}\/\d{6}Z$/;
  const sk = input.skip as { after?: unknown; upTo?: unknown } | undefined;
  if (sk !== undefined && !(sk && STAMP.test(String(sk.after)) && STAMP.test(String(sk.upTo))))
    throw new AgentError(400, 'invalid skip');
  const skipped = (prefix: string) => {
    const t = prefix.split('/').slice(-2).join('/');
    return !!sk && t > String(sk.after) && t <= String(sk.upTo);
  };
  const list = (await listBackups('_hangar')).backups
    .filter((b) => 'hangar.tar.age' in b.objects && !skipped(b.prefix))
    .slice(0, 5);
  if (!list.length) throw new AgentError(404, 'no Hangar backup (_hangar/…) in the bucket');
  return withIdentity(typeof input.identity === 'string' ? input.identity : '', async (idFile) => {
    for (const b of list) {
      const found = await withPrivateDir(async (dir) => {
        // tar fails when the server is not in this backup: that is "nothing here".
        await download(
          s3,
          idFile,
          `${b.prefix}/hangar.tar.age`,
          spawnLogged('tar', ['-C', dir, '-xf', '-', `servers/${server}`]),
          true,
        );
        const out = { apps: {} as Record<string, string>, services: {} as Record<string, string> };
        for (const kind of ['apps', 'services'] as const)
          for (const slug of await fs.readdir(path.join(dir, 'servers', server, kind)).catch(() => [] as string[])) {
            if (!SLUG_RE.test(slug)) continue;
            const text = await fs
              .readFile(path.join(dir, 'servers', server, kind, slug, kind === 'apps' ? 'env' : '.env'), 'utf8')
              .catch(() => null);
            if (text !== null) out[kind][slug] = text;
          }
        return Object.keys(out.apps).length + Object.keys(out.services).length ? out : null;
      });
      if (found) return { from: b.prefix, ...found };
    }
    return { from: null, apps: {}, services: {} };
  });
}
