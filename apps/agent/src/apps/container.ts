// The containers of an app: making, starting and checking them.

import { hardeningArgs } from '../lib/hardening.ts';
import { run, tail } from '../lib/exec.ts';
import { secretMounts } from './secret-files.ts';
import { folderMounts } from './folders.ts';
import { cpusArgs, parseCpus } from '../lib/cpus.ts';
import { restartPolicy } from '../failover/local.ts';
import { logTo } from './deploy.ts';
import { appContainers } from './common.ts';

const containerName = (slug: string, id: number) => `hangar-app-${slug}-${id}`;

type RunOpts = {
  hostPort: number;
  containerPort: number;
  memory: string;
  cpus?: number | string;
  envFile: string;
  networks?: string[];
  restart?: string;
};

/** `docker create` arguments of an app container (pure: tested). */
export function containerArgs(slug: string, id: number, image: string, opts: RunOpts, mounts: string[] = []) {
  return [
    'create',
    '--name',
    containerName(slug, id),
    '--label',
    `hangar.app=${slug}`,
    '--label',
    `hangar.deploy=${id}`,
    '--restart',
    opts.restart ?? 'unless-stopped',
    '--memory',
    opts.memory,
    ...cpusArgs(parseCpus(opts.cpus)),
    '--pids-limit',
    '512',
    '--security-opt',
    'no-new-privileges',
    ...hardeningArgs(),
    '--network',
    `hangar-app-${slug}`,
    '-p',
    `127.0.0.1:${opts.hostPort}:${opts.containerPort}`,
    '--env-file',
    opts.envFile,
    '-e',
    `PORT=${opts.containerPort}`,
    '--log-opt',
    'max-size=10m',
    '--log-opt',
    'max-file=3',
    ...mounts,
    image,
  ];
}

/** The app's container, ready to start. */
export async function createContainer(slug: string, id: number, image: string, opts: RunOpts) {
  const net = `hangar-app-${slug}`;
  if ((await run('docker', ['network', 'inspect', net], { timeoutMs: 20_000 })).code !== 0)
    await run('docker', ['network', 'create', '--label', `hangar.app=${slug}`, net], { timeoutMs: 20_000 });
  const name = containerName(slug, id);
  // Secret files (secret-files.ts), read-only at their paths.
  // Persistent folders first: a secret file may be inside one.
  const mounts = [...(await folderMounts(slug)), ...(await secretMounts(slug))];
  await run('docker', ['rm', '-f', name], { timeoutMs: 60_000 });
  await freePort(slug, opts.hostPort);
  const args = containerArgs(slug, id, image, { restart: restartPolicy(slug), ...opts }, mounts);
  const r = await run('docker', args, { timeoutMs: 120_000 });
  if (r.code !== 0) throw new Error(`could not start the container: ${tail(r.stderr)}`);
  // Linked services: joined before the start so the app can reach them at once.
  for (const extra of opts.networks ?? []) {
    const c = await run('docker', ['network', 'connect', extra, name], { timeoutMs: 30_000 });
    if (c.code !== 0) {
      await run('docker', ['rm', '-f', name], { timeoutMs: 60_000 });
      throw new Error(`could not join ${extra} (is the service there?): ${tail(c.stderr)}`);
    }
  }
  return name;
}

export async function startContainer(slug: string, id: number, image: string, opts: RunOpts) {
  const name = await createContainer(slug, id, image, opts);
  const st = await run('docker', ['start', name], { timeoutMs: 120_000 });
  if (st.code !== 0) throw new Error(`could not start the container: ${tail(st.stderr)}`);
  return name;
}

/**
 * The core gives a new version the app's port that is not live, so a
 * container of this app still running on it is a leftover (a cutover cut off
 * by a restart of the core): it is removed, or the new one could not start.
 */
export function holdsPort(ports: string, hostPort: number): boolean {
  return ports.split(',').some((p) => new RegExp(`:${hostPort}->`).test(p.trim()));
}

async function freePort(slug: string, hostPort: number) {
  const r = await run('docker', ['ps', '--filter', `label=hangar.app=${slug}`, '--format', '{{.Names}}\t{{.Ports}}'], {
    timeoutMs: 30_000,
  });
  for (const line of r.stdout.split('\n').filter(Boolean)) {
    const [c, ports = ''] = line.split('\t');
    if (holdsPort(ports, hostPort)) await run('docker', ['rm', '-f', c], { timeoutMs: 60_000 });
  }
}

// Single-instance deploys: stop the running version first, start it again on failure.
export async function stopRunning(slug: string, log: ReturnType<typeof logTo>): Promise<string[]> {
  const stopped: string[] = [];
  for (const c of await appContainers(slug)) {
    if (c.state !== 'running') continue;
    log.line(`[hangar] single instance: stopping ${c.name} before the new version starts`);
    const r = await run('docker', ['stop', '-t', '30', c.name], { timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(`could not stop ${c.name}: ${tail(r.stderr)}`);
    stopped.push(c.name);
  }
  return stopped;
}

export async function startAgain(names: string[], log: ReturnType<typeof logTo>) {
  for (const n of names) {
    const r = await run('docker', ['start', n], { timeoutMs: 120_000 });
    log.line(r.code === 0 ? `[hangar] started ${n} again` : `[hangar] could not start ${n} again: ${tail(r.stderr)}`);
  }
}

export async function healthCheck(
  name: string,
  hostPort: number,
  healthPath: string,
  log: ReturnType<typeof logTo>,
  timeoutMs = 90_000,
) {
  const until = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < until) {
    const st = await run('docker', ['inspect', '-f', '{{.State.Running}} {{.State.ExitCode}}', name], {
      timeoutMs: 10_000,
    });
    if (!st.stdout.startsWith('true')) {
      const logs = await run('docker', ['logs', '--tail', '40', name], { timeoutMs: 10_000 });
      log.line('[hangar] the app exited during start-up. Its last output:');
      log.line(logs.stdout + logs.stderr);
      throw new Error(`the app exited during start-up (exit code ${st.stdout.split(' ')[1]?.trim()})`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${hostPort}${healthPath}`, {
        signal: AbortSignal.timeout(5000),
        redirect: 'manual',
      });
      if (res.status < 500) {
        log.line(`[hangar] health check ok: GET ${healthPath} -> ${res.status}`);
        return;
      }
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = (e as Error).message;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  const logs = await run('docker', ['logs', '--tail', '40', name], { timeoutMs: 10_000 });
  log.line(`[hangar] the app did not answer on port ${hostPort}${healthPath} (${last}). Its last output:`);
  log.line(logs.stdout + logs.stderr);
  throw new Error(`the app did not become healthy in ${timeoutMs / 1000}s (${last}); is it listening on $PORT?`);
}
