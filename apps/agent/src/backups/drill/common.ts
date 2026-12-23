// Restore drills: what is running now, and the containers they use.

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import { closeSync, openSync } from 'node:fs';
import path from 'node:path';
import { run, tail, type ExecResult } from '../../lib/exec.ts';
import { AgentError, HANGAR_HOME } from '../../supabase/projects.ts';
import { rcloneEnv, REMOTE, requireConfig } from '../backup.ts';
import * as P from '../drill-plan.ts';
import { inside, isSafeObjectName } from '../../lib/safe-names.ts';
import { agentConfig } from '../../lib/config.ts';

export const TEMPLATES = agentConfig().templates;

export const DIR = path.join(HANGAR_HOME, 'drill');

const MEMORY = agentConfig().drillMemory;

const CPUS = agentConfig().drillCpus;

export const HELPER = 'alpine:3';

// A claim the core stopped talking to (it crashed) frees the server after this.
export const STALE_MS = 12 * 3600_000;

export type Active = {
  id: string;
  touched: number;
  cancelled: boolean;
  busy: boolean;
  n: number;
  children: Set<ChildProcess>;
  containers: Set<string>;
  volumes: Set<string>;
};

export let active: Active | null = null;
export const ended = () => void (active = null);

export type ItemResult = {
  level: P.Level;
  checks: P.DrillCheck[];
  durations: P.Durations;
  bytes: number;
  backupAt: string | null;
  live: boolean;
  cancelled?: boolean;
};

export function claim(id: unknown): Active {
  if (typeof id !== 'string' || !P.DRILL_ID_RE.test(id)) throw new AgentError(400, 'invalid drill id');
  if (active && active.id !== id) {
    if (Date.now() - active.touched < STALE_MS)
      throw new AgentError(409, 'another restore drill is running on this server');
    const old = active.id;
    void sweep(old).catch(() => {});
  }
  if (!active || active.id !== id)
    active = {
      id,
      touched: Date.now(),
      cancelled: false,
      busy: false,
      n: 0,
      children: new Set(),
      containers: new Set(),
      volumes: new Set(),
    };
  active.touched = Date.now();
  return active;
}

export const stop = (a: Active) => {
  if (a.cancelled) throw new AgentError(409, 'drill cancelled');
};

// Like exec.run, but the process belongs to the drill (cancel kills it) and
// stdin can be a file.
export function drun(
  a: Active,
  cmd: string,
  args: string[],
  opts: { input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<ExecResult> {
  stop(a);
  return new Promise((resolve) => {
    const fd = opts.input ? openSync(opts.input, 'r') : undefined;
    const child = spawn(cmd, args, { env: opts.env ?? process.env, stdio: [fd ?? 'ignore', 'pipe', 'pipe'] });
    a.children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (d) => {
      if (stdout.length < 4_000_000) stdout += d;
    });
    child.stderr!.on('data', (d) => {
      if (stderr.length < 5_000_000) stderr += d;
    });
    const timer = setTimeout(
      () => {
        stderr += `\n[timeout after ${opts.timeoutMs} ms]`;
        child.kill('SIGKILL');
      },
      opts.timeoutMs ?? 3 * 3600_000,
    );
    const done = (code: number) => {
      clearTimeout(timer);
      a.children.delete(child);
      if (fd !== undefined) closeSync(fd);
      resolve({ code, stdout, stderr });
    };
    child.on('error', (e) => {
      stderr += String(e);
      done(-1);
    });
    child.on('close', (code) => done(code ?? -1));
  });
}

export async function drunOk(a: Active, cmd: string, args: string[], opts: Parameters<typeof drun>[3] = {}) {
  const r = await drun(a, cmd, args, opts);
  stop(a);
  if (r.code !== 0)
    throw new Error(`${cmd === 'docker' ? `docker ${args[0]}` : cmd} failed: ${tail(r.stderr || r.stdout, 4)}`);
  return r.stdout;
}

export const labels = (a: Active) => ['--label', `${P.DRILL_LABEL}=${a.id}`];

const limits = ['--network', 'none', '--memory', MEMORY, '--cpus', CPUS, '--pids-limit', '2048'];

export async function container(a: Active, name: string, args: string[]) {
  a.containers.add(name);
  await drunOk(a, 'docker', ['run', '-d', '--name', name, ...labels(a), ...limits, ...args], {
    timeoutMs: 30 * 60_000,
  });
}

export async function volume(a: Active, name: string) {
  a.volumes.add(name);
  await drunOk(a, 'docker', ['volume', 'create', ...labels(a), name], { timeoutMs: 60_000 });
}

export async function waitUntil(a: Active, what: string, ok: () => Promise<boolean>, seconds: number) {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    stop(a);
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`${what} did not start in ${seconds} s`);
}

// Remove what drills left behind: every drill's (startup, core request) or one's.
export async function sweep(id?: string) {
  const ps = await run('docker', ['ps', '-a', '--filter', `label=${P.DRILL_LABEL}`, '--format', '{{.Names}}'], {
    timeoutMs: 60_000,
  });
  const vols = await run('docker', ['volume', 'ls', '--filter', `label=${P.DRILL_LABEL}`, '--format', '{{.Name}}'], {
    timeoutMs: 60_000,
  });
  const containers = P.sweepable(ps.stdout, id);
  const volumes = P.sweepable(vols.stdout, id);
  for (const c of containers) await run('docker', ['rm', '-f', '-v', c], { timeoutMs: 120_000 });
  for (const v of volumes) await run('docker', ['volume', 'rm', '-f', v], { timeoutMs: 120_000 });
  let dirs = 0;
  for (const d of await fs.readdir(DIR).catch(() => [] as string[])) {
    if (!P.DRILL_ID_RE.test(d) || (id && d !== id)) continue;
    await fs.rm(path.join(DIR, d), { recursive: true, force: true });
    dirs++;
  }
  return { containers: containers.length, volumes: volumes.length, dirs };
}

// ---------------- download + decrypt, timed ----------------

export async function manifestOf(prefix: string): Promise<{
  objects: Record<string, number>;
  createdAt?: string;
  counts?: unknown;
  template?: string;
  vaultKey?: unknown;
}> {
  const { s3 } = requireConfig();
  const r = await run('rclone', ['cat', `${REMOTE}:${s3.bucket}/${prefix}/manifest.json`], {
    timeoutMs: 120_000,
    env: rcloneEnv(s3),
  });
  if (r.code !== 0) throw new AgentError(404, `no manifest at ${prefix}`);
  return JSON.parse(r.stdout);
}

// `names` come from the bucket (manifest.json): each must be a plain object
// name, and every local path stays inside `work`.
export async function fetchObjects(
  a: Active,
  idFile: string,
  prefix: string,
  names: string[],
  work: string,
  d: P.Durations,
) {
  const { s3 } = requireConfig();
  for (const n of names)
    if (!isSafeObjectName(n))
      throw new Error(`unexpected object name in the backup: ${JSON.stringify(String(n).slice(0, 80))}`);
  await fs.mkdir(path.join(work, 'enc'), { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(work, 'plain'), { recursive: true, mode: 0o700 });
  let bytes = 0;
  const t0 = Date.now();
  for (const n of names) {
    const enc = inside(work, 'enc', n);
    const r = await drun(a, 'rclone', ['copyto', `${REMOTE}:${s3.bucket}/${prefix}/${n}`, enc], { env: rcloneEnv(s3) });
    stop(a);
    if (r.code !== 0) throw new Error(`${n}: download failed: ${tail(r.stderr, 3)}`);
    bytes += (await fs.stat(enc)).size;
  }
  d.downloadMs = Date.now() - t0;
  const t1 = Date.now();
  const out: Record<string, string> = {};
  for (const n of names) {
    const plain = inside(work, 'plain', n.replace(/\.age$/, ''));
    const enc = inside(work, 'enc', n);
    const r = await drun(a, 'age', ['-d', '-i', idFile, '-o', plain, enc]);
    stop(a);
    if (r.code !== 0) throw new Error(`${n}: decryption failed (wrong private key?): ${tail(r.stderr, 2)}`);
    await fs.rm(enc, { force: true });
    out[n] = plain;
  }
  d.decryptMs = Date.now() - t1;
  return { files: out, bytes };
}

export async function ensureSpace(kind: P.SpaceItem['kind'], bytes: number) {
  const st = await fs.statfs(HANGAR_HOME);
  const c = P.spaceCheck(st.bavail * st.bsize, st.blocks * st.bsize, [{ kind, bytes }]);
  if (!c.ok)
    throw new AgentError(
      507,
      `not enough disk space: ${P.fmtBytes(c.free)} free, ~${P.fmtBytes(c.needed)} needed plus ${P.fmtBytes(c.reserve)} kept free`,
    );
}

export const json = (s: string) => JSON.parse(s.trim().split('\n').filter(Boolean).pop() || '{}');
