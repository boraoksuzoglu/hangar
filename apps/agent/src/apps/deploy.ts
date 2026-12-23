// Building an app and putting it live.

import fs from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { run, tail } from '../lib/exec.ts';
import { AgentError } from '../supabase/projects.ts';
import { extractSite } from './static-sites.ts';
import { appFolders, parseFolders, useFolders, writeFolders } from './folders.ts';
import { parseCpus } from '../lib/cpus.ts';
import { whileChanging } from '../failover/local.ts';
import { agentConfig } from '../lib/config.ts';
import { defaultRelease, frameworkEnv, newAppKey } from './php.ts';
import { validateEnv, readAppEnv, writeAppEnv } from './env.ts';
import { validateNetworks, notRestoring, appDir, imageName, writeEnvFiles, servesFiles } from './common.ts';
import { detect } from './detect.ts';
import { createContainer, stopRunning, startContainer, healthCheck, startAgain } from './container.ts';

const BUILDER = 'hangar-builder';

const BUILD_MEMORY = agentConfig().buildMemory;

export const KEEP_IMAGES = 5;

const PUBLIC_BUILD_ARG_RE = /^(NEXT_PUBLIC_|VITE_|PUBLIC_|REACT_APP_|NUXT_PUBLIC_)/;

// ---------------- processes with a log file ----------------

export function logTo(file: string) {
  const stream = createWriteStream(file, { flags: 'a', mode: 0o600 });
  return {
    line: (s: string) => stream.write(`${s}\n`),
    close: () => new Promise<void>((r) => stream.end(r)),
    stream,
  };
}

function runLogged(
  cmd: string,
  args: string[],
  log: ReturnType<typeof logTo>,
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
) {
  return new Promise<number>((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => log.stream.write(d));
    child.stderr.on('data', (d) => log.stream.write(d));
    const t = opts.timeoutMs
      ? setTimeout(() => {
          log.line(`[hangar] timeout after ${Math.round(opts.timeoutMs! / 60000)} min`);
          child.kill('SIGTERM');
        }, opts.timeoutMs)
      : undefined;
    child.on('close', (code) => {
      if (t) clearTimeout(t);
      resolve(code ?? -1);
    });
    child.on('error', (e) => {
      log.line(`[hangar] ${e.message}`);
      resolve(-1);
    });
  });
}

async function ensureBuilder() {
  const r = await run('docker', ['buildx', 'inspect', BUILDER], { timeoutMs: 30_000 });
  if (r.code === 0) return;
  const c = await run(
    'docker',
    [
      'buildx',
      'create',
      '--name',
      BUILDER,
      '--driver',
      'docker-container',
      '--driver-opt',
      `memory=${BUILD_MEMORY},cpu-shares=256`,
    ],
    { timeoutMs: 60_000 },
  );
  if (c.code !== 0) throw new AgentError(500, `could not create the build environment: ${tail(c.stderr)}`);
}

// ---------------- deploy ----------------

export type DeployInput = {
  deployId: number;
  // git: clone repoUrl; upload: the files kept on the server (source.ts).
  source?: 'git' | 'upload';
  repoUrl: string;
  branch: string;
  rootDir?: string;
  outputDir?: string;
  buildType?: 'auto' | 'dockerfile' | 'node' | 'php' | 'static';
  containerPort?: number | null;
  hostPort: number;
  memory?: string;
  cpus?: number | string; // CPU limit in cores (docker --cpus); none when absent
  healthPath?: string;
  gitToken?: string;
  extraEnv?: Record<string, string>; // e.g. linked Supabase project; not stored
  networks?: string[]; // linked one-click services (hangar-svc-<slug>)
  // Static sites: serve the files from the proxy instead of a container
  // (the app has a domain; only with a proxy Hangar manages).
  staticFiles?: boolean;
  // Single instance: the running version is stopped before the new one starts
  // (apps with in-process schedulers must never run twice). Brief downtime;
  // if the new version fails, the old one is started again.
  single?: boolean;
  // Git: build exactly this commit of the branch (a push that waited for its
  // GitHub checks), even if the branch has moved on since.
  commit?: string;
  // Runs once from the new image before it starts (database migrations); if it
  // fails, the deploy fails and the old version stays. Absent: the framework's
  // own (Laravel: migrate), '' = none.
  releaseCommand?: string;
  // The app's public address (https://…), for frameworks that need it (APP_URL).
  url?: string;
  // Failover: built and created here, but not started (failover.ts); the
  // other server runs it.
  copy?: boolean;
  // Folders a deploy keeps (folders.ts); not for static sites.
  folders?: string[];
  // Lines for the top of the build log (why it deploys now).
  notes?: string[];
};

export function validateDeploy(i: DeployInput) {
  if (!Number.isInteger(i.deployId) || i.deployId < 1) throw new AgentError(400, 'invalid deployId');
  if (i.source !== 'upload') {
    if (!/^https:\/\/[^\s'"@]+$/.test(i.repoUrl ?? '')) throw new AgentError(400, 'repository URL must be https://');
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(i.branch ?? '') || i.branch.startsWith('-'))
      throw new AgentError(400, 'invalid branch');
  }
  for (const d of [i.rootDir, i.outputDir])
    if (d && (!/^[A-Za-z0-9._/-]+$/.test(d) || d.split('/').includes('..')))
      throw new AgentError(400, 'invalid directory');
  if (!Number.isInteger(i.hostPort) || i.hostPort < 1024) throw new AgentError(400, 'invalid host port');
  if (i.containerPort != null && (!Number.isInteger(i.containerPort) || i.containerPort < 1 || i.containerPort > 65535))
    throw new AgentError(400, 'invalid container port');
  if (i.memory && !/^\d+[mg]$/.test(i.memory)) throw new AgentError(400, 'invalid memory limit');
  parseCpus(i.cpus);
  if (i.healthPath && !/^\/[^\s]*$/.test(i.healthPath)) throw new AgentError(400, 'invalid health path');
  if (i.single !== undefined && typeof i.single !== 'boolean') throw new AgentError(400, 'invalid single');
  if (
    i.commit !== undefined &&
    (typeof i.commit !== 'string' || !/^[0-9a-f]{40}$/.test(i.commit) || i.source === 'upload')
  )
    throw new AgentError(400, 'invalid commit');
  if (
    i.notes !== undefined &&
    (!Array.isArray(i.notes) || i.notes.length > 5 || i.notes.some((n) => typeof n !== 'string' || n.length > 500))
  )
    throw new AgentError(400, 'invalid notes');
  if (i.releaseCommand !== undefined && (typeof i.releaseCommand !== 'string' || i.releaseCommand.length > 4000))
    throw new AgentError(400, 'invalid release command');
  // Written into a Dockerfile: a plain origin only.
  if (i.url !== undefined && (typeof i.url !== 'string' || !/^https?:\/\/[a-z0-9.-]+(:\d+)?$/.test(i.url)))
    throw new AgentError(400, 'invalid url');
  parseFolders(i.folders);
  if (i.extraEnv) validateEnv(i.extraEnv);
  validateNetworks(i.networks);
}

export const building = new Set<string>();

/** Check out one commit in a shallow clone (fetched by SHA if the branch has moved on). */
export async function checkoutCommit(src: string, commit: string, env: NodeJS.ProcessEnv = process.env) {
  const head = (await run('git', ['-C', src, 'rev-parse', 'HEAD'], { env, timeoutMs: 10_000 })).stdout.trim();
  if (head === commit) return;
  const f = await run('git', ['-C', src, 'fetch', '--quiet', '--depth', '1', 'origin', commit], {
    env,
    timeoutMs: 5 * 60_000,
  });
  if (f.code !== 0) throw new Error(`commit ${commit.slice(0, 12)} could not be fetched: ${tail(f.stderr, 3)}`);
  const c = await run(
    'git',
    ['-C', src, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', commit],
    { env, timeoutMs: 60_000 },
  );
  if (c.code !== 0) throw new Error(`git checkout ${commit.slice(0, 12)} failed: ${tail(c.stderr, 3)}`);
}

export function deployApp(slug: string, input: DeployInput) {
  return input.copy === true
    ? buildAndStart(slug, input)
    : whileChanging(slug, () => buildAndStart(slug, input), false);
}

async function buildAndStart(slug: string, input: DeployInput) {
  validateDeploy(input);
  notRestoring(slug);
  if (building.has(slug)) throw new AgentError(409, 'a deploy of this app is already running');
  building.add(slug);
  const dir = appDir(slug);
  const workDir = path.join(dir, 'work', String(input.deployId));
  await fs.mkdir(path.join(dir, 'builds'), { recursive: true, mode: 0o700 });
  const log = logTo(path.join(dir, 'builds', `${input.deployId}.log`));
  const image = imageName(slug, input.deployId);
  let foldersBefore: string[] | null = null;
  let started: string | null = null;
  let stopped: string[] = [];
  try {
    for (const n of input.notes ?? []) log.line(`[hangar] ${n.replace(/[\r\n]+/g, ' ')}`);
    await fs.rm(workDir, { recursive: true, force: true });
    await fs.mkdir(workDir, { recursive: true, mode: 0o700 });

    // 1. source
    const src = path.join(workDir, 'src');
    let commit: string[];
    if (input.source === 'upload') {
      const { sourceDir, sourceHash, listSource } = await import('./source.ts');
      if (!existsSync(sourceDir(slug))) throw new Error('no source uploaded yet (send the files first)');
      const ls = await listSource(slug);
      if (!ls.count) throw new Error('the uploaded source is empty');
      log.line(`[hangar] uploaded source: ${ls.count} files, ${(ls.bytes / 1e6).toFixed(1)} MB`);
      await run('cp', ['-a', sourceDir(slug), src], { timeoutMs: 300_000 });
      commit = [await sourceHash(slug), `upload: ${ls.count} files`];
    } else {
      log.line(`[hangar] cloning ${input.repoUrl} (${input.branch})`);
      const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
      if (input.gitToken) {
        const askpass = path.join(workDir, 'askpass.sh');
        await fs.writeFile(
          askpass,
          '#!/bin/sh\ncase "$1" in Username*) echo x-access-token ;; *) echo "$HANGAR_GIT_TOKEN" ;; esac\n',
          { mode: 0o700 },
        );
        Object.assign(gitEnv, { GIT_ASKPASS: askpass, HANGAR_GIT_TOKEN: input.gitToken });
      }
      const clone = await runLogged(
        'git',
        ['clone', '--depth', '1', '--single-branch', '--branch', input.branch, '--', input.repoUrl, src],
        log,
        {
          env: gitEnv,
          timeoutMs: 5 * 60_000,
        },
      );
      if (clone !== 0) throw new Error('git clone failed (wrong URL or branch, or a private repo without access)');
      if (input.commit) {
        log.line(`[hangar] checking out ${input.commit.slice(0, 12)}`);
        await checkoutCommit(src, input.commit, gitEnv);
      }
      commit = (await run('git', ['-C', src, 'log', '-1', '--format=%H%n%s'], { timeoutMs: 10_000 })).stdout
        .trim()
        .split('\n');
      log.line(`[hangar] commit ${commit[0]?.slice(0, 12)} ${commit[1] ?? ''}`);
      await fs.rm(path.join(src, '.git'), { recursive: true, force: true });
    }

    // 2. plan
    const ctx = path.join(src, input.rootDir ?? '');
    if (!existsSync(ctx)) throw new Error(`directory ${input.rootDir} not found in the source`);
    const plan = await detect(ctx, input.buildType ?? 'auto', workDir, input.outputDir ?? '', input.url);
    log.line(`[hangar] build: ${plan.summary}`);
    // What it is built on, for the weekly "base image updated" check.
    const { fromImages, digestOf } = await import('./base-images.ts');
    const baseImages: Record<string, string> = {};
    for (const ref of await fromImages(plan.dockerfile)) {
      const d = await digestOf(ref);
      if (d) baseImages[ref] = d;
    }

    // 3. build
    // Laravel does not start without a key, and data encrypted with one is lost
    // with it: made once, kept with the app's variables.
    if (plan.framework === 'laravel') {
      const own = await readAppEnv(slug);
      if (!own.APP_KEY && !input.extraEnv?.APP_KEY) {
        await writeAppEnv(slug, { ...own, APP_KEY: newAppKey() });
        log.line("[hangar] APP_KEY was not set: a new one was added to the app's variables");
      }
    }
    // The app's own variables win over generated ones (linked Supabase project).
    const env = frameworkEnv(plan.framework, { ...(input.extraEnv ?? {}), ...(await readAppEnv(slug)) });
    const files = await writeEnvFiles(workDir, env);
    await ensureBuilder();
    const buildArgs = Object.entries(env)
      .filter(([k]) => PUBLIC_BUILD_ARG_RE.test(k))
      .flatMap(([k, v]) => ['--build-arg', `${k}=${v}`]);
    // A rollback re-extracting a static site reads the framework from here.
    if (plan.framework && /^[a-z]{1,20}$/.test(plan.framework))
      buildArgs.push('--label', `hangar.framework=${plan.framework}`);
    const started0 = Date.now();
    const code = await runLogged(
      'docker',
      [
        'buildx',
        'build',
        '--builder',
        BUILDER,
        '--progress',
        'plain',
        '-f',
        plan.dockerfile,
        '-t',
        image,
        '--load',
        '--secret',
        `id=buildenv,src=${files.buildFile}`,
        ...buildArgs,
        ctx,
      ],
      log,
      { timeoutMs: 30 * 60_000 },
    );
    if (code !== 0) throw new Error('build failed (see the build log)');
    log.line(`[hangar] built in ${Math.round((Date.now() - started0) / 1000)}s`);
    const kind = plan.framework ? `${plan.kind}:${plan.framework}` : plan.kind;

    // 4a. static site: files out of the image, served by the proxy.
    if (plan.kind === 'static' && input.staticFiles && servesFiles()) {
      const site = await extractSite(slug, input.deployId, image, plan.framework ?? 'html', (s) => log.line(s));
      log.line(
        `[hangar] static site: ${site.files} files${site.has404 ? ', 404.html' : ''}${site.redirects ? `, ${site.redirects} redirects` : ''}${site.headers ? `, ${site.headers} header rules` : ''}; SPA (auto): ${site.spa ? 'on' : 'off'}`,
      );
      log.line('[hangar] served by the proxy without a container; switching traffic');
      return {
        image,
        container: null,
        static: true,
        site: {
          spa: site.spa,
          has404: site.has404,
          redirects: site.redirects,
          headers: site.headers,
          warnings: site.warnings.length,
        },
        commit: commit[0] ?? '',
        commitMessage: commit[1] ?? '',
        kind,
        containerPort: null,
        // Nothing runs on these images (the proxy serves the files): no
        // "base image updated, redeploy" notices for static sites.
        baseImages: {},
      };
    }

    // 4. the persistent folders, then the release command, while the old
    // version still serves
    foldersBefore = await appFolders(slug);
    await useFolders(slug, parseFolders(input.folders), image, (s) => log.line(s));
    // A copy changes no data: the release command already ran where the app runs.
    const release = input.copy ? '' : (input.releaseCommand ?? defaultRelease(plan.framework, env)).trim();
    if (release) {
      const { runRelease } = await import('./jobs.ts');
      await runRelease(
        slug,
        input.deployId,
        {
          image,
          command: release,
          memory: input.memory ?? '512m',
          cpus: input.cpus,
          networks: input.networks,
        },
        files.runFile,
        (s) => log.line(s),
        (cmd, args, opts) => runLogged(cmd, args, log, opts),
      );
    }

    // 5. start next to the old version + health check
    let containerPort = input.containerPort ?? plan.containerPort;
    if (!containerPort) {
      const exp = await run('docker', ['image', 'inspect', '-f', '{{json .Config.ExposedPorts}}', image], {
        timeoutMs: 20_000,
      });
      const m = /"(\d+)\/tcp"/.exec(exp.stdout);
      containerPort = m ? Number(m[1]) : 3000;
    }
    const result = {
      image,
      static: false,
      commit: commit[0] ?? '',
      commitMessage: commit[1] ?? '',
      kind,
      containerPort,
      baseImages,
    };
    if (input.copy) {
      const container = await createContainer(slug, input.deployId, image, {
        hostPort: input.hostPort,
        containerPort,
        memory: input.memory ?? '512m',
        cpus: input.cpus,
        envFile: files.runFile,
        networks: input.networks,
        restart: 'no',
      });
      log.line('[hangar] ready to take over (not started: the other server runs it)');
      return { ...result, container };
    }
    if (input.single) stopped = await stopRunning(slug, log);
    log.line(`[hangar] starting on 127.0.0.1:${input.hostPort} -> container port ${containerPort}`);
    started = await startContainer(slug, input.deployId, image, {
      hostPort: input.hostPort,
      containerPort,
      memory: input.memory ?? '512m',
      cpus: input.cpus,
      envFile: files.runFile,
      networks: input.networks,
    });
    await healthCheck(started, input.hostPort, input.healthPath ?? '/', log);
    log.line('[hangar] ready; switching traffic');
    return { ...result, container: started };
  } catch (e) {
    log.line(`[hangar] FAILED: ${(e as Error).message}`);
    if (started) await run('docker', ['rm', '-f', started], { timeoutMs: 60_000 });
    if (foldersBefore)
      await writeFolders(slug, foldersBefore).catch((x) =>
        log.line(`[hangar] the list of persistent folders could not be put back: ${(x as Error).message}`),
      );
    if (stopped.length) await startAgain(stopped, log);
    await run('docker', ['image', 'rm', image], { timeoutMs: 60_000 });
    throw e instanceof AgentError ? e : new AgentError(422, (e as Error).message);
  } finally {
    building.delete(slug);
    await log.close();
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

// Stop the BuildKit builder when no build is waiting (it uses a few hundred
// MB while idle; the next build starts it again in seconds).
export async function stopBuilder() {
  if (building.size) return { stopped: false };
  const r = await run('docker', ['buildx', 'stop', BUILDER], { timeoutMs: 60_000 });
  return { stopped: r.code === 0 };
}
