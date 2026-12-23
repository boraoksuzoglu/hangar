// Reading and writing the bucket: encrypted streams, listings, staged objects.

import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { closeSync, constants as fsConstants, createReadStream, existsSync, openSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInterface } from 'node:readline';
import { run, tail } from '../lib/exec.ts';
import { AgentError, HANGAR_HOME } from '../supabase/projects.ts';
import { type S3 } from './target.ts';

export const REMOTE = 'hb';

// rclone takes its remote from the environment, so credentials never appear
// on a command line.
export function rcloneEnv(s3: S3): NodeJS.ProcessEnv {
  const p = `RCLONE_CONFIG_${REMOTE.toUpperCase()}_`;
  const cloudflare = /r2\.cloudflarestorage\.com/.test(s3.endpoint);
  return {
    PATH: process.env.PATH,
    HOME: os.tmpdir(),
    [`${p}TYPE`]: 's3',
    [`${p}PROVIDER`]: cloudflare ? 'Cloudflare' : 'Other',
    [`${p}ACCESS_KEY_ID`]: s3.accessKeyId,
    [`${p}SECRET_ACCESS_KEY`]: s3.secretAccessKey,
    [`${p}ENDPOINT`]: s3.endpoint,
    [`${p}REGION`]: s3.region,
    [`${p}NO_CHECK_BUCKET`]: 'true',
  };
}

function waitExit(
  child: ChildProcess,
  name: string,
  stderr: { s: string },
  exit: { code: number | null },
  okCodes: number[],
): Promise<void> {
  return new Promise((resolve, reject) => {
    child.on('error', (e) => reject(new Error(`${name}: ${e.message}`)));
    child.on('close', (code) => {
      exit.code = code;
      if (code !== null && okCodes.includes(code)) resolve();
      else reject(new Error(`${name} exited ${code}: ${tail(stderr.s, 4)}`));
    });
  });
}

// `stdout`: a file descriptor to write to instead of a pipe. `okCodes`: exit
// codes that count as success (default 0). `stderrMax`: how much of stderr
// is kept (`err.s`); the exit code is in `exit.code` once done.
export function spawnLogged(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; stdout?: number; okCodes?: number[]; stderrMax?: number } = {},
) {
  const child = spawn(cmd, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    stdio: ['pipe', opts.stdout ?? 'pipe', 'pipe'],
  });
  const err = { s: '' };
  const exit: { code: number | null } = { code: null };
  const max = opts.stderrMax ?? 20000;
  // A downstream process that exits early must not crash the agent (EPIPE).
  child.stdin!.on('error', () => {});
  child.stdout?.on('error', () => {});
  child.stderr!.on('data', (d) => {
    if (err.s.length < max) err.s += d;
  });
  const name = cmd === 'docker' ? `docker ${args.slice(0, 4).join(' ')}` : cmd;
  return { child, err, exit, done: waitExit(child, name, err, exit, opts.okCodes ?? [0]) };
}

type Spawned = ReturnType<typeof spawnLogged>;

/**
 * `out | to`, the way a shell does it: when `to` ends early, whoever writes
 * `out` has to end too. Node only stops reading `out` then, and its writer
 * waits forever once the pipe is full (a wrong backup key: age exits at once,
 * and the download of anything larger than the pipe hung). After an error of
 * `to` the writer is cut off; the returned function says whether that
 * happened (its broken pipe is not the cause then). After a good end the rest
 * is read and dropped.
 */
export function link(out: Readable, to: ChildProcess, through?: Transform): () => boolean {
  let cut = false;
  (through ? out.pipe(through) : out).pipe(to.stdin!);
  const ended = (ok: boolean) => {
    if (out.readableEnded || out.destroyed) return;
    out.unpipe();
    if (ok) return void out.resume();
    cut = true;
    out.destroy();
  };
  to.once('error', () => ended(false));
  to.once('exit', (code) => ended(code === 0));
  return () => cut;
}

// `a | b` without a shell: a's stdin is the sink's input, b's output goes
// wherever b's goes. Done when both are.
export function pipeTo(a: Spawned, b: Spawned): Spawned {
  link(a.child.stdout!, b.child);
  return { child: a.child, err: a.err, exit: b.exit, done: Promise.all([a.done, b.done]).then(() => {}) };
}

// `cmd > file` without a shell: a new file (never an existing one or a
// symlink), 0600. For a sink of download().
export function spawnToFile(cmd: string, args: string[], file: string): Spawned {
  const fd = openSync(
    file,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    return spawnLogged(cmd, args, { stdout: fd });
  } finally {
    closeSync(fd);
  }
}

// source -> age -r <recipient> -> rclone rcat <key>. Returns encrypted bytes.
export async function upload(
  s3: S3,
  recipient: string,
  key: string,
  source: { stdout: Readable; done: Promise<void> },
) {
  const age = spawnLogged('age', ['-r', recipient]);
  const rc = spawnLogged('rclone', ['rcat', `${REMOTE}:${s3.bucket}/${key}`], { env: rcloneEnv(s3) });
  let bytes = 0;
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      bytes += chunk.length;
      cb(null, chunk);
    },
  });
  link(source.stdout, age.child);
  link(age.child.stdout!, rc.child, counter);
  await Promise.all([source.done, age.done, rc.done]);
  return bytes;
}

export async function uploadPlain(s3: S3, key: string, text: string) {
  const r = await run('rclone', ['rcat', `${REMOTE}:${s3.bucket}/${key}`], {
    input: text,
    timeoutMs: 120_000,
    env: rcloneEnv(s3),
  });
  if (r.code !== 0) throw new Error(`upload ${key} failed: ${tail(r.stderr)}`);
}

export type ListedObject = { Path: string; Size: number; ModTime: string };

/**
 * `rclone lsjson --recursive --files-only` of <bucket>/<dir>, read line by
 * line as it comes (one object per line), so a large history is neither cut
 * off nor held twice in memory. null when the folder does not exist; any
 * other failure, or a line that is not an object, throws. `extra`: rclone
 * flags that keep what is not needed out of the listing (--max-depth,
 * --exclude).
 */
export async function listObjects(
  s3: S3,
  dir: string,
  extra: string[] = [],
  timeoutMs = 10 * 60_000,
): Promise<ListedObject[] | null> {
  const child = spawn('rclone', ['lsjson', '--recursive', '--files-only', ...extra, `${REMOTE}:${s3.bucket}/${dir}`], {
    env: rcloneEnv(s3),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => {
    if (stderr.length < 20000) stderr += d;
  });
  const timer = setTimeout(() => {
    stderr += `\n[timeout after ${timeoutMs} ms]`;
    child.kill('SIGTERM');
  }, timeoutMs);
  const out: ListedObject[] = [];
  let bad: string | null = null;
  const closed = new Promise<number | null>((resolve) => {
    child.on('error', (e) => {
      stderr += String(e);
      resolve(-1);
    });
    child.on('close', (code) => resolve(code));
  });
  try {
    for await (const raw of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      const line = raw.trim().replace(/,$/, '');
      if (!line || line === '[' || line === ']') continue;
      try {
        const v = JSON.parse(line) as ListedObject | ListedObject[];
        for (const o of Array.isArray(v) ? v : [v]) {
          if (!o || typeof o.Path !== 'string') throw new Error('no Path');
          out.push({ Path: o.Path, Size: Number(o.Size), ModTime: String(o.ModTime) });
        }
      } catch {
        bad ??= line.slice(0, 80);
      }
    }
  } finally {
    clearTimeout(timer);
  }
  const code = await closed;
  if (code !== 0) {
    if (/directory not found|not found/i.test(stderr)) return null;
    throw new AgentError(502, `listing failed: ${tail(stderr)}`);
  }
  if (bad) throw new AgentError(502, `listing failed: unexpected line ${JSON.stringify(bad)}`);
  return out;
}

export async function withIdentity<T>(identity: string, fn: (file: string) => Promise<T>): Promise<T> {
  const id = identity
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith('AGE-SECRET-KEY-1'));
  if (!id) throw new AgentError(400, 'the private key must contain a line starting with AGE-SECRET-KEY-1');
  const dir = existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir();
  const file = path.join(dir, `hangar-id-${crypto.randomBytes(8).toString('hex')}`);
  await fs.writeFile(file, id + '\n', { mode: 0o600 });
  try {
    return await fn(file);
  } finally {
    await fs.rm(file, { force: true });
  }
}

// rclone cat <key> | age -d -i <identity> | sink
// Returns false (instead of throwing) when only the sink failed and
// tolerateSink is set: pg_restore exits non-zero on harmless errors.
export async function download(
  s3: S3,
  idFile: string,
  key: string,
  sink: { child: ChildProcess; done: Promise<void> },
  tolerateSink = false,
) {
  const rc = spawnLogged('rclone', ['cat', `${REMOTE}:${s3.bucket}/${key}`], { env: rcloneEnv(s3) });
  const age = spawnLogged('age', ['-d', '-i', idFile]);
  rc.child.stdin!.end();
  const noAge = link(rc.child.stdout!, age.child);
  const noSink = link(age.child.stdout!, sink.child);
  const [a, b, c] = await Promise.allSettled([rc.done, age.done, sink.done]);
  // The one that failed, not those it cut off.
  if (a.status === 'rejected' && !noAge()) throw a.reason;
  if (b.status === 'rejected' && !noSink())
    throw new AgentError(400, `decryption failed (wrong private key?): ${(b.reason as Error).message}`);
  if (c.status === 'rejected') {
    if (!tolerateSink) throw c.reason;
    return false;
  }
  return true;
}

// A restore that replaces live data downloads and decrypts each object into
// here first: a wrong key, a missing object or a cut connection then fails
// before anything live is touched (age authenticates every chunk and the end
// of the stream, so a cut-off download never decrypts). On $HANGAR_HOME's
// disk (the objects can be large), 0700, removed right after and swept when
// the agent starts.
export const STAGING = path.join(HANGAR_HOME, 'restore-staging');

export async function withStaging<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  await fs.mkdir(STAGING, { recursive: true, mode: 0o700 });
  const dir = await fs.mkdtemp(path.join(STAGING, 'r-'));
  await fs.chmod(dir, 0o700);
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** Leftovers of restores that were running when the agent stopped. */
export async function sweepStaging() {
  await fs.rm(STAGING, { recursive: true, force: true });
}

/** rclone cat <key> | age -d > file (a new file): the whole object, decrypted and authenticated. */
export async function stageObject(s3: S3, idFile: string, key: string, file: string) {
  await download(s3, idFile, key, spawnToFile('cat', [], file));
  return file;
}

/**
 * `sink < file > /dev/null`: done when the sink exits 0 after reading the
 * whole file. Its output is read and dropped (a sink whose output nobody
 * reads blocks once the pipe is full, and then stops reading its input:
 * `pg_restore --list` of a large archive hung that way). `timeoutMs`: killed
 * and an error after that long. `partialInput`: the sink may exit 0 before
 * it read all of the file (`pg_restore --list` reads only the table of
 * contents).
 */
export async function feed(file: string, sink: Spawned, opts: { timeoutMs?: number; partialInput?: boolean } = {}) {
  sink.child.stdout?.resume();
  let timer: NodeJS.Timeout | undefined;
  // Past the deadline: killed, and an error at once (not waiting for
  // whatever it left behind to close its pipes).
  const deadline = new Promise<never>((_, reject) => {
    if (opts.timeoutMs)
      timer = setTimeout(() => {
        sink.child.kill('SIGKILL');
        reject(new Error(`stopped: it did not finish within ${Math.max(1, Math.round(opts.timeoutMs! / 60_000))} min`));
      }, opts.timeoutMs);
  });
  try {
    const [read, done] = await Promise.race([
      Promise.allSettled([pipeline(createReadStream(file), sink.child.stdin!), sink.done]),
      deadline,
    ]);
    if (done.status === 'rejected') throw done.reason;
    if (read.status === 'rejected') {
      const code = (read.reason as NodeJS.ErrnoException).code ?? '';
      if (!(opts.partialInput && ['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_DESTROYED'].includes(code)))
        throw read.reason;
    }
  } finally {
    clearTimeout(timer);
  }
}

/** A small encrypted object of a backup (at most 64 KB), decrypted into memory. */
export async function readSmall(s3: S3, idFile: string, key: string): Promise<string> {
  const sink = spawnLogged('cat', []);
  let text = '';
  sink.child.stdout!.setEncoding('utf8');
  sink.child.stdout!.on('data', (c: string) => {
    if (text.length < 65_536) text += c;
  });
  await download(s3, idFile, key, sink);
  return text;
}
