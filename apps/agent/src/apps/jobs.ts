// App jobs: one-off/cron commands and long-running workers, both from the
// app's live image with its env (and linked Supabase/services).
//
// Containers carry hangar.appjob=<slug> (not hangar.app, so a new deploy's
// clean-up leaves workers alone; workers are replaced by syncWorkers).

import crypto from 'node:crypto';
import { hardeningArgs } from '../lib/hardening.ts';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { run, tail } from '../lib/exec.ts';
import { AgentError } from '../supabase/projects.ts';
import { appDir, imageFramework, notRestoring, readAppEnv, validateEnv } from './apps.ts';
import { frameworkEnv } from './php.ts';
import { secretFilesHash, secretMounts } from './secret-files.ts';
import { folderMounts, foldersHash } from './folders.ts';
import { cpusArgs, parseCpus } from '../lib/cpus.ts';
import { restartPolicy, setDesired, whileChanging } from '../failover/local.ts';

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,29}$/;
const MEM_RE = /^\d{2,5}m$|^\d{1,2}g$/;
// cpus: the app's CPU limit, for its jobs and workers too.
type Common = { image?: string; extraEnv?: Record<string, string>; networks?: string[]; cpus?: number | string };

function check(slug: string, i: Common) {
  appDir(slug);
  if (!i.image || !/^hangar-app\/[a-z0-9-]+:\d+$/.test(i.image)) throw new AgentError(400, 'invalid image');
  if (i.extraEnv) validateEnv(i.extraEnv);
  for (const n of i.networks ?? [])
    if (!/^hangar-svc-[a-z0-9-]+$/.test(n)) throw new AgentError(400, `invalid network ${n}`);
  parseCpus(i.cpus);
}

type JobSpec = Common & { memory: string; command: string; spec?: string; restart?: string };

/** `docker create` arguments of a job or worker container (pure: tested). */
export function jobArgs(name: string, slug: string, kind: string, i: JobSpec, env: string, mounts: string[] = []) {
  return [
    'create',
    '--name',
    name,
    '--label',
    `hangar.appjob=${slug}`,
    '--label',
    `hangar.kind=${kind}`,
    ...(i.spec ? ['--label', `hangar.spec=${i.spec}`] : []),
    ...(i.restart ? ['--restart', i.restart] : []),
    '--memory',
    i.memory,
    ...cpusArgs(parseCpus(i.cpus)),
    '--pids-limit',
    '512',
    '--security-opt',
    'no-new-privileges',
    ...hardeningArgs(),
    '--network',
    `hangar-app-${slug}`,
    '--env-file',
    env,
    '--log-opt',
    'max-size=10m',
    '--log-opt',
    'max-file=3',
    ...mounts,
    '--entrypoint',
    'sh',
    i.image!,
    '-c',
    i.command,
  ];
}

async function envFile(slug: string, image: string, extra: Record<string, string> = {}) {
  const dir = path.join(appDir(slug), 'jobs');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `env-${crypto.randomBytes(6).toString('hex')}`);
  const env = frameworkEnv(await imageFramework(image), { ...extra, ...(await readAppEnv(slug)) });
  await fs.writeFile(
    file,
    Object.entries(env)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n') + '\n',
    { mode: 0o600 },
  );
  return file;
}

async function create(name: string, slug: string, kind: string, i: JobSpec, env: string) {
  const net = `hangar-app-${slug}`;
  if ((await run('docker', ['network', 'inspect', net], { timeoutMs: 20_000 })).code !== 0)
    await run('docker', ['network', 'create', '--label', `hangar.app=${slug}`, net], { timeoutMs: 20_000 });
  const mounts = [...(await folderMounts(slug)), ...(await secretMounts(slug))];
  const r = await run('docker', jobArgs(name, slug, kind, i, env, mounts), { timeoutMs: 120_000 });
  if (r.code !== 0) throw new AgentError(500, `could not create the container: ${tail(r.stderr)}`);
  for (const extra of i.networks ?? []) {
    const c = await run('docker', ['network', 'connect', extra, name], { timeoutMs: 30_000 });
    if (c.code !== 0) {
      await run('docker', ['rm', '-f', name], { timeoutMs: 60_000 });
      throw new AgentError(500, `could not join ${extra}: ${tail(c.stderr)}`);
    }
  }
}

// Run a command once and wait for it (cron jobs, "run now").
export async function runJob(
  slug: string,
  i: Common & { name?: string; command?: string; memory?: string; timeoutS?: number },
) {
  check(slug, i);
  notRestoring(slug);
  if (!i.command || i.command.length > 4000) throw new AgentError(400, 'command required');
  const memory = i.memory && MEM_RE.test(i.memory) ? i.memory : '256m';
  const name = `hangar-job-${slug}-${(i.name ?? 'run').slice(0, 20)}-${crypto.randomBytes(3).toString('hex')}`;
  const env = await envFile(slug, i.image!, i.extraEnv);
  const started = Date.now();
  // A protected app's job runs only where the app may run; the guard ends it
  // with the app.
  await whileChanging(slug, async () => {}).catch(async (e) => {
    await fs.rm(env, { force: true });
    throw e;
  });
  try {
    await create(name, slug, 'cron', { ...i, memory, command: i.command }, env);
    const out = await new Promise<{ code: number; output: string; timedOut: boolean }>((resolve) => {
      const child = spawn('docker', ['start', '-a', name], { stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      const add = (d: Buffer) => {
        output += d.toString();
        if (output.length > 64_000) output = output.slice(-32_000);
      };
      child.stdout.on('data', add);
      child.stderr.on('data', add);
      let timedOut = false;
      const t = setTimeout(
        () => {
          timedOut = true;
          void run('docker', ['kill', name], { timeoutMs: 30_000 });
        },
        Math.min(Math.max(i.timeoutS ?? 3600, 10), 6 * 3600) * 1000,
      );
      child.on('close', async () => {
        clearTimeout(t);
        const st = await run('docker', ['inspect', '-f', '{{.State.ExitCode}}', name], { timeoutMs: 30_000 });
        resolve({ code: Number(st.stdout.trim() || 1), output, timedOut });
      });
    });
    return { ...out, output: out.output.slice(-8000), durationMs: Date.now() - started };
  } finally {
    await run('docker', ['rm', '-f', name], { timeoutMs: 60_000 });
    await fs.rm(env, { force: true });
  }
}

/**
 * An app's release command (database migrations…): once, from the image just
 * built, with the environment and networks of the version about to start.
 * Throws when it fails; its output goes to the build log.
 */
export async function runRelease(
  slug: string,
  deployId: number,
  i: Common & { command: string; memory: string },
  env: string,
  say: (line: string) => void,
  logged: (cmd: string, args: string[], opts: { timeoutMs: number }) => Promise<number>,
) {
  check(slug, i);
  const name = `hangar-release-${slug}-${deployId}`;
  // One left by a deploy that was cut off (the agent restarted) may still run:
  // never two migrations at once.
  const old = await run(
    'docker',
    ['ps', '-aq', '--filter', `label=hangar.appjob=${slug}`, '--filter', 'label=hangar.kind=release'],
    { timeoutMs: 30_000 },
  );
  for (const id of old.stdout.split('\n').filter(Boolean)) await run('docker', ['rm', '-f', id], { timeoutMs: 60_000 });
  say(`[hangar] before the new version starts: ${i.command}`);
  try {
    await create(name, slug, 'release', i, env);
    // `docker start -a` ends with the command's exit code.
    const code = await logged('docker', ['start', '-a', name], { timeoutMs: 30 * 60_000 });
    if (code !== 0) throw new Error(`the release command failed (exit code ${code}); the new version was not started`);
  } finally {
    await run('docker', ['rm', '-f', name], { timeoutMs: 60_000 });
  }
}

type Worker = { name: string; command: string; memory: string };

async function workerContainers(slug: string) {
  const r = await run(
    'docker',
    [
      'ps',
      '-a',
      '--filter',
      `label=hangar.appjob=${slug}`,
      '--filter',
      'label=hangar.kind=worker',
      '--format',
      '{{.Names}}\t{{.State}}\t{{.Status}}\t{{.Label "hangar.spec"}}',
    ],
    {
      timeoutMs: 30_000,
    },
  );
  // A failed `docker ps` prints nothing: that is not "no workers" (a move's
  // write fence reads this list).
  if (r.code !== 0) throw new AgentError(500, `docker ps failed: ${tail(r.stderr)}`);
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [name, state, status, spec] = l.split('\t');
      return { name, state, status, spec };
    });
}

// Make the running workers match the list (same image, env and command, or
// they are replaced). An empty list stops them all.
export function syncWorkers(slug: string, i: Common & { workers?: Worker[] }) {
  // Stopping them all is always allowed (a server that may not run the app
  // has none running).
  if (!i.workers?.length) return replaceWorkers(slug, i, true);
  return whileChanging(slug, () => replaceWorkers(slug, i, true));
}

/** `start` false: created only, for the other server's failover copy. */
export async function replaceWorkers(slug: string, i: Common & { workers?: Worker[] }, start: boolean) {
  const workers = i.workers ?? [];
  if (workers.length) {
    check(slug, i);
    notRestoring(slug);
  } else appDir(slug);
  for (const w of workers) {
    if (!NAME_RE.test(w.name)) throw new AgentError(400, `invalid worker name ${w.name}`);
    if (!w.command || w.command.length > 4000) throw new AgentError(400, `${w.name}: command required`);
    if (!MEM_RE.test(w.memory)) throw new AgentError(400, `${w.name}: memory like 256m`);
  }
  const appEnv = await readAppEnv(slug);
  // New secret files replace the workers too.
  const files = await secretFilesHash(slug);
  const folders = await foldersHash(slug);
  const want = new Map(
    workers.map((w) => {
      // A new CPU limit replaces the workers too (absent: same hash as before limits existed).
      const cpus = parseCpus(i.cpus);
      const spec = crypto
        .createHash('sha256')
        .update(
          JSON.stringify([
            i.image,
            w.command,
            w.memory,
            i.extraEnv ?? {},
            appEnv,
            i.networks ?? [],
            ...(files ? [files] : []),
            ...(folders ? [`folders=${folders}`] : []),
            ...(cpus ? [`cpus=${cpus}`] : []),
          ]),
        )
        .digest('hex')
        .slice(0, 16);
      return [`hangar-wrk-${slug}-${w.name}`, { ...w, spec }];
    }),
  );
  const have = await workerContainers(slug);
  for (const c of have) {
    const w = want.get(c.name);
    if (!w || w.spec !== c.spec) await run('docker', ['rm', '-f', c.name], { timeoutMs: 60_000 });
  }
  const left = new Set((await workerContainers(slug)).map((c) => c.name));
  for (const [name, w] of want) {
    if (left.has(name)) continue;
    const env = await envFile(slug, i.image!, i.extraEnv);
    try {
      await create(
        name,
        slug,
        'worker',
        { ...i, memory: w.memory, command: w.command, spec: w.spec, restart: start ? restartPolicy(slug) : 'no' },
        env,
      );
      if (!start) continue;
      const st = await run('docker', ['start', name], { timeoutMs: 120_000 });
      if (st.code !== 0) throw new AgentError(500, `${w.name}: ${tail(st.stderr)}`);
    } finally {
      await fs.rm(env, { force: true });
    }
  }
  await setDesired(slug, { workers: [...want.keys()] });
  return workerStatus(slug);
}

// Cron job runs going on now (their containers outlive a restart of the core).
async function runningJobContainers(slug: string): Promise<string[]> {
  const r = await run(
    'docker',
    ['ps', '--filter', `label=hangar.appjob=${slug}`, '--filter', 'label=hangar.kind=cron', '--format', '{{.Names}}'],
    { timeoutMs: 30_000 },
  );
  if (r.code !== 0) throw new AgentError(500, `docker ps failed: ${tail(r.stderr)}`);
  return r.stdout.split('\n').filter(Boolean);
}

export async function workerStatus(slug: string) {
  appDir(slug);
  return {
    workers: (await workerContainers(slug)).map((c) => ({
      name: c.name.replace(`hangar-wrk-${slug}-`, ''),
      state: c.state,
      status: c.status,
    })),
    jobs: await runningJobContainers(slug),
  };
}

export async function workerLogs(slug: string, name: string, lines: number) {
  if (!NAME_RE.test(name)) throw new AgentError(400, 'invalid worker');
  // By label, not by name alone: app "a" with worker "b-c" and app "a-b" with worker "c" read the same.
  const container = `hangar-wrk-${slug}-${name}`;
  if (!(await workerContainers(slug)).some((c) => c.name === container)) throw new AgentError(404, 'no such worker');
  const r = await run(
    'docker',
    ['logs', '--timestamps', '--tail', String(Math.min(Math.max(lines || 200, 1), 2000)), container],
    { timeoutMs: 30_000 },
  );
  return { text: (r.stdout + r.stderr).slice(-300_000) };
}
