// What Supabase Storage knows about a file on disk is not only its content:
// the type and the cache rule are kept as extended attributes of the file.
// Without them it is served as application/octet-stream, and a browser saves
// an image instead of showing it. Archives and copies made without them are
// put right from the database, which has both too.

import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { pipeTo, spawnLogged } from './backup.ts';
import { run, runOk, tail } from './exec.ts';
import { log } from './log.ts';
import { parseEnv } from './project-env.ts';
import { listProjects, projectDir } from './projects.ts';

/** For tar, both ways. An archive without them is no problem for it. */
export const WITH_ATTRIBUTES = ['--xattrs', '--xattrs-include=user.*'];

const CHECKED = '.hangar-storage-types';

/** Copies a project's Storage files, with their attributes (BusyBox's cp drops them). */
export async function copyStorageFiles(from: string, to: string) {
  await fs.rm(path.join(to, 'volumes/storage'), { recursive: true, force: true });
  await pipeTo(
    spawnLogged('tar', ['-C', path.join(from, 'volumes'), ...WITH_ATTRIBUTES, '-cf', '-', 'storage']),
    spawnLogged('tar', ['-C', path.join(to, 'volumes'), ...WITH_ATTRIBUTES, '-xf', '-']),
  ).done;
}

type Row = [bucket: string, name: string, version: string | null, type: string | null, cache: string | null];

/** Where Storage keeps an object; null for a name that would lead out of its folder. */
export function objectFile(root: string, [bucket, name, version]: Row): string | null {
  const file = path.join(root, bucket, name, version ?? '');
  return file.startsWith(`${root}/`) && !file.includes('\0') ? file.replace(/\/$/, '') : null;
}

/** One file for `setfattr --restore`. */
export function attributes(file: string, [, , , type, cache]: Row): string {
  const name = file.replace(/[\\\n\r]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`);
  const value = (key: string, v: string | null) =>
    v ? `user.supabase.${key}=0s${Buffer.from(v).toString('base64')}\n` : '';
  return `# file: ${name}\n${value('content-type', type)}${value('cache-control', cache)}\n`;
}

/** Gives the files back the type they were uploaded with. Its database has to run. */
export async function restoreFileTypes(dir: string): Promise<number> {
  const env = parseEnv(await fs.readFile(path.join(dir, '.env'), 'utf8'));
  const [bucket, tenant] = [env.get('GLOBAL_S3_BUCKET') || 'stub', env.get('STORAGE_TENANT_ID') || 'stub'];
  const root = path.join(dir, 'volumes/storage', bucket, tenant);
  if (!existsSync(root)) return 0;
  const psql = ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-XqtA'];
  const has = await run('docker', [...psql, '-c', `select to_regclass('storage.objects') is not null`], {
    cwd: dir,
    timeoutMs: 60_000,
  });
  if (has.code !== 0) throw new Error(tail(has.stderr, 3));
  if (has.stdout.trim() !== 't') return 0;
  const list = spawnLogged(
    'docker',
    [
      ...[...psql, '-v', 'ON_ERROR_STOP=1', '-v', 'FETCH_COUNT=5000', '-c'],
      // One line each, whatever the names contain.
      `select json_build_array(bucket_id, name, version, metadata->>'mimetype', metadata->>'cacheControl') from storage.objects where metadata->>'mimetype' is not null`,
    ],
    { cwd: dir },
  );
  list.child.stdin!.end();
  const set = spawnLogged('setfattr', ['-h', '--restore=-']);
  let n = 0;
  for await (const line of readline.createInterface({ input: list.child.stdout! })) {
    if (!line) continue;
    const row = JSON.parse(line) as Row;
    const file = objectFile(root, row);
    if (!file || !(await fs.lstat(file).catch(() => null))?.isFile()) continue;
    if (!set.child.stdin!.write(attributes(file, row)))
      await Promise.race([new Promise((ok) => set.child.stdin!.once('drain', ok)), set.done]);
    n++;
  }
  set.child.stdin!.end();
  await Promise.all([list.done, set.done]);
  await fs.writeFile(path.join(dir, CHECKED), '');
  return n;
}

/** Once for every project from before: restored or copied ones may have lost them. */
export async function checkFileTypes() {
  for (const slug of await listProjects()) {
    const dir = projectDir(slug);
    if (existsSync(path.join(dir, CHECKED))) continue;
    try {
      await runOk('docker', ['compose', 'exec', '-T', 'db', 'pg_isready', '-q', '-h', 'localhost'], {
        cwd: dir,
        timeoutMs: 30_000,
      });
    } catch {
      continue; // it does not run now: the next time
    }
    await restoreFileTypes(dir).then(
      (n) => n && log.info('projects', `${slug}: checked the types of ${n} Storage files`),
      (e: Error) => log.warn('projects', `${slug}: the types of its Storage files could not be checked: ${e.message}`),
    );
  }
}
