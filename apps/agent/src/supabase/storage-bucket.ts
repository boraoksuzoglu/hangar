// Where a project's Supabase Storage keeps its files: on this server's disk
// (volumes/storage, the default) or in a bucket of the user's (Cloudflare R2,
// AWS S3 or compatible). In a bucket every project has a folder of its own
// with a random name, so projects can share one and no copy of a project ever
// writes to the files of the original.
//
// The database is the list of what there is: files are copied by it, in both
// directions, first while Storage runs and then what is left while it is
// stopped. What was there before stays: nothing is deleted here in a bucket,
// and the files on disk only when asked (dropDiskFiles).

import crypto from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { PassThrough, Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { backupConfig, spawnLogged, type S3 } from '../backups/backup.ts';
import { run, runOk, withLock } from '../lib/exec.ts';
import { log } from '../lib/log.ts';
import { parseEnv } from './project-env.ts';
import { AgentError, applyEnv, projectDir, readEnvFile, status } from './projects.ts';
import { signed } from '../lib/s3-sign.ts';
import {
  ATTRIBUTE,
  diskRoot,
  objectFile,
  ON_DISK,
  setAttributes,
  storageObjects,
  WITH_ATTRIBUTES,
  type Row,
} from './storage-files.ts';
import { directory, END, entryHeader, padding } from './storage-tar.ts';

export type Bucket = S3 & { folder: string };
type Meta = { type: string | null; cache: string | null; encoding: string | null };

const AT_ONCE = 8;
/** Long: a file also waits here while the backup it goes into is slow. */
const IDLE_MS = 5 * 60_000;

/** The bucket a project's files are in; null: on disk. */
export function bucketOf(env: Map<string, string>): Bucket | null {
  if (env.get('HANGAR_STORAGE_BACKEND') !== 's3') return null;
  const v = (k: string) => env.get(`HANGAR_STORAGE_${k}`) ?? '';
  return {
    endpoint: v('ENDPOINT'),
    region: v('REGION') || 'auto',
    bucket: v('BUCKET'),
    accessKeyId: v('ACCESS_KEY_ID'),
    secretAccessKey: v('SECRET_ACCESS_KEY'),
    folder: v('FOLDER'),
  };
}
const envOf = async (dir: string) => parseEnv(await fs.readFile(path.join(dir, '.env'), 'utf8'));
export const projectBucket = async (dir: string) => bucketOf(await envOf(dir));

const keyOf = (b: Bucket, [bucket, name, version]: Row) =>
  [b.folder, bucket, name, ...(version ? [version] : [])].join('/');

/** Not fetch(): that would unpack a file that is stored compressed. */
async function request(b: Bucket, method: string, key: string, headers: Record<string, string>, body?: Readable) {
  const r = signed(b, method, key, body ? null : '', headers);
  const url = new URL(r.url);
  return new Promise<http.IncomingMessage>((ok, no) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, { method, headers: r.headers }, ok);
    req.setTimeout(IDLE_MS, () => req.destroy(new Error('the bucket does not answer')));
    req.on('error', no);
    if (body) pipeline(body, req).catch(no);
    else req.end();
  });
}

/** Tries again what may be a passing fault. */
async function patiently<T>(work: () => Promise<T>): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await work();
    } catch (e) {
      if (i >= 4 || (e as { final?: boolean }).final) throw e;
      await new Promise((ok) => setTimeout(ok, 500 * 4 ** (i - 1)));
    }
  }
}

function refused(what: string, res: http.IncomingMessage) {
  res.resume();
  const s = res.statusCode ?? 0;
  // The body can name the bucket and the access key: only the status is told.
  return Object.assign(new Error(`the bucket answered HTTP ${s} (${what})`), {
    final: s >= 400 && s < 500 && s !== 408 && s !== 429,
  });
}

/** null: there is no such file. */
export const getObject = (b: Bucket, key: string) =>
  patiently(async () => {
    const res = await request(b, 'GET', key, {});
    if (res.statusCode === 404) {
      res.resume();
      return null;
    }
    const size = Number(res.headers['content-length']);
    if (res.statusCode !== 200) throw refused('read', res);
    if (!Number.isSafeInteger(size)) throw new Error('the bucket does not say how large a file is');
    const h = (k: string) => (res.headers[k] as string | undefined) ?? null;
    const meta: Meta = { type: h('content-type'), cache: h('cache-control'), encoding: h('content-encoding') };
    return { size, meta, body: res as Readable };
  });

/** `open` gives the content from its beginning, once for every try. */
export const putObject = (b: Bucket, key: string, size: number, meta: Meta, open: () => Readable) =>
  patiently(async () => {
    const headers: Record<string, string> = { 'content-length': String(size) };
    if (meta.type) headers['content-type'] = meta.type;
    if (meta.cache) headers['cache-control'] = meta.cache;
    if (meta.encoding) headers['content-encoding'] = meta.encoding;
    const res = await request(b, 'PUT', key, headers, open());
    if (res.statusCode !== 200) throw refused('write', res);
    res.resume();
  });

async function remove(b: Bucket, key: string) {
  const res = await request(b, 'DELETE', key, {});
  if (res.statusCode !== 204 && res.statusCode !== 200) throw refused('delete', res);
  res.resume();
}

/** Writes, reads and deletes one small file: what Storage needs to do there. */
export async function tryBucket(b: Bucket) {
  const key = `${b.folder}/hangar-test`;
  const text = 'Hangar checks whether it can use this bucket.';
  await putObject(b, key, text.length, { type: 'text/x-hangar', cache: null, encoding: null }, () =>
    Readable.from([text]),
  );
  const got = await getObject(b, key);
  if (!got) throw new Error('a file that was just written is not there');
  let back = '';
  for await (const c of got.body) back += c;
  await remove(b, key);
  if (back !== text || got.meta.type !== 'text/x-hangar')
    throw new Error('a file does not come back as it was written');
}

/** Runs `work` for everything in `list`, a few at a time; the first error ends it. */
export async function several<T>(list: AsyncIterable<T>, work: (x: T) => Promise<void>, atOnce = AT_ONCE) {
  const running = new Set<Promise<void>>();
  let failed: { e: unknown } | null = null;
  try {
    for await (const x of list) {
      if (failed) break;
      const p: Promise<void> = work(x)
        .catch((e) => void (failed ??= { e }))
        .finally(() => running.delete(p));
      running.add(p);
      if (running.size >= atOnce) await Promise.race(running);
    }
  } finally {
    // Also when the list itself fails: nothing goes on behind the caller's back.
    await Promise.all(running);
  }
  if (failed) throw (failed as { e: unknown }).e;
}

/**
 * A project's Storage files as a tar archive, wherever they are; it unpacks
 * into <project>/volumes. For backups and copies. Its database has to run.
 * `list`: the project whose database names the files, for one in a bucket.
 * `missing` counts what the database names and the bucket does not have.
 */
export async function storageArchive(dir: string, list = dir) {
  const missing = { n: 0 };
  const env = await envOf(dir);
  const b = bucketOf(env);
  if (!b) {
    const tar = spawnLogged('tar', ['-C', path.join(dir, 'volumes'), ...WITH_ATTRIBUTES, '-cf', '-', 'storage']);
    tar.child.stdin!.end();
    return { stdout: tar.child.stdout as Readable, done: tar.done, missing };
  }
  const root = path.relative(path.join(dir, 'volumes'), diskRoot(dir, env));
  const out = new PassThrough();
  out.on('error', () => {});
  const write = async (x: Buffer) => {
    if (out.destroyed) throw new Error('the archive is not read any more');
    if (!out.write(x))
      await new Promise<void>((ok) => {
        const go = () => (out.off('drain', go), out.off('close', go), ok());
        out.on('drain', go).on('close', go);
      });
  };
  const done = (async () => {
    try {
      await write(directory('storage'));
      for await (const row of storageObjects(list)) {
        const name = objectFile(`/${root}`, row)?.slice(1);
        if (!name) continue;
        const got = await getObject(b, keyOf(b, row));
        if (!got) {
          missing.n++;
          continue;
        }
        const { type, cache, encoding } = got.meta;
        const attributes = Object.fromEntries(
          Object.entries({ 'content-type': type, 'cache-control': cache, 'content-encoding': encoding })
            .filter(([, v]) => v)
            .map(([k, v]) => [`${ATTRIBUTE}${k}`, v as string]),
        );
        await write(entryHeader({ name, size: got.size, attributes }));
        let n = 0;
        for await (const chunk of got.body) {
          n += chunk.length;
          await write(chunk);
        }
        // Too late to try again: this archive would be damaged from here on.
        if (n !== got.size) throw new Error('a file of the bucket was cut off');
        await write(padding(got.size));
      }
      await write(END);
      out.end();
    } catch (e) {
      // Ends like the output of a tar that failed: whoever reads it ends too.
      out.end();
      throw e;
    }
  })();
  done.catch(() => {}); // whoever uses it waits for it
  return { stdout: out as Readable, done, missing };
}

/** Copies a project's Storage files into another's folder: a copy always starts on disk. */
export async function copyStorageFiles(from: string, to: string, list = from) {
  await fs.rm(path.join(to, 'volumes/storage'), { recursive: true, force: true });
  const { stdout, done, missing } = await storageArchive(from, list);
  const tar = spawnLogged('tar', ['-C', path.join(to, 'volumes'), ...WITH_ATTRIBUTES, '-xf', '-']);
  await Promise.all([pipeline(stdout, tar.child.stdin as Writable), done, tar.done]);
  return missing.n;
}

export type StorageView = {
  backend: 'disk' | 'bucket';
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  folder: string;
  /** Files left on disk from before they were moved to a bucket, in bytes. */
  left: number;
};

export async function storageView(slug: string): Promise<StorageView> {
  const b = bucketOf(parseEnv(await readEnvFile(slug)));
  const du = b
    ? await run('du', ['-sk', path.join(projectDir(slug), 'volumes/storage')], { timeoutMs: 120_000 })
    : null;
  const kb = Number(du?.stdout.split(/\s/)[0]) || 0;
  return {
    backend: b ? 'bucket' : 'disk',
    endpoint: b?.endpoint ?? '',
    region: b?.region ?? '',
    bucket: b?.bucket ?? '',
    accessKeyId: b ? `…${b.accessKeyId.slice(-4)}` : '',
    folder: b?.folder ?? '',
    left: kb > 64 ? kb * 1024 : 0,
  };
}

export type BucketInput = {
  endpoint?: unknown;
  region?: unknown;
  bucket?: unknown;
  accessKeyId?: unknown;
  secretAccessKey?: unknown;
};

export function readBucket(slug: string, input: BucketInput): Bucket {
  const v = (k: keyof BucketInput) => (typeof input[k] === 'string' ? (input[k] as string).trim() : '');
  const b: Bucket = {
    endpoint: v('endpoint').replace(/\/+$/, ''),
    region: v('region') || 'auto',
    bucket: v('bucket'),
    accessKeyId: v('accessKeyId'),
    secretAccessKey: v('secretAccessKey'),
    folder: `${slug}-${crypto.randomBytes(6).toString('hex')}`,
  };
  if (
    !/^https:\/\/[a-z0-9.-]+(:\d+)?(\/[\w./-]*)?$/i.test(b.endpoint) &&
    !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(b.endpoint)
  )
    throw new AgentError(400, 'endpoint must be an https URL');
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(b.bucket)) throw new AgentError(400, 'invalid bucket name');
  if (!/^[A-Za-z0-9-]{1,40}$/.test(b.region)) throw new AgentError(400, 'invalid region');
  for (const x of [b.accessKeyId, b.secretAccessKey])
    if (!/^[\w+/=.-]{8,256}$/.test(x)) throw new AgentError(400, 'access key and secret are required');
  // Old backups are deleted there by age, or cannot be deleted at all.
  const backups = backupConfig().s3;
  if (backups && backups.bucket === b.bucket && new URL(backups.endpoint).host === new URL(b.endpoint).host)
    throw new AgentError(409, 'this is the bucket of the backups', 'STORAGE_BACKUP_BUCKET');
  return b;
}

export async function checkBucket(slug: string, input: BucketInput) {
  const bucket = readBucket(slug, input);
  await tryBucket(bucket).catch((e: Error) => {
    throw new AgentError(400, `the bucket cannot be used: ${e.message}`, 'STORAGE_BUCKET_REFUSED', {
      detail: e.message,
    });
  });
  return { ok: true, bucket };
}

/** getfattr writes every byte of a name that is not plain ASCII as \\ooo. */
export const unescape = (name: string) =>
  Buffer.from(
    name
      .replace(/[^\0-\x7f]/gu, (c) => Buffer.from(c).toString('latin1'))
      .replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8))),
    'latin1',
  ).toString('utf8');

/** Files whose content is stored compressed; the database does not know that. */
async function encodings(root: string) {
  const out = new Map<string, string>();
  if (!existsSync(root)) return out;
  const r = await run(
    'getfattr',
    ['-R', '-P', '-h', '-d', '-e', 'text', '--absolute-names', '-m', `^${ATTRIBUTE}content-encoding$`, root],
    {
      timeoutMs: 3600_000,
    },
  );
  let file = '';
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('# file: ')) file = unescape(line.slice(8));
    const m = /^[\w.-]+="(.*)"$/.exec(line);
    if (m && file) out.set(file, m[1]);
  }
  return out;
}

/**
 * Moves a project's files into a bucket (`input`) or back to the disk (null).
 * Storage is only stopped for what came while the rest was copied. Until
 * everything is there nothing changes for the project.
 */
export async function moveStorage(slug: string, input: BucketInput | null) {
  const dir = projectDir(slug);
  return withLock(slug, async () => {
    const env = parseEnv(await readEnvFile(slug));
    const from = bucketOf(env);
    if (!from === !input) throw new AgentError(409, 'the files are already there', 'STORAGE_ALREADY_THERE');
    const to = input ? await checkBucket(slug, input).then((r) => r.bucket) : null;
    const all = (await status(slug)).services;
    // One that is just restarting takes uploads again in a moment.
    const services = all
      .filter((s) => ['storage', 'imgproxy'].includes(s.service) && !['exited', 'created', 'dead'].includes(s.state))
      .map((s) => s.service);
    if (!all.some((s) => s.service === 'db' && s.state === 'running'))
      throw new AgentError(409, 'the project is not running', 'STORAGE_NOT_RUNNING');

    const root = diskRoot(dir, env);
    if (from) {
      let need = 0;
      for await (const [, , , , , size] of storageObjects(dir)) need += size ?? 0;
      const st = await fs.statfs(dir);
      if (st.bavail * st.bsize < need * 1.1 + 2e9)
        throw new AgentError(409, 'not enough space on the disk of this server', 'STORAGE_NO_SPACE', {
          needed: (need / 1e9).toFixed(1),
          free: ((st.bavail * st.bsize) / 1e9).toFixed(1),
        });
      // From before, when they were on disk: a file with the same version is the same.
    }
    let packed = to ? await encodings(root) : new Map<string, string>();
    const copied = new Set<string>();
    const plain = new Map<string, string>(); // copied as not compressed
    let missing = 0;
    const copy = async (row: Row) => {
      const id = JSON.stringify(row.slice(0, 3));
      if (copied.has(id)) return;
      const file = objectFile(root, row);
      if (!file) return;
      if (to) {
        const st = await fs.lstat(file).catch(() => null);
        if (!st?.isFile()) return void missing++;
        const meta = { type: row[3], cache: row[4], encoding: packed.get(file) ?? null };
        await putObject(to, keyOf(to, row), st.size, meta, () => createReadStream(file));
        if (!meta.encoding) plain.set(file, id);
      } else {
        const ok = await patiently(async () => {
          const got = await getObject(from!, keyOf(from!, row));
          if (!got) return false;
          await fs.mkdir(path.dirname(file), { recursive: true });
          await pipeline(got.body, createWriteStream(`${file}.hangar-part`));
          if ((await fs.stat(`${file}.hangar-part`)).size !== got.size)
            throw new Error('a file of the bucket was cut off');
          await fs.rename(`${file}.hangar-part`, file);
          await setAttributes(file, got.meta);
          return true;
        });
        if (!ok) return void missing++;
      }
      copied.add(id);
    };
    await several(storageObjects(dir), copy);
    try {
      if (services.length) await runOk('docker', ['compose', 'stop', ...services], { cwd: dir, timeoutMs: 300_000 });
      missing = 0;
      if (to) {
        // Uploaded after the first look: some may be compressed.
        packed = await encodings(root);
        for (const file of packed.keys()) if (plain.has(file)) copied.delete(plain.get(file)!);
      }
      await several(storageObjects(dir), copy);
      await applyEnv(
        slug,
        to
          ? {
              HANGAR_STORAGE_BACKEND: 's3',
              HANGAR_STORAGE_ENDPOINT: to.endpoint,
              HANGAR_STORAGE_REGION: to.region,
              HANGAR_STORAGE_BUCKET: to.bucket,
              HANGAR_STORAGE_ACCESS_KEY_ID: to.accessKeyId,
              HANGAR_STORAGE_SECRET_ACCESS_KEY: to.secretAccessKey,
              HANGAR_STORAGE_FOLDER: to.folder,
            }
          : ON_DISK,
      );
    } catch (e) {
      if (services.length) await run('docker', ['compose', 'up', '-d', ...services], { cwd: dir, timeoutMs: 300_000 });
      throw e;
    }
    if (missing) log.warn('projects', `${slug}: ${missing} Storage files the database names were already missing`);
    return { ...(await storageView(slug)), copied: copied.size, missing };
  });
}

/** Frees the disk after the files went to a bucket. */
export async function dropDiskFiles(slug: string) {
  return withLock(slug, async () => {
    const env = parseEnv(await readEnvFile(slug));
    if (!bucketOf(env)) throw new AgentError(409, 'the files of this project are on this disk', 'STORAGE_ON_DISK');
    const root = path.join(projectDir(slug), 'volumes/storage');
    // The folder itself stays: it is mounted.
    for (const f of await fs.readdir(root).catch(() => [] as string[]))
      await fs.rm(path.join(root, f), { recursive: true, force: true });
    return storageView(slug);
  });
}
