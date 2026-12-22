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
import { hardeningArgs } from './hardening.ts';
import { createWriteStream, existsSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { run, tail } from './exec.ts';
import { AgentError, HANGAR_HOME } from './projects.ts';
import { receiptOf, requireOrigin, requireReceipt, writeReceipt } from './receipts.ts';
import { deleteSites, ensureSite, extractSite, pruneSites } from './static-sites.ts';
import { pruneSecretFiles, secretMounts } from './secret-files.ts';
import { appFolders, deleteFolders, folderMounts, parseFolders, useFolders, writeFolders } from './folders.ts';
import { cpusArgs, parseCpus } from './cpus.ts';
import { foldersOfApp } from './failover-volumes.ts';
import { isProtected, restartPolicy, setDesired, store, whileChanging } from './failover-local.ts';
import { agentConfig } from './config.ts';
import { SLUG_RE } from './patterns.ts';
import {
  defaultRelease,
  frameworkEnv,
  isLaravel,
  isPhp,
  newAppKey,
  PHP_PORT,
  phpApp,
  phpDockerfile,
  phpIgnore,
  type FrontEnd,
} from './php.ts';

const APPS = path.join(HANGAR_HOME, 'apps');
const BUILDER = 'hangar-builder';
const BUILD_MEMORY = agentConfig().buildMemory;
const KEEP_IMAGES = 5;
export const APP_SLUG_RE = SLUG_RE;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PUBLIC_BUILD_ARG_RE = /^(NEXT_PUBLIC_|VITE_|PUBLIC_|REACT_APP_|NUXT_PUBLIC_)/;

// buildx keeps its builder list in the CLI config; keep it on the host disk.
process.env.DOCKER_CONFIG ??= path.join(HANGAR_HOME, '.docker');

export function appDir(slug: string) {
  if (!APP_SLUG_RE.test(slug)) throw new AgentError(400, 'invalid app slug');
  return path.join(APPS, slug);
}

// ---------------- env ----------------

export function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    const k = line.slice(0, i);
    if (ENV_KEY_RE.test(k)) out[k] = line.slice(i + 1);
  }
  return out;
}

export function validateEnv(values: Record<string, unknown>) {
  for (const [k, v] of Object.entries(values)) {
    if (!ENV_KEY_RE.test(k)) throw new AgentError(400, `invalid variable name: ${k}`);
    if (typeof v !== 'string' || /[\r\n\0]/.test(v)) throw new AgentError(400, `${k}: value must be one line`);
    if (v.length > 32_000) throw new AgentError(400, `${k}: value too long`);
  }
}

export async function readAppEnv(slug: string): Promise<Record<string, string>> {
  try {
    return parseEnvText(await fs.readFile(path.join(appDir(slug), 'env'), 'utf8'));
  } catch {
    return {};
  }
}

// receipt: a move's first write on this server. The app's folder must not
// be here yet; it is created and marked as that move's copy (receipts.ts).
export async function writeAppEnv(slug: string, values: Record<string, unknown>, receipt?: unknown) {
  validateEnv(values);
  const own = receiptOf(receipt);
  const dir = appDir(slug);
  if (own) {
    await fs.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
    await fs.mkdir(dir, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'EEXIST') throw new AgentError(409, `app ${slug} is already on this server`);
      throw e;
    });
    await writeReceipt(dir, own);
  }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const text = Object.entries(values)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const tmp = path.join(dir, `env.tmp-${process.pid}`);
  await fs.writeFile(tmp, text + (text ? '\n' : ''), { mode: 0o600 });
  await fs.rename(tmp, path.join(dir, 'env'));
  return { keys: Object.keys(values) };
}

// ---------------- detection + templates ----------------

type Plan = {
  kind: 'dockerfile' | 'node' | 'php' | 'static';
  dockerfile: string; // path of the Dockerfile to use
  containerPort: number | null; // null: from the image (EXPOSE) or 3000
  summary: string;
  framework?: string; // for the panel's logo: nextjs, node, laravel, php, vite, react, html, docker
};

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

async function readJson(file: string): Promise<any> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

function nodeImage(pkg: any) {
  const m = /(\d+)/.exec(String(pkg?.engines?.node ?? ''));
  const major = m ? Number(m[1]) : 22;
  return `node:${[18, 20, 22, 24].includes(major) ? major : 22}-alpine`;
}

function packageManager(ctx: string): { install: string; run: (s: string) => string; name: string } {
  if (existsSync(path.join(ctx, 'pnpm-lock.yaml')))
    return { name: 'pnpm', install: 'pnpm install --frozen-lockfile', run: (s) => `pnpm run ${s}` };
  if (existsSync(path.join(ctx, 'yarn.lock')))
    return { name: 'yarn', install: 'yarn install --frozen-lockfile', run: (s) => `yarn run ${s}` };
  if (existsSync(path.join(ctx, 'bun.lockb')) || existsSync(path.join(ctx, 'bun.lock')))
    return { name: 'npm', install: 'npm install', run: (s) => `npm run ${s}` };
  if (existsSync(path.join(ctx, 'package-lock.json')))
    return { name: 'npm', install: 'npm ci', run: (s) => `npm run ${s}` };
  return { name: 'npm', install: 'npm install', run: (s) => `npm run ${s}` };
}

// Build env reaches RUN steps as a BuildKit secret (not stored in layers).
const WITH_ENV = `[ -f /run/secrets/buildenv ] && . /run/secrets/buildenv;`;
const SECRET = '--mount=type=secret,id=buildenv,required=false';

const STATIC_CADDYFILE = `:80 {
\troot * /srv
\tencode gzip zstd
\ttry_files {path} {path}/ {path}.html /index.html
\tfile_server
}`;

// url: the app's public address, for frameworks that keep it in a setting.
export async function detect(
  ctx: string,
  buildType: string,
  workDir: string,
  outputDir: string,
  url?: string,
): Promise<Plan> {
  const has = (f: string) => existsSync(path.join(ctx, f));
  if ((buildType === 'auto' && has('Dockerfile')) || buildType === 'dockerfile') {
    if (!has('Dockerfile')) throw new AgentError(400, 'build type is "dockerfile" but the repo has no Dockerfile');
    return {
      kind: 'dockerfile',
      dockerfile: path.join(ctx, 'Dockerfile'),
      containerPort: null,
      summary: 'Dockerfile from the repository',
      framework: 'docker',
    };
  }
  const pkg = has('package.json') ? await readJson(path.join(ctx, 'package.json')) : null;
  if (has('package.json') && !pkg) throw new AgentError(400, 'package.json is not valid JSON');
  const df = path.join(workDir, 'Dockerfile.hangar');
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  const scripts = pkg?.scripts ?? {};
  const outDirs = outputDir ? [outputDir] : ['dist', 'build', 'out', 'public', '.'];
  if (outputDir && (outputDir.includes('..') || outputDir.startsWith('/')))
    throw new AgentError(400, 'invalid output directory');

  const hasIgnore = has('.dockerignore');
  const ignore = (text: string) => (hasIgnore ? undefined : fs.writeFile(path.join(ctx, '.dockerignore'), text));

  // A "start" that only runs a dev server (CRA, Vite, Angular, Vue CLI…)
  // means a front-end app: build it and serve the files.
  const devServerStart =
    /^\s*(react-scripts start|vite(\s|$)|ng serve|vue-cli-service serve|parcel(\s|$)|webpack(-dev-server| serve))/.test(
      scripts.start ?? '',
    );
  const isNodeServer =
    pkg &&
    buildType !== 'static' &&
    buildType !== 'php' &&
    ((scripts.start && !devServerStart) || deps.next || buildType === 'node');

  // PHP: Laravel first (its package.json only builds the front end); other
  // PHP only when the repository is not a Node server.
  if (buildType === 'php' || (buildType === 'auto' && (isLaravel(ctx) || (isPhp(ctx) && !isNodeServer)))) {
    if (!isPhp(ctx))
      throw new AgentError(400, 'build type is "php" but the repo has no composer.json and no index.php');
    const app = await phpApp(ctx, outputDir).catch((e) => {
      throw new AgentError(400, (e as Error).message);
    });
    const buildScript = ['build', 'production', 'prod'].find((s) => scripts[s]);
    let frontEnd: FrontEnd | null = null;
    if (pkg && buildScript) {
      const pm = packageManager(ctx);
      // Next to PHP, which is Debian: not the Alpine image.
      frontEnd = { image: nodeImage(pkg).replace('-alpine', '-slim'), install: pm.install, build: pm.run(buildScript) };
    }
    await ignore(phpIgnore(app));
    await fs.writeFile(df, phpDockerfile(app, { secret: SECRET, withEnv: WITH_ENV, shq, frontEnd, url }));
    return {
      kind: 'php',
      dockerfile: df,
      containerPort: PHP_PORT,
      summary: `PHP ${app.version} (${app.framework === 'laravel' ? 'Laravel' : app.symfony ? 'Symfony' : 'plain'}, FrankenPHP${frontEnd ? ', front end built with Node' : ''}), web root /${app.root}`,
      framework: app.framework,
    };
  }

  await ignore('node_modules\n.git\n.next\n.env*\n');
  if (isNodeServer) {
    const pm = packageManager(ctx);
    const start = scripts.start ? pm.run('start') : 'npx next start';
    await fs.writeFile(
      df,
      [
        '# syntax=docker/dockerfile:1',
        `FROM ${nodeImage(pkg)}`,
        'WORKDIR /app',
        'RUN corepack enable 2>/dev/null || true',
        'COPY . .',
        `RUN ${SECRET} sh -c ${shq(`${WITH_ENV} ${pm.install}`)}`,
        scripts.build ? `RUN ${SECRET} sh -c ${shq(`${WITH_ENV} ${pm.run('build')}`)}` : '',
        'ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0',
        'EXPOSE 3000',
        `CMD ["sh", "-c", ${JSON.stringify(start)}]`,
        '',
      ]
        .filter((l) => l !== '')
        .join('\n'),
    );
    return {
      kind: 'node',
      dockerfile: df,
      containerPort: 3000,
      summary: `Node (${deps.next ? 'Next.js' : 'server'}, ${pm.name}, ${nodeImage(pkg)})`,
      framework: deps.next ? 'nextjs' : 'node',
    };
  }

  if (pkg && scripts.build) {
    const pm = packageManager(ctx);
    const pick = outDirs
      .map((d) => `if [ -f ${shq(d)}/index.html ]; then cp -r ${shq(d)}/. /site/; exit 0; fi;`)
      .join(' ');
    await fs.writeFile(
      df,
      [
        '# syntax=docker/dockerfile:1',
        `FROM ${nodeImage(pkg)} AS build`,
        'WORKDIR /app',
        'RUN corepack enable 2>/dev/null || true',
        'COPY . .',
        `RUN ${SECRET} sh -c ${shq(`${WITH_ENV} ${pm.install} && ${pm.run('build')}`)}`,
        `RUN mkdir /site && sh -c ${shq(`${pick} echo "no index.html found in: ${outDirs.join(', ')}" >&2; exit 1`)}`,
        'FROM caddy:2.11.9-alpine',
        'COPY --from=build /site /srv',
        `RUN printf '%s\\n' ${STATIC_CADDYFILE.split('\n').map(shq).join(' ')} > /etc/caddy/Caddyfile`,
        'EXPOSE 80',
        '',
      ].join('\n'),
    );
    return {
      kind: 'static',
      dockerfile: df,
      containerPort: 80,
      summary: `static site (built with ${pm.name}, served by Caddy)`,
      framework: deps.vite ? 'vite' : deps.react ? 'react' : 'html',
    };
  }

  const root = outputDir || '.';
  if (existsSync(path.join(ctx, root, 'index.html'))) {
    await fs.writeFile(
      df,
      [
        '# syntax=docker/dockerfile:1',
        'FROM caddy:2.11.9-alpine',
        `COPY ${root === '.' ? '.' : root} /srv`,
        `RUN printf '%s\\n' ${STATIC_CADDYFILE.split('\n').map(shq).join(' ')} > /etc/caddy/Caddyfile`,
        'EXPOSE 80',
        '',
      ].join('\n'),
    );
    return {
      kind: 'static',
      dockerfile: df,
      containerPort: 80,
      summary: 'static site (served by Caddy)',
      framework: 'html',
    };
  }
  throw new AgentError(
    400,
    'could not detect how to build this repo: add a Dockerfile, a package.json with a "start" or "build" script, a composer.json, or an index.php or index.html',
  );
}

// ---------------- processes with a log file ----------------

function logTo(file: string) {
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

const PROXY_MODE = agentConfig().proxyMode;
const servesFiles = () => PROXY_MODE === 'nginx' || PROXY_MODE === 'caddy';

const SVC_NET_RE = /^hangar-svc-[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
function validateNetworks(n: unknown) {
  if (n === undefined) return;
  if (!Array.isArray(n) || n.length > 10 || n.some((x) => typeof x !== 'string' || !SVC_NET_RE.test(x)))
    throw new AgentError(400, 'invalid networks');
}

const containerName = (slug: string, id: number) => `hangar-app-${slug}-${id}`;
const imageName = (slug: string, id: number) => `hangar-app/${slug}:${id}`;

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

/** The framework an image was built for (its label), for the variables it needs. */
export async function imageFramework(image: string): Promise<string | null> {
  const r = await run('docker', ['image', 'inspect', '-f', '{{index .Config.Labels "hangar.framework"}}', image], {
    timeoutMs: 20_000,
  });
  const f = r.stdout.trim();
  return r.code === 0 && /^[a-z]{1,20}$/.test(f) ? f : null;
}

async function writeEnvFiles(workDir: string, env: Record<string, string>) {
  // docker run --env-file: KEY=VALUE as-is. Build secret: sourced by sh.
  const runFile = path.join(workDir, 'run.env');
  const buildFile = path.join(workDir, 'build.env');
  await fs.writeFile(
    runFile,
    Object.entries(env)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n') + '\n',
    { mode: 0o600 },
  );
  await fs.writeFile(
    buildFile,
    Object.entries(env)
      .map(([k, v]) => `export ${k}=${shq(v)}`)
      .join('\n') + '\n',
    { mode: 0o600 },
  );
  return { runFile, buildFile };
}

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

async function startContainer(slug: string, id: number, image: string, opts: RunOpts) {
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
async function stopRunning(slug: string, log: ReturnType<typeof logTo>): Promise<string[]> {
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
async function startAgain(names: string[], log: ReturnType<typeof logTo>) {
  for (const n of names) {
    const r = await run('docker', ['start', n], { timeoutMs: 120_000 });
    log.line(r.code === 0 ? `[hangar] started ${n} again` : `[hangar] could not start ${n} again: ${tail(r.stderr)}`);
  }
}

async function healthCheck(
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

const building = new Set<string>();

// Apps whose folders are being replaced: nothing of theirs starts meanwhile
// (a job, a worker, the app itself would run on half of the data).
const restoring = new Set<string>();
export function notRestoring(slug: string) {
  if (restoring.has(slug))
    throw new AgentError(409, 'the persistent folders of this app are being restored', 'APP_FOLDERS_BUSY');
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
    const { fromImages, digestOf } = await import('./baseimages.ts');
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

export async function appContainers(slug: string) {
  const r = await run(
    'docker',
    [
      'ps',
      '-a',
      '--filter',
      `label=hangar.app=${slug}`,
      '--format',
      '{{.Names}}\t{{.State}}\t{{.Label "hangar.deploy"}}',
    ],
    {
      timeoutMs: 30_000,
    },
  );
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [name, state, deploy] = l.split('\t');
      return { name, state, deploy: Number(deploy) };
    });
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

// Stop the BuildKit builder when no build is waiting (it uses a few hundred
// MB while idle; the next build starts it again in seconds).
export async function stopBuilder() {
  if (building.size) return { stopped: false };
  const r = await run('docker', ['buildx', 'stop', BUILDER], { timeoutMs: 60_000 });
  return { stopped: r.code === 0 };
}
