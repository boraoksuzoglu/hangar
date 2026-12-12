// Uploaded code of upload apps (no Git repo) on a joined server, for
// disaster recovery. On the main server it is in the registry tarball
// (backup.ts backupHangar); a joined server's code is not sent over the
// panel connection (it can be up to 150 MB per app): this server's agent
// encrypts and uploads it itself, with the same storage settings and public
// key the panel copies to it, next to the registry backup it belongs to:
//
//   _hangar/<YYYY-MM-DD>/<HHMMSS>Z/servers/<server>/apps/<slug>/source.tar.age
//
// - backupAppSources: the core asks during the registry backup (before the
//   main agent writes hangar.tar.age under the same prefix).
// - serverSourcesFromBackup (main server): for a lost joined server, where
//   the uploaded code of each of its apps is in the bucket (newest first).
// - restoreAppSources (the rebuilt joined server): downloads, decrypts and
//   unpacks the newest copy that opens into apps/<slug>/source before the
//   apps are deployed again. Never overwrites code that is there.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { run, tail, withLock } from './exec.ts';
import { AgentError } from './projects.ts';
import {
  backupConfig,
  download,
  rcloneEnv,
  REMOTE,
  requireConfig,
  serverEnvFromBackup,
  spawnLogged,
  upload,
  withIdentity,
} from './backup.ts';
import { appSourceKeys, appSourceObject, isAppSourceKey, REGISTRY_PREFIX_RE } from './drill-plan.ts';
import { sourceDir } from './source.ts';

const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const SERVER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
// Uncompressed. Uploads are capped at 150 MB (source.ts); a source that grew
// past this some other way is left out of the backup with a warning rather
// than filling the bucket every night.
export const MAX_SOURCE_BACKUP = 300 * 1024 * 1024;

async function size(root: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  for (const e of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    files++;
    bytes += (await fs.stat(path.join(e.parentPath, e.name))).size;
  }
  return { files, bytes };
}

export type SourcesBackup = {
  uploaded: Record<string, number>;
  missing: string[];
  skipped: Record<string, number>;
  failed: Record<string, string>;
  limit: number;
};

/** Encrypts and uploads the code of the named upload apps under the registry backup's prefix. */
export async function backupAppSources(input: {
  apps?: unknown;
  prefix?: unknown;
  server?: unknown;
}): Promise<SourcesBackup> {
  const prefix = typeof input?.prefix === 'string' && REGISTRY_PREFIX_RE.test(input.prefix) ? input.prefix : null;
  if (!prefix) throw new AgentError(400, 'invalid registry backup prefix');
  const server = typeof input?.server === 'string' && SERVER_NAME_RE.test(input.server) ? input.server : null;
  if (!server) throw new AgentError(400, 'invalid server name');
  if (
    !Array.isArray(input.apps) ||
    input.apps.length > 1000 ||
    input.apps.some((s) => typeof s !== 'string' || !SLUG_RE.test(s))
  )
    throw new AgentError(400, 'apps: a list of slugs is expected');
  const { s3, recipient } = requireConfig();
  const out: SourcesBackup = { uploaded: {}, missing: [], skipped: {}, failed: {}, limit: MAX_SOURCE_BACKUP };
  for (const slug of [...new Set(input.apps as string[])]) {
    const root = sourceDir(slug);
    try {
      // The same lock as writing the code: never a half-replaced folder.
      await withLock(`src:${slug}`, async () => {
        const s = existsSync(root) ? await size(root) : { files: 0, bytes: 0 };
        if (!s.files) return void out.missing.push(slug);
        if (s.bytes > MAX_SOURCE_BACKUP) return void (out.skipped[slug] = s.bytes);
        const tar = spawnLogged('tar', ['-czf', '-', '-C', root, '.']);
        tar.child.stdin!.end();
        out.uploaded[slug] = await upload(s3, recipient, `${prefix}/${appSourceObject(server, slug)}`, {
          stdout: tar.child.stdout!,
          done: tar.done,
        });
      });
    } catch (e) {
      out.failed[slug] = (e as Error).message.slice(0, 300);
    }
  }
  return out;
}

/** Main server: the uploaded code of each app of a joined server in the registry backups (keys, newest first). */
export async function serverSourcesFromBackup(server: string): Promise<Record<string, string[]>> {
  const { s3 } = requireConfig();
  if (!SERVER_NAME_RE.test(server)) throw new AgentError(400, 'invalid server name');
  const r = await run('rclone', ['lsjson', '--recursive', '--files-only', `${REMOTE}:${s3.bucket}/_hangar`], {
    timeoutMs: 120_000,
    env: rcloneEnv(s3),
  });
  if (r.code !== 0) {
    if (/directory not found|not found/i.test(r.stderr)) return {};
    throw new AgentError(502, `listing failed: ${tail(r.stderr)}`);
  }
  return appSourceKeys(
    (JSON.parse(r.stdout || '[]') as { Path: string }[]).map((o) => o.Path),
    server,
  );
}

/** The env files (backup.ts) and the uploaded code of a lost joined server, in one answer. */
export async function serverRestoreFromBackup(input: { identity?: unknown; server?: unknown }) {
  const env = await serverEnvFromBackup(input);
  return { ...env, sources: await serverSourcesFromBackup(String(input.server)) };
}

export type SourcesRestore = { written: Record<string, string>; present: string[]; failed: Record<string, string> };

/**
 * The rebuilt joined server: puts back the code of its upload apps
 * (slug -> keys, newest first, from serverSourcesFromBackup; a single key is
 * taken too). An older copy is tried when the newer one does not open.
 * `written` says which key each app came from.
 */
export async function restoreAppSources(input: { identity?: unknown; sources?: unknown }): Promise<SourcesRestore> {
  const v = input?.sources;
  if (!v || typeof v !== 'object' || Array.isArray(v))
    throw new AgentError(400, 'sources: an object of slug -> keys is expected');
  const sources: [string, string[]][] = [];
  for (const [slug, raw] of Object.entries(v as Record<string, unknown>)) {
    const keys = typeof raw === 'string' ? [raw] : raw;
    if (
      !SLUG_RE.test(slug) ||
      !Array.isArray(keys) ||
      !keys.length ||
      keys.length > 10 ||
      keys.some((k) => typeof k !== 'string' || !isAppSourceKey(k, slug))
    )
      throw new AgentError(400, `sources: invalid entry for ${slug.slice(0, 40)}`);
    sources.push([slug, keys as string[]]);
  }
  const { s3 } = backupConfig();
  if (!s3) throw new AgentError(400, 'backup storage is not configured ($HANGAR_HOME/config/backup.env)');
  const out: SourcesRestore = { written: {}, present: [], failed: {} };
  await withIdentity(typeof input.identity === 'string' ? input.identity : '', async (idFile) => {
    for (const [slug, keys] of sources) {
      const root = sourceDir(slug);
      const tmp = `${root}.restore`;
      await withLock(`src:${slug}`, async () => {
        if (existsSync(root)) return void out.present.push(slug);
        const errors: string[] = [];
        for (const key of keys) {
          try {
            await fs.rm(tmp, { recursive: true, force: true });
            await fs.mkdir(tmp, { recursive: true, mode: 0o700 });
            await download(
              s3,
              idFile,
              key,
              spawnLogged('tar', ['-xzf', '-', '-C', tmp, '--no-same-owner', '--no-same-permissions']),
            );
            // No links out of the source folder (as with an uploaded archive).
            await run('find', [tmp, '-type', 'l', '-delete'], { timeoutMs: 60_000 });
            await fs.rename(tmp, root);
            out.written[slug] = key;
            return;
          } catch (e) {
            errors.push(`${key.split('/').slice(1, 3).join('/')}: ${(e as Error).message.slice(0, 200)}`);
          } finally {
            await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
          }
        }
        out.failed[slug] = errors.join('; ').slice(0, 600);
      });
    }
  });
  return out;
}
