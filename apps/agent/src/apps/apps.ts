// Apps: any web app from a Git repository, built and run as a container.
//
//   clone (shallow) -> detect -> build with `docker buildx` in a separate,
//   memory-limited BuildKit builder -> start the new version next to the old
//   one on the other port -> health check -> the core switches the proxy and
//   asks us to retire the old container.
//
// Static sites behind a proxy run no container at all: after the build their
// files are copied out of the image and the proxy serves them from disk
// (static-sites.ts). The image is kept for rollbacks.
//
// Build: the repo's Dockerfile if there is one, otherwise Hangar's own
// templates: Node apps (Express, Next.js, …), PHP apps (Laravel, Symfony,
// plain PHP; php.ts) and static sites (with or without a build step).
// Repo code runs inside BuildKit and the app container only: neither gets the
// Docker socket or access to other projects (own network per app).

import fs from 'node:fs/promises';
import path from 'node:path';
import { run, tail } from '../lib/exec.ts';
import { AgentError, HANGAR_HOME } from '../supabase/projects.ts';
import { receiptOf, requireOrigin, requireReceipt } from '../lib/receipts.ts';
import { deleteSites, ensureSite, pruneSites } from './static-sites.ts';
import { pruneSecretFiles } from './secret-files.ts';
import { deleteFolders } from './folders.ts';
import { parseCpus } from '../lib/cpus.ts';
import { foldersOfApp } from '../failover/volumes.ts';
import { isProtected, setDesired, store, whileChanging } from '../failover/local.ts';
import { frameworkEnv } from './php.ts';
import {
  notRestoring,
  restoring,
  validateNetworks,
  appDir,
  writeEnvFiles,
  servesFiles,
  appContainers,
  imageName,
} from './common.ts';
import { building, logTo, KEEP_IMAGES } from './deploy.ts';
import { validateEnv, readAppEnv } from './env.ts';
import { createContainer, stopRunning, startContainer, healthCheck, startAgain } from './container.ts';
export { APP_SLUG_RE, appDir, notRestoring, appContainers } from './common.ts';
export { parseEnvText, validateEnv, readAppEnv, writeAppEnv } from './env.ts';
export { detect } from './detect.ts';
export { type DeployInput, validateDeploy, checkoutCommit, deployApp, stopBuilder } from './deploy.ts';
export { containerArgs, createContainer, holdsPort } from './container.ts';

// buildx keeps its builder list in the CLI config; keep it on the host disk.
process.env.DOCKER_CONFIG ??= path.join(HANGAR_HOME, '.docker');

/** The framework an image was built for (its label), for the variables it needs. */
export async function imageFramework(image: string): Promise<string | null> {
  const r = await run('docker', ['image', 'inspect', '-f', '{{index .Config.Labels "hangar.framework"}}', image], {
    timeoutMs: 20_000,
  });
  const f = r.stdout.trim();
  return r.code === 0 && /^[a-z]{1,20}$/.test(f) ? f : null;
}

/** The restore of an app's folders: never during a deploy, and no deploy during it. */
export async function whileRestoring<T>(slug: string, fn: () => Promise<T>): Promise<T> {
  notRestoring(slug);
  if (building.has(slug)) throw new AgentError(409, 'a deploy of this app is still running', 'APP_DEPLOY_RUNNING');
  building.add(slug);
  restoring.add(slug);
  try {
    return await fn();
  } finally {
    restoring.delete(slug);
    building.delete(slug);
  }
}

export type RunImageInput = {
  deployId: number;
  image: string;
  hostPort: number;
  containerPort: number;
  memory?: string;
  cpus?: number | string;
  healthPath?: string;
  extraEnv?: Record<string, string>;
  networks?: string[];
  single?: boolean;
};

// Start an earlier image again (rollback), with the current env.
export function runImage(slug: string, input: RunImageInput) {
  return whileChanging(slug, () => startImage(slug, input), false);
}

/** Its container from an image that is here, not started (failover.ts). */
export async function createFromImage(slug: string, input: RunImageInput) {
  if (!new RegExp(`^hangar-app/${slug}:\\d+$`).test(input.image)) throw new AgentError(400, 'invalid image');
  if (input.extraEnv) validateEnv(input.extraEnv);
  validateNetworks(input.networks);
  const workDir = path.join(appDir(slug), 'work', `copy-${input.deployId}`);
  await fs.mkdir(workDir, { recursive: true, mode: 0o700 });
  try {
    const files = await writeEnvFiles(
      workDir,
      frameworkEnv(await imageFramework(input.image), { ...(input.extraEnv ?? {}), ...(await readAppEnv(slug)) }),
    );
    return await createContainer(slug, input.deployId, input.image, {
      hostPort: input.hostPort,
      containerPort: input.containerPort,
      memory: input.memory ?? '512m',
      cpus: input.cpus,
      envFile: files.runFile,
      networks: input.networks,
      restart: 'no',
    });
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

async function startImage(slug: string, input: RunImageInput) {
  notRestoring(slug);
  if (!new RegExp(`^hangar-app/${slug}:\\d+$`).test(input.image)) throw new AgentError(400, 'invalid image');
  parseCpus(input.cpus);
  if (input.extraEnv) validateEnv(input.extraEnv);
  validateNetworks(input.networks);
  const dir = appDir(slug);
  const workDir = path.join(dir, 'work', `run-${input.deployId}`);
  await fs.mkdir(workDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(dir, 'builds'), { recursive: true, mode: 0o700 });
  const log = logTo(path.join(dir, 'builds', `${input.deployId}.log`));
  let started: string | null = null;
  let stopped: string[] = [];
  try {
    if ((await run('docker', ['image', 'inspect', input.image], { timeoutMs: 20_000 })).code !== 0)
      throw new Error('that image is no longer kept');
    log.line(`[hangar] starting ${input.image} again (rollback)`);
    const files = await writeEnvFiles(
      workDir,
      frameworkEnv(await imageFramework(input.image), { ...(input.extraEnv ?? {}), ...(await readAppEnv(slug)) }),
    );
    if (input.single) stopped = await stopRunning(slug, log);
    started = await startContainer(slug, input.deployId, input.image, {
      hostPort: input.hostPort,
      containerPort: input.containerPort,
      memory: input.memory ?? '512m',
      cpus: input.cpus,
      envFile: files.runFile,
      networks: input.networks,
    });
    await healthCheck(started, input.hostPort, input.healthPath ?? '/', log);
    return { container: started };
  } catch (e) {
    log.line(`[hangar] FAILED: ${(e as Error).message}`);
    if (started) await run('docker', ['rm', '-f', started], { timeoutMs: 60_000 });
    if (stopped.length) await startAgain(stopped, log);
    throw new AgentError(422, (e as Error).message);
  } finally {
    await log.close();
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

// A static site's files for a rollback (extracted again from the kept image if pruned).
export async function prepareStatic(slug: string, image: string) {
  appDir(slug);
  if (!servesFiles()) throw new AgentError(409, 'static files need a proxy managed by Hangar');
  return ensureSite(slug, image);
}

/** The port of 127.0.0.1 a container is (or would be) reached at. */
export async function hostPortOf(container: string): Promise<number | null> {
  const r = await run('docker', ['inspect', '-f', '{{json .HostConfig.PortBindings}}', container], {
    timeoutMs: 20_000,
  });
  const port = Number(/"HostPort":"(\d+)"/.exec(r.stdout)?.[1]);
  return port || null;
}

// After the proxy points at `keep` (a container, or '' for a static site):
// remove other containers, prune images and static site directories.
export async function activate(
  slug: string,
  keep: string,
  keepImages: string[] = [],
  keepSites?: number[],
  deploy?: number,
) {
  appDir(slug);
  // Before the others go: from here on this is what the failover guard keeps running.
  await setDesired(slug, {
    container: keep || null,
    port: keep ? await hostPortOf(keep) : null,
    stopped: false,
    ...(isProtected(slug) ? { folders: await foldersOfApp(slug) } : {}),
    ...(Number.isInteger(deploy) ? { deploy } : {}),
  });
  for (const c of await appContainers(slug))
    if (c.name !== keep) await run('docker', ['rm', '-f', c.name], { timeoutMs: 60_000 });
  const imgs = await run('docker', ['image', 'ls', `hangar-app/${slug}`, '--format', '{{.Tag}}'], {
    timeoutMs: 30_000,
  });
  const tags = imgs.stdout
    .split('\n')
    .filter((t) => /^\d+$/.test(t))
    .map(Number)
    .sort((a, b) => b - a);
  const protect = new Set(keepImages);
  for (const t of tags.slice(KEEP_IMAGES)) {
    const img = imageName(slug, t);
    if (!protect.has(img)) await run('docker', ['image', 'rm', img], { timeoutMs: 60_000 });
  }
  if (Array.isArray(keepSites))
    await pruneSites(
      slug,
      keepSites.filter((x) => Number.isInteger(x)),
    );
  await pruneSecretFiles(slug);
  return { kept: keep };
}

export async function appAction(slug: string, act: string, container: string) {
  notRestoring(slug); // also a stop: the restore starts what it stopped
  if (!/^hangar-app-[a-z0-9-]+-\d+$/.test(container)) throw new AgentError(400, 'invalid container');
  const cmd = { stop: 'stop', start: 'start', restart: 'restart' }[act];
  if (!cmd) throw new AgentError(400, 'unknown action');
  return whileChanging(slug, async () => {
    const r = await run('docker', [cmd, container], { timeoutMs: 120_000 });
    if (r.code !== 0) throw new AgentError(500, tail(r.stderr));
    if (isProtected(slug) && store.desired(slug)?.container === container)
      await setDesired(slug, { stopped: cmd === 'stop' });
    return { ok: true };
  });
}

export async function deleteApp(slug: string, receipt?: unknown, origin?: unknown) {
  const dir = appDir(slug);
  await requireReceipt(dir, receiptOf(receipt));
  await requireOrigin(dir, receiptOf(origin));
  // A build still running would start its container after the removal (a
  // move that gave up on a slow deploy asks again later).
  if (building.has(slug)) throw new AgentError(409, 'a deploy of this app is still running', 'APP_DEPLOY_RUNNING');
  for (const c of await appContainers(slug)) await run('docker', ['rm', '-f', c.name], { timeoutMs: 60_000 });
  // Workers and running cron jobs (jobs.ts).
  const jobs = await run('docker', ['ps', '-aq', '--filter', `label=hangar.appjob=${slug}`], { timeoutMs: 30_000 });
  for (const id of jobs.stdout.split('\n').filter(Boolean))
    await run('docker', ['rm', '-f', id], { timeoutMs: 60_000 });
  await deleteFolders(slug);
  const imgs = await run('docker', ['image', 'ls', `hangar-app/${slug}`, '--format', '{{.Repository}}:{{.Tag}}'], {
    timeoutMs: 30_000,
  });
  for (const i of imgs.stdout.split('\n').filter(Boolean))
    await run('docker', ['image', 'rm', i], { timeoutMs: 60_000 });
  await run('docker', ['network', 'rm', `hangar-app-${slug}`], { timeoutMs: 30_000 });
  await deleteSites(slug);
  await fs.rm(dir, { recursive: true, force: true });
  return { deleted: slug };
}

export async function buildLog(slug: string, id: number, offset: number) {
  const file = path.join(appDir(slug), 'builds', `${Number(id)}.log`);
  try {
    const fh = await fs.open(file, 'r');
    try {
      const { size } = await fh.stat();
      const start = Math.max(0, Math.min(offset || 0, size));
      const len = Math.min(size - start, 512 * 1024);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, start);
      return { text: buf.toString('utf8'), offset: start + len, size };
    } finally {
      await fh.close();
    }
  } catch {
    return { text: '', offset: 0, size: 0 };
  }
}

export async function appLogs(slug: string, container: string, lines: number) {
  if (!new RegExp(`^hangar-app-${slug}-\\d+$`).test(container)) throw new AgentError(400, 'invalid container');
  const r = await run(
    'docker',
    ['logs', '--timestamps', '--tail', String(Math.min(Math.max(lines || 200, 1), 2000)), container],
    { timeoutMs: 30_000 },
  );
  return { text: (r.stdout + r.stderr).slice(-500_000) };
}
