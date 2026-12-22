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

import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { closeSync, constants as fsConstants, createReadStream, existsSync, openSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInterface } from 'node:readline';
import { run, runOk, tail, withLock } from './exec.ts';
import { COMPOSE_FILES, generateEnv, parseEnv, patchEnv, urlValues, SLUG_RE } from './project-env.ts';
import { receiptOf, writeReceipt } from './receipts.ts';
import { AgentError, HANGAR_HOME, projectDir, status, upgradeComponentEnv } from './projects.ts';
import { projectVersion, stampNewProject } from './upgrade.ts';
import { COUNT_SQL, parseCounts } from './counts.ts';
import { checkPgRestore, missingRows } from './pg-restore-check.ts';
import {
  VAULT_KEY_OBJECT,
  captureVaultKey,
  parseVaultKey,
  vaultKeyDeclared,
  vaultUnreadable,
  writeVaultKey,
} from './vault-key.ts';
import { storageArchive } from './storage-bucket.ts';
import { DROP_ROLE } from './failover-pg.ts';
import { ON_DISK, restoreFileTypes, WITH_ATTRIBUTES } from './storage-files.ts';
import { validateServers, withPrivateDir, writeServerEnvTree } from './envfiles.ts';
import { agentConfig } from './config.ts';
import { countMailTemplates, mailProfiles, syncMailTemplates } from './mail-templates.ts';

const TEMPLATES = agentConfig().templates;
export const REMOTE = 'hb';

export type S3 = { endpoint: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string };

function readConfigFile(): Map<string, string> | null {
  for (const f of ['backup.env', 'r2-backups.env']) {
    const p = path.join(HANGAR_HOME, 'config', f);
    if (existsSync(p)) return parseEnv(readFileSync(p, 'utf8'));
  }
  return null;
}

export function backupConfig(): { s3: S3 | null; recipient: string } {
  const e = readConfigFile();
  // The panel writes BACKUP_AGE_RECIPIENT next to the storage settings; older
  // installs have it in hangar.env.
  const recipient = e?.get('BACKUP_AGE_RECIPIENT') || agentConfig().backupAgeRecipient;
  if (!e) return { s3: null, recipient };
  const pick = (...keys: string[]) => keys.map((k) => e.get(k)).find((v) => v) ?? '';
  const s3: S3 = {
    endpoint: pick('BACKUP_S3_ENDPOINT', 'R2_ENDPOINT'),
    region: pick('BACKUP_S3_REGION', 'R2_REGION') || 'auto',
    bucket: pick('BACKUP_S3_BUCKET', 'R2_BUCKET'),
    accessKeyId: pick('BACKUP_S3_ACCESS_KEY_ID', 'R2_ACCESS_KEY_ID'),
    secretAccessKey: pick('BACKUP_S3_SECRET_ACCESS_KEY', 'R2_SECRET_ACCESS_KEY'),
  };
  return { s3: s3.endpoint && s3.bucket && s3.accessKeyId && s3.secretAccessKey ? s3 : null, recipient };
}

const AGE_RE = /^age1[0-9a-z]{58}$/;

// Joined servers back up their services to the same place with the same key:
// the panel copies the main server's settings to them (over its connection).
export function backupConfigFile() {
  const { s3, recipient } = backupConfig();
  if (!s3) return { content: null };
  const lines = [
    `BACKUP_S3_ENDPOINT=${s3.endpoint}`,
    `BACKUP_S3_REGION=${s3.region}`,
    `BACKUP_S3_BUCKET=${s3.bucket}`,
    `BACKUP_S3_ACCESS_KEY_ID=${s3.accessKeyId}`,
    `BACKUP_S3_SECRET_ACCESS_KEY=${s3.secretAccessKey}`,
    ...(recipient ? [`BACKUP_AGE_RECIPIENT=${recipient}`] : []),
  ];
  return { content: lines.join('\n') + '\n' };
}

export async function writeBackupConfigFile(input: { content?: unknown }) {
  if (!agentConfig().nodeToken) throw new AgentError(409, 'only joined servers take the settings from the panel');
  const content = typeof input.content === 'string' ? input.content : '';
  if (!/^BACKUP_S3_ENDPOINT=/.test(content) || content.length > 4000)
    throw new AgentError(400, 'invalid backup settings');
  const dir = path.join(HANGAR_HOME, 'config');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'backup.env');
  await fs.writeFile(`${file}.tmp`, content, { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
  return { ok: true };
}

// The storage target without its secret (for the panel).
export function backupTarget() {
  const { s3, recipient } = backupConfig();
  return {
    configured: !!s3 && AGE_RE.test(recipient),
    endpoint: s3?.endpoint ?? '',
    region: s3?.region ?? '',
    bucket: s3?.bucket ?? '',
    accessKeyId: s3 ? `…${s3.accessKeyId.slice(-4)}` : '',
    hasSecret: !!s3?.secretAccessKey,
    recipient,
  };
}

type TargetInput = {
  endpoint?: string;
  region?: string;
  bucket?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  recipient?: string;
};

function targetFrom(input: TargetInput): { s3: S3; recipient: string } {
  const cur = backupConfig();
  const s3: S3 = {
    endpoint: (input.endpoint ?? cur.s3?.endpoint ?? '').trim(),
    region: (input.region ?? cur.s3?.region ?? 'auto').trim() || 'auto',
    bucket: (input.bucket ?? cur.s3?.bucket ?? '').trim(),
    // Empty or the masked value from backupTarget(): keep the saved one.
    accessKeyId:
      input.accessKeyId && !input.accessKeyId.startsWith('…') ? input.accessKeyId.trim() : (cur.s3?.accessKeyId ?? ''),
    secretAccessKey: input.secretAccessKey ? input.secretAccessKey.trim() : (cur.s3?.secretAccessKey ?? ''),
  };
  const recipient = (input.recipient ?? cur.recipient).trim();
  if (!/^(https:\/\/[^\s'"]+|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?)$/.test(s3.endpoint))
    throw new AgentError(400, 'endpoint must be an https URL');
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(s3.bucket)) throw new AgentError(400, 'invalid bucket name');
  if (!/^[A-Za-z0-9-]{1,40}$/.test(s3.region)) throw new AgentError(400, 'invalid region');
  for (const v of [s3.accessKeyId, s3.secretAccessKey])
    if (!v || /[\s'"\\]/.test(v)) throw new AgentError(400, 'access key and secret are required');
  if (!AGE_RE.test(recipient)) throw new AgentError(400, 'the public key must look like age1… (59 characters)');
  return { s3, recipient };
}

// Can we list the bucket with these settings?
export async function testBackupTarget(input: TargetInput) {
  const { s3 } = targetFrom(input);
  const r = await run('rclone', ['lsf', '--max-depth', '1', `${REMOTE}:${s3.bucket}`], {
    timeoutMs: 60_000,
    env: rcloneEnv(s3),
  });
  if (r.code !== 0) throw new AgentError(400, `the storage did not accept these settings: ${tail(r.stderr, 3)}`);
  return { ok: true, entries: r.stdout.split('\n').filter(Boolean).length };
}

export async function setBackupTarget(input: TargetInput) {
  const { s3, recipient } = targetFrom(input);
  await testBackupTarget(input);
  const dir = path.join(HANGAR_HOME, 'config');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const text = [
    `BACKUP_S3_ENDPOINT=${s3.endpoint}`,
    `BACKUP_S3_REGION=${s3.region}`,
    `BACKUP_S3_BUCKET=${s3.bucket}`,
    `BACKUP_S3_ACCESS_KEY_ID=${s3.accessKeyId}`,
    `BACKUP_S3_SECRET_ACCESS_KEY=${s3.secretAccessKey}`,
    `BACKUP_AGE_RECIPIENT=${recipient}`,
    '',
  ].join('\n');
  const file = path.join(dir, 'backup.env');
  await fs.writeFile(`${file}.tmp`, text, { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
  // The old file name would otherwise shadow nothing but confuse people.
  await fs.rm(path.join(dir, 'r2-backups.env'), { force: true });
  return backupTarget();
}

const S3_KEYS = ['ENDPOINT', 'BUCKET', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY'];

/**
 * Are backups set up? `state`: "unconfigured" (no settings file, or one
 * with nothing set in it), "configured", or "invalid": storage settings are
 * there but incomplete, the encryption key is missing or malformed, or the
 * settings file has values but none of the storage settings (a damaged or
 * truncated file is not a server that never had backups; `problem` says
 * what). Final backups before destructive work treat "invalid" as an
 * error, never as "backups are off".
 */
export function backupStatus() {
  const e = readConfigFile();
  const { s3, recipient } = backupConfig();
  const keyOk = AGE_RE.test(recipient);
  const set = (k: string) => !!(e?.get(`BACKUP_S3_${k}`) || e?.get(`R2_${k}`));
  let state: 'unconfigured' | 'configured' | 'invalid' = 'unconfigured';
  let problem = '';
  if (s3 && keyOk) state = 'configured';
  else if (S3_KEYS.some(set) || [...(e?.values() ?? [])].some((v) => v.trim())) {
    state = 'invalid';
    problem = s3
      ? 'the backup encryption key (BACKUP_AGE_RECIPIENT) is missing or not valid'
      : `the storage settings are incomplete (${S3_KEYS.filter((k) => !set(k))
          .map((k) => `BACKUP_S3_${k}`)
          .join(', ')} not set)`;
  }
  return {
    configured: state === 'configured',
    state,
    ...(problem ? { problem } : {}),
    bucket: s3?.bucket ?? null,
    hasRecipient: !!recipient,
  };
}

export function requireConfig() {
  const { s3, recipient } = backupConfig();
  if (!s3) throw new AgentError(400, 'backup storage is not set up (Settings → Backups)', 'BACKUPS_NOT_CONFIGURED');
  if (!/^age1[0-9a-z]{58}$/.test(recipient))
    throw new AgentError(400, 'the backup encryption key is not set up (Settings → Backups)', 'BACKUPS_NOT_CONFIGURED');
  return { s3, recipient };
}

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
// (app-sources.ts), so the core picks the prefix (`prefix`) before asking
// them, and `sources` names what they uploaded (for the manifest).
// While failover has the core run on another server, `fetch`: the registry
// copy comes from there; `registryOnly`: this is that server, and only the
// core's own files belong to it.
export async function backupHangar(
  input: { servers?: unknown; prefix?: unknown; sources?: unknown; fetch?: unknown; registryOnly?: unknown } = {},
) {
  if (input.fetch !== true) return backupRegistry(input);
  const copy = path.join(HANGAR_HOME, 'data/registry-backup.db');
  await (await import('./node.ts')).fetchFromPanel('registry-backup.db', copy);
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
 * restoring without the registry backup (server/backups.ts backupSources):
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

export async function listBackups(slug: string, s3: S3 = requireConfig().s3) {
  if (slug !== '_hangar' && !SLUG_RE.test(slug)) throw new AgentError(400, 'invalid slug');
  // Only <date>/<time>Z/<object>: not the PITR archive (pitr/…) nor what
  // joined servers put next to a registry backup (deeper).
  const listed = await listObjects(s3, slug, ['--max-depth', '3', '--exclude', '/pitr/**']);
  if (!listed) return { backups: [] };
  const groups = new Map<string, { prefix: string; objects: Record<string, number>; modTime: string }>();
  for (const o of listed) {
    const m = /^(\d{4}-\d{2}-\d{2}\/\d{6}Z)\/([^/]+)$/.exec(o.Path);
    if (!m) continue;
    const prefix = `${slug}/${m[1]}`;
    const g = groups.get(prefix) ?? { prefix, objects: {}, modTime: o.ModTime };
    g.objects[m[2]] = o.Size;
    groups.set(prefix, g);
  }
  const backups = [...groups.values()]
    .map((g) => ({
      ...g,
      complete: ['db.dump.age', 'storage.tar.age', 'config.tar.age', 'manifest.json'].every((k) => k in g.objects),
    }))

    .sort((a, b) => b.prefix.localeCompare(a.prefix));
  return { backups };
}

// A joined server that is gone, rebuilt on a new machine (server/dr.ts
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

// ---------------- restore ----------------

export type RestoreInput = {
  source: string; // <slug>/<YYYY-MM-DD>/<HHMMSS>Z
  identity: string; // age private key (AGE-SECRET-KEY-1…), used and forgotten
  gwPort: number;
  publicUrl: string;
  keepKeys: boolean;
  // A move's id: written into the new folder (receipts.ts).
  receipt?: string;
  // A move's acceptance (its original is the only other copy): the backup's
  // row counts are required and must all be back, the project's own rules on
  // Auth, Storage and Vault tables and its grants must restore without an
  // error, and Vault's secrets must decrypt. The answer says `strict: true`.
  strict?: boolean;
};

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

/**
 * The row counts taken with a project backup: decrypted from counts.json.age,
 * or (backups made before the counts were encrypted) from the manifest.
 * null when the backup has none or they do not parse.
 */
export async function backupCounts(
  s3: S3,
  idFile: string,
  source: string,
  man: { objects: Record<string, number>; counts?: unknown },
): Promise<Record<string, number> | null> {
  // Counts the backup says it has must be read: a check without them would
  // pass where a restore cannot be checked (an error, never "none").
  if (man.counts !== undefined && man.counts !== null) {
    const c = parseCounts(man.counts);
    if (!c) throw new Error("the row counts in the backup's manifest cannot be read");
    return c;
  }
  if (!('counts.json.age' in man.objects)) return null;
  const sink = spawnLogged('cat', []);
  let text = '';
  sink.child.stdout!.setEncoding('utf8');
  sink.child.stdout!.on('data', (c: string) => {
    if (text.length < 20_000_000) text += c;
  });
  try {
    await download(s3, idFile, `${source}/counts.json.age`, sink);
  } catch (e) {
    throw new Error(`the backup's row counts (counts.json.age) could not be read: ${(e as Error).message}`);
  }
  const c = parseCounts(text);
  if (!c) throw new Error("the backup's row counts (counts.json.age) are not valid");
  return c;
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

/**
 * The row counts recorded with a project backup, read the way verify and
 * the drill read them (backupCounts: counts.json.age, or an older backup's
 * manifest); null when the backup has none.
 */
async function restoreCounts(s3: S3, idFile: string, source: string): Promise<Record<string, number> | null> {
  const c = await backupCounts(s3, idFile, source, await restoreManifest(s3, source));
  return c && Object.keys(c).length ? c : null;
}

/** A project backup's manifest, for a restore: one that cannot be read fails it. */
async function restoreManifest(
  s3: S3,
  source: string,
): Promise<{ objects: Record<string, number>; counts?: unknown; vaultKey?: unknown; mailTemplates?: unknown }> {
  const r = await run('rclone', ['cat', `${REMOTE}:${s3.bucket}/${source}/manifest.json`], {
    timeoutMs: 120_000,
    env: rcloneEnv(s3),
  });
  if (r.code !== 0) throw new Error(`cannot read the backup's manifest: ${tail(r.stderr, 2)}`);
  let man: { objects?: unknown; counts?: unknown; vaultKey?: unknown; mailTemplates?: unknown };
  try {
    man = JSON.parse(r.stdout);
  } catch {
    throw new Error("the backup's manifest is not valid JSON");
  }
  const objects =
    man.objects && typeof man.objects === 'object' && !Array.isArray(man.objects)
      ? (man.objects as Record<string, number>)
      : {};
  return { objects, counts: man.counts, vaultKey: man.vaultKey };
}

/**
 * Vault's key from a backup (or a PITR base backup) whose manifest says it
 * has one: missing, undecryptable or not a key throws (never "no key").
 */
export async function declaredVaultKey(s3: S3, idFile: string, prefix: string): Promise<string> {
  let text: string;
  try {
    text = await readSmall(s3, idFile, `${prefix}/${VAULT_KEY_OBJECT}`);
  } catch (e) {
    throw new Error(
      `the backup says it carries Vault's key, but ${VAULT_KEY_OBJECT} could not be read: ${(e as Error).message}`.slice(
        0,
        600,
      ),
    );
  }
  const key = parseVaultKey(text);
  if (!key) throw new Error(`the backup says it carries Vault's key, but ${VAULT_KEY_OBJECT} is not a valid key`);
  return key;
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

export async function restoreProject(slug: string, input: RestoreInput) {
  const { s3 } = requireConfig();
  if (!/^[a-z][a-z0-9-]{1,30}[a-z0-9]\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/.test(input.source))
    throw new AgentError(400, 'invalid backup source');
  if (!Number.isInteger(input.gwPort)) throw new AgentError(400, 'invalid port');
  if (!/^https?:\/\/[^\s/']+$/.test(input.publicUrl)) throw new AgentError(400, 'invalid public URL');
  const dir = projectDir(slug);
  if (existsSync(dir)) throw new AgentError(409, `project ${slug} already exists`);
  const receipt = receiptOf(input.receipt);

  return withLock(slug, () =>
    withIdentity(input.identity, async (idFile) => {
      const report: string[] = [];
      // Vault's key, when the manifest says the backup has it: read and
      // checked before anything is made (a declared key that is missing or
      // not valid fails the restore; the bucket's listing is not asked).
      const manifest = await restoreManifest(s3, input.source);
      const vaultKey = vaultKeyDeclared(manifest) ? await declaredVaultKey(s3, idFile, input.source) : null;
      await fs.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
      await fs.mkdir(dir, { mode: 0o700 });
      await writeReceipt(dir, receipt);
      try {
        await fs.cp(path.join(TEMPLATES, 'supabase/upstream'), dir, { recursive: true });
        await fs.rm(path.join(dir, 'volumes/functions/hello'), { recursive: true, force: true });
        await fs.copyFile(path.join(TEMPLATES, 'supabase/hangar.override.yml'), path.join(dir, 'hangar.override.yml'));
        await run('chmod', ['-R', 'a+rX', dir]);
        await fs.chmod(dir, 0o700);
        const template = await fs.readFile(path.join(dir, '.env.example'), 'utf8');
        await fs.rm(path.join(dir, '.env.example'));
        await stampNewProject(slug);

        let envText: string;
        if (input.keepKeys) {
          const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'hangar-cfg-'));
          try {
            await download(
              s3,
              idFile,
              `${input.source}/config.tar.age`,
              spawnLogged('tar', ['-C', tmp, '-xf', '-', '.env']),
            );
            const old = await fs.readFile(path.join(tmp, '.env'), 'utf8');
            envText = patchEnv(old, {
              COMPOSE_FILE: COMPOSE_FILES, // the original may have been protected by failover
              ...urlValues(input.publicUrl),
              API_GW_HTTP_PORT: String(input.gwPort),
              KONG_HTTP_PORT: String(input.gwPort),
              HANGAR_GW_PORT: String(input.gwPort),
              HANGAR_SLUG: slug,
              COMPOSE_PROJECT_NAME: `hangar-${slug}`,
              POOLER_TENANT_ID: slug,
              STUDIO_DEFAULT_PROJECT: slug,
              // The files come out of the backup onto this disk. The bucket is
              // the original's: nothing else may write there.
              ...ON_DISK,
              // On again once the templates are here (syncMailTemplates).
              COMPOSE_PROFILES: mailProfiles(parseEnv(old), false),
            });
            report.push('kept the original keys and settings');
          } finally {
            await fs.rm(tmp, { recursive: true, force: true });
          }
        } else {
          envText = generateEnv(template, { slug, gwPort: input.gwPort, publicUrl: input.publicUrl });
          report.push('new keys generated');
        }
        await fs.writeFile(path.join(dir, '.env'), envText, { mode: 0o600 });

        // Start the fresh project once, so Postgres' init scripts and every
        // service's own migrations create their roles (e.g. Realtime makes
        // supabase_realtime_admin). Then keep only db and replace the
        // "postgres" database with the backup.
        await runOk('docker', ['compose', 'up', '-d', '--wait', '--wait-timeout', '300'], {
          cwd: dir,
          timeoutMs: 600_000,
        });
        const others = (await status(slug)).services.map((s) => s.service).filter((s) => s !== 'db');
        await runOk('docker', ['compose', 'stop', ...others], { cwd: dir, timeoutMs: 300_000 });
        // Custom roles from the source (older backups have no roles.sql).
        const keys =
          (await listBackups(input.source.split('/')[0])).backups.find((b) => b.prefix === input.source)?.objects ?? {};
        if ('roles.sql.age' in keys) {
          const rolesSink = spawnLogged(
            'docker',
            ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-q'],
            { cwd: dir },
          );
          await download(s3, idFile, `${input.source}/roles.sql.age`, rolesSink, true);
          report.push('roles restored');
        }
        // Vault's key, before the backup's database comes in (backups made
        // without one: their secrets, if any, stay unreadable).
        if (vaultKey) {
          await writeVaultKey(dir, vaultKey);
          report.push("Vault's key restored");
        }
        const psql = (sql: string) =>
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
              'template1',
              '-v',
              'ON_ERROR_STOP=1',
              '-q',
              '-c',
              sql,
            ],
            {
              cwd: dir,
              timeoutMs: 120_000,
            },
          );
        // Postgres must really take connections before the restore: on a
        // fresh machine (images just pulled) the first start can still be
        // settling after "healthy". A restore cut off by a lost connection is
        // tried once more; a final failure carries the db log (the project
        // folder is removed below, and its log with it).
        const ready = async () => {
          for (let i = 0; i < 60; i++) {
            const r = await run(
              'docker',
              ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'template1', '-tAc', 'select 1'],
              { cwd: dir, timeoutMs: 15_000 },
            );
            if (r.code === 0 && r.stdout.trim() === '1') return;
            await new Promise((res) => setTimeout(res, 2000));
          }
          throw new Error('Postgres did not accept connections in 2 minutes');
        };
        // pg_restore goes on after errors: its stderr says which entries
        // failed (pg-restore-check.ts). An error on the user's tables, rows,
        // indexes, constraints, policies or functions, or a pg_restore that
        // did not finish, fails the restore; errors on Supabase's own schemas,
        // comments and grants are reported as warnings.
        let restored: { auth: string; warnings: string[] } | null = null;
        let lastErr = '';
        for (let attempt = 1; attempt <= 2 && !restored; attempt++) {
          await ready();
          await psql('drop database if exists postgres with (force)');
          const restore = spawnLogged(
            'docker',
            ['compose', 'exec', '-T', 'db', 'pg_restore', '-U', 'supabase_admin', '-d', 'template1', '--create'],
            { cwd: dir, okCodes: [0, 1], stderrMax: 5_000_000 },
          );
          await download(s3, idFile, `${input.source}/db.dump.age`, restore, true);
          const problems = checkPgRestore(restore.err.s, {
            supabase: true,
            strict: input.strict === true,
            exitCode: restore.exit.code,
          });
          const check = await run(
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
              'select count(*) from auth.users',
            ],
            {
              cwd: dir,
              timeoutMs: 60_000,
            },
          );
          if (check.code === 0 && !problems.critical.length)
            restored = { auth: check.stdout.trim(), warnings: problems.tolerated };
          else {
            lastErr = problems.critical.length
              ? `${problems.critical.length} error(s) on the restored data: ${problems.critical.slice(0, 5).join('; ')}`
              : tail(restore.err.s || check.stderr, 6);
            if (attempt === 1)
              report.push(`database restore retried (the first attempt failed: ${lastErr.slice(0, 200)})`);
          }
        }
        if (!restored) {
          const logs = await run('docker', ['compose', 'logs', '--no-color', '--tail', '25', 'db'], {
            cwd: dir,
            timeoutMs: 30_000,
          });
          throw new Error(
            `database restore failed: ${lastErr}\n--- db log ---\n${tail(logs.stdout + logs.stderr, 25)}`,
          );
        }
        // Of the original's failover (the dump has all roles).
        const role = await run(
          'docker',
          ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-qc', DROP_ROLE],
          { cwd: dir, timeoutMs: 60_000 },
        );
        if (role.code !== 0) report.push(`warning: the role of failover is still there: ${tail(role.stderr, 2)}`);
        report.push(
          `database restored (${restored.auth} auth users${restored.warnings.length ? `, ${restored.warnings.length} pg_restore warnings` : ''})`,
        );
        // Every row the backup counted must be back (pg_restore can finish
        // without an error and still leave a table short). Backups from
        // before row counts were written have none to compare with.
        const atBackup = await restoreCounts(s3, idFile, input.source);
        if (!atBackup && input.strict)
          throw new Error(
            'this backup has no row counts (counting the rows failed when it was taken), so the restore cannot be checked',
          );
        if (atBackup) {
          const counted = await run(
            'docker',
            ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-tAc', COUNT_SQL],
            { cwd: dir, timeoutMs: 3600_000 },
          );
          const now = counted.code === 0 ? parseCounts(counted.stdout.trim() || '{}') : null;
          if (!now) throw new Error(`could not count the restored rows: ${tail(counted.stderr, 3)}`);
          const missing = missingRows(now, atBackup, { exact: input.strict === true });
          if (missing.length)
            throw new Error(
              `${input.strict ? "the restored database's row counts do not match the backup" : 'the restored database is missing rows the backup has'}: ${missing.slice(0, 6).join('; ')}${missing.length > 6 ? ` (+${missing.length - 6} more)` : ''}`,
            );
          report.push(`row counts match the backup (${Object.keys(atBackup).length} tables)`);
        } else report.push('row counts not checked (this backup has none)');
        // Strict: unreadable secrets refuse the restore. Otherwise the
        // restore goes on, and its report says so.
        {
          const vault = await vaultUnreadable(
            dir,
            vaultKey
              ? "even with the backup's Vault key"
              : "the backup does not carry Vault's key (made by an older Hangar, or the source had none)",
          );
          if (vault && input.strict) throw new Error(vault);
          if (vault) report.push(`warning: ${vault}`);
          else if (input.strict) report.push('Vault secrets decrypt');
        }

        await fs.rm(path.join(dir, 'volumes', 'storage'), { recursive: true, force: true });
        await download(
          s3,
          idFile,
          `${input.source}/storage.tar.age`,
          spawnLogged('tar', ['-C', path.join(dir, 'volumes'), ...WITH_ATTRIBUTES, '-xf', '-']),
        );
        report.push('storage files restored');
        // Backups from before they were kept have none.
        await restoreFileTypes(dir).catch((e: Error) =>
          report.push(`warning: the types of the Storage files could not be restored: ${e.message}`),
        );

        // Edge Functions and their secrets, the Auth e-mail templates (backups
        // from before they were included simply have none).
        await download(
          s3,
          idFile,
          `${input.source}/config.tar.age`,
          spawnLogged('tar', [
            '-C',
            dir,
            '--exclude=volumes/functions/main',
            '-xf',
            '-',
            'volumes/functions',
            'functions.env',
            'mail-templates',
          ]),
          true,
        );
        if (existsSync(path.join(dir, 'functions.env'))) await fs.chmod(path.join(dir, 'functions.env'), 0o600);
        const fns = (
          await fs.readdir(path.join(dir, 'volumes/functions'), { withFileTypes: true }).catch(() => [])
        ).filter(
          (e) =>
            e.isDirectory() &&
            !['main', 'hello'].includes(e.name) &&
            !e.name.startsWith('.') &&
            !e.name.startsWith('_'),
        );
        {
          // A backup from before components became optional: it had them all.
          const next = upgradeComponentEnv(await fs.readFile(path.join(dir, '.env'), 'utf8'));
          if (next) await fs.writeFile(path.join(dir, '.env'), next, { mode: 0o600 });
        }
        if (fns.length) {
          const env = parseEnv(await fs.readFile(path.join(dir, '.env'), 'utf8'));
          const prof = (env.get('COMPOSE_PROFILES') ?? '').split(',').filter(Boolean);
          if (!prof.includes('functions')) {
            const text = await fs.readFile(path.join(dir, '.env'), 'utf8');
            await fs.writeFile(
              path.join(dir, '.env'),
              patchEnv(text, {
                COMPOSE_PROFILES: [...prof, 'functions'].join(','),
                FUNCTIONS_VERIFY_JWT: env.get('FUNCTIONS_VERIFY_JWT') === 'false' ? 'false' : 'true',
              }),
              { mode: 0o600 },
            );
          }
          report.push(`${fns.length} edge function(s) restored`);
        }
        const mails = await syncMailTemplates(dir);
        // Older backups do not say how many they have.
        if (typeof manifest.mailTemplates === 'number' && manifest.mailTemplates !== mails) {
          const text = `${mails} of ${manifest.mailTemplates} Auth e-mail template(s) restored`;
          if (input.strict) throw new Error(text);
          report.push(`warning: ${text}`);
        } else if (mails) report.push(`${mails} Auth e-mail template(s) restored`);

        await runOk('docker', ['compose', 'up', '-d', '--wait', '--wait-timeout', '300'], {
          cwd: dir,
          timeoutMs: 600_000,
        });
        return {
          slug,
          report,
          warnings: restored.warnings.slice(0, 10).join('\n'),
          mailTemplates: mails,
          ...(input.strict ? { strict: true } : {}),
        };
      } catch (e) {
        await run('docker', ['compose', '--profile', '*', 'down', '-v', '--remove-orphans'], {
          cwd: dir,
          timeoutMs: 300_000,
        });
        await fs.rm(dir, { recursive: true, force: true });
        throw e instanceof AgentError ? e : new AgentError(500, (e as Error).message);
      }
    }),
  );
}
