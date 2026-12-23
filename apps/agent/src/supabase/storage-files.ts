// What Supabase Storage knows about a file on disk is not only its content:
// the type and the cache rule are kept as extended attributes of the file.
// Without them it is served as application/octet-stream, and a browser saves
// an image instead of showing it. Archives and copies made without them are
// put right from the database, which has both too.

import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { spawnLogged } from '../backups/backup.ts';
import { run, runOk, tail } from '../lib/exec.ts';
import { log } from '../lib/log.ts';
import { parseEnv } from './project-env.ts';
import { ownProjects, projectDir } from './projects.ts';

/** For tar, both ways. An archive without them is no problem for it. */
export const WITH_ATTRIBUTES = ['--xattrs', '--xattrs-include=user.*'];

export const ATTRIBUTE = 'user.supabase.';
/** The settings of a project with its files on disk. */
export const ON_DISK = {
  HANGAR_STORAGE_BACKEND: '',
  HANGAR_STORAGE_ENDPOINT: '',
  HANGAR_STORAGE_REGION: '',
  HANGAR_STORAGE_BUCKET: '',
  HANGAR_STORAGE_ACCESS_KEY_ID: '',
  HANGAR_STORAGE_SECRET_ACCESS_KEY: '',
  HANGAR_STORAGE_FOLDER: '',
};

const CHECKED = '.hangar-storage-types';

export type Row = [
  bucket: string,
  name: string,
  version: string | null,
  type: string | null,
  cache: string | null,
  size: number | null,
];

/** The folder on disk where Storage keeps this project's buckets. */
export const diskRoot = (dir: string, env: Map<string, string>) =>
  path.join(dir, 'volumes/storage', env.get('GLOBAL_S3_BUCKET') || 'stub', env.get('STORAGE_TENANT_ID') || 'stub');

/** Every file the database knows; read as it comes, however many there are. */
export async function* storageObjects(dir: string): AsyncGenerator<Row> {
  const psql = ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-XqtA'];
  const has = await run('docker', [...psql, '-c', `select to_regclass('storage.objects') is not null`], {
    cwd: dir,
    timeoutMs: 60_000,
  });
  if (has.code !== 0) throw new Error(tail(has.stderr, 3));
  if (has.stdout.trim() !== 't') return;
  const list = spawnLogged(
    'docker',
    [
      ...[...psql, '-v', 'ON_ERROR_STOP=1', '-v', 'FETCH_COUNT=5000', '-c'],
      // One line each, whatever the names contain.
      `select json_build_array(bucket_id, name, version, metadata->>'mimetype', metadata->>'cacheControl', (metadata->>'size')::bigint) from storage.objects`,
    ],
    { cwd: dir },
  );
  list.child.stdin!.end();
  try {
    for await (const line of readline.createInterface({ input: list.child.stdout! }))
      if (line) yield JSON.parse(line) as Row;
    await list.done;
  } finally {
    list.child.kill(); // left before the end
    list.done.catch(() => {});
  }
}

/** Where Storage keeps an object; null for a name that would lead out of its folder. */
export function objectFile(root: string, [bucket, name, version]: Row): string | null {
  const file = path.join(root, bucket, name, version ?? '');
  return file.startsWith(`${root}/`) && !file.includes('\0') ? file.replace(/\/$/, '') : null;
}

/** One file for `setfattr --restore`. */
export function attributes(
  file: string,
  { type, cache, encoding }: { type: string | null; cache: string | null; encoding?: string | null },
): string {
  const name = file.replace(/[\\\n\r]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`);
  const value = (key: string, v: string | null) =>
    v ? `${ATTRIBUTE}${key}=0s${Buffer.from(v).toString('base64')}\n` : '';
  return `# file: ${name}\n${value('content-type', type)}${value('cache-control', cache)}${value('content-encoding', encoding ?? null)}\n`;
}

export async function setAttributes(file: string, meta: Parameters<typeof attributes>[1]) {
  await runOk('setfattr', ['-h', '--restore=-'], { input: attributes(file, meta), timeoutMs: 30_000 });
}

/** Gives the files on disk back the type they were uploaded with. Its database has to run. */
export async function restoreFileTypes(dir: string): Promise<number> {
  const root = diskRoot(dir, parseEnv(await fs.readFile(path.join(dir, '.env'), 'utf8')));
  if (!existsSync(root)) return 0;
  const set = spawnLogged('setfattr', ['-h', '--restore=-']);
  set.done.catch(() => {}); // seen below
  let n = 0;
  try {
    for await (const row of storageObjects(dir)) {
      const file = row[3] ? objectFile(root, row) : null;
      if (!file || !(await fs.lstat(file).catch(() => null))?.isFile()) continue;
      if (!set.child.stdin!.write(attributes(file, { type: row[3], cache: row[4] })))
        await Promise.race([new Promise((ok) => set.child.stdin!.once('drain', ok)), set.done]);
      n++;
    }
  } finally {
    set.child.stdin!.end();
  }
  await set.done;
  await fs.writeFile(path.join(dir, CHECKED), '');
  return n;
}

/** Once for every project from before: restored or copied ones may have lost them. */
export async function checkFileTypes() {
  for (const slug of await ownProjects()) {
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
