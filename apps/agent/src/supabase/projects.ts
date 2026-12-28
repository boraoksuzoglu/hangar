// Project lifecycle on the Docker host: one official Supabase compose
// project per Hangar project, in $HANGAR_HOME/projects/<slug>.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { run, runOk, tail, withLock } from '../lib/exec.ts';
import { SLUG_RE, generateEnv, parseEnv, patchEnv, urlValues } from './project-env.ts';
import { READABLE_KEYS, WRITABLE_KEYS, validateSetting } from './settings.ts';
import { stampNewProject } from './upgrade.ts';
import { parseCpus } from '../lib/cpus.ts';
import { agentConfig } from '../lib/config.ts';
import { composing, isProjectCopy } from '../failover/local.ts';
import { log } from '../lib/log.ts';
import { DOMAIN_RE } from '../lib/patterns.ts';
import { receiptOf, requireReceipt } from '../lib/receipts.ts';
import { withoutVpn } from '../vpn/networks.ts';

export const HANGAR_HOME = agentConfig().home;
const TEMPLATES = agentConfig().templates;
const PROJECTS = path.join(HANGAR_HOME, 'projects');

/**
 * An error the agent answers with `status` and `{error: message}`. Messages
 * are English. An optional `code` (and `params`) from the core's error
 * catalog (apps/server/src/locales/en/errors.json) lets the core answer that
 * code instead of the generic AGENT_ERROR.
 */
export class AgentError extends Error {
  status: number;
  code?: string;
  params?: Record<string, string | number | boolean>;
  constructor(status: number, message: string, code?: string, params?: Record<string, string | number | boolean>) {
    super(message);
    this.status = status;
    if (code) this.code = code;
    if (params) this.params = params;
  }
}

export function projectDir(slug: string): string {
  if (!SLUG_RE.test(slug)) throw new AgentError(400, 'invalid slug');
  return path.join(PROJECTS, slug);
}

function compose(slug: string, args: string[], timeoutMs = 600_000) {
  return composing(slug, args, () => run('docker', ['compose', ...args], { cwd: projectDir(slug), timeoutMs }));
}

async function composeOk(slug: string, args: string[], timeoutMs = 600_000) {
  const r = await compose(slug, args, timeoutMs);
  if (r.code !== 0) throw new AgentError(500, `docker compose ${args[0]} failed: ${tail(r.stderr || r.stdout)}`);
  return r.stdout;
}

export async function readEnvFile(slug: string): Promise<string> {
  try {
    return await fs.readFile(path.join(projectDir(slug), '.env'), 'utf8');
  } catch {
    throw new AgentError(404, `project ${slug} not found`);
  }
}

async function writeEnvFile(slug: string, text: string) {
  const file = path.join(projectDir(slug), '.env');
  const tmp = `${file}.tmp-${process.pid}`;
  await fs.writeFile(tmp, text, { mode: 0o600 });
  await fs.rename(tmp, file);
}

async function copyDir(src: string, dest: string) {
  await fs.cp(src, dest, { recursive: true });
}

async function chmodReadable(dir: string) {
  // Containers run as non-root users and must read the mounted config files.
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      await fs.chmod(p, 0o755);
      await chmodReadable(p);
    } else if (e.isFile()) {
      const st = await fs.stat(p);
      await fs.chmod(p, st.mode & 0o111 ? 0o755 : 0o644);
    }
  }
}

export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

// cpus: CPU cap in cores per service (HANGAR_CPUS, read by hangar.override.yml).
export type CreateInput = {
  gwPort: number;
  publicUrl: string;
  siteUrl?: string;
  realtime?: boolean;
  components?: Partial<Record<string, boolean>>;
  cpus?: string | number;
};

export async function createProject(slug: string, input: CreateInput) {
  return withLock(slug, async () => {
    const dir = projectDir(slug);
    if (existsSync(dir)) throw new AgentError(409, `project ${slug} already exists`);
    if (!Number.isInteger(input.gwPort) || input.gwPort < 1024 || input.gwPort > 65535)
      throw new AgentError(400, 'invalid port');
    if (!/^https?:\/\/[^\s/]+$/.test(input.publicUrl)) throw new AgentError(400, 'invalid public URL');
    const cpus = parseCpus(input.cpus);

    await fs.mkdir(PROJECTS, { recursive: true, mode: 0o700 });
    await fs.mkdir(dir, { mode: 0o700 });
    try {
      await copyDir(path.join(TEMPLATES, 'supabase/upstream'), dir);
      // Upstream's sample function; projects start with none (as on supabase.com).
      await fs.rm(path.join(dir, 'volumes/functions/hello'), { recursive: true, force: true });
      await fs.copyFile(path.join(TEMPLATES, 'supabase/hangar.override.yml'), path.join(dir, 'hangar.override.yml'));
      await chmodReadable(dir);
      await fs.chmod(dir, 0o700);
      const template = await fs.readFile(path.join(dir, '.env.example'), 'utf8');
      const text = generateEnv(template, {
        slug,
        gwPort: input.gwPort,
        publicUrl: input.publicUrl,
        siteUrl: input.siteUrl,
      });
      // The chosen components (default: Auth, Data API, Storage); postgres-meta starts when needed.
      const want = { ...DEFAULT_COMPONENTS, ...(input.realtime ? { realtime: true } : {}) };
      for (const k of COMPONENTS) if (typeof input.components?.[k] === 'boolean') want[k] = input.components[k]!;
      await writeEnvFile(
        slug,
        patchEnv(text, { ...componentEnv(parseEnv(text), want), ...(cpus ? { HANGAR_CPUS: cpus } : {}) }),
      );
      await fs.rm(path.join(dir, '.env.example'));
      await stampNewProject(slug);
    } catch (e) {
      await fs.rm(dir, { recursive: true, force: true });
      throw e;
    }
    await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '300']);
    return status(slug);
  });
}

export type ServiceStatus = { service: string; state: string; health: string; status: string };

export async function status(slug: string): Promise<{ slug: string; exists: boolean; services: ServiceStatus[] }> {
  const dir = projectDir(slug);
  if (!existsSync(path.join(dir, '.env'))) return { slug, exists: false, services: [] };
  const r = await compose(slug, ['--profile', '*', 'ps', '--all', '--format', 'json'], 30_000);
  if (r.code !== 0) throw new AgentError(500, `status failed: ${tail(r.stderr)}`);
  const services: ServiceStatus[] = [];
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue;
    const items = line.trim().startsWith('[') ? JSON.parse(line) : [JSON.parse(line)];
    for (const s of items)
      services.push({ service: s.Service, state: s.State, health: s.Health ?? '', status: s.Status });
  }
  services.sort((a, b) => a.service.localeCompare(b.service));
  return { slug, exists: true, services };
}

export async function action(slug: string, act: string) {
  await readEnvFile(slug); // 404 if missing
  return withLock(slug, async () => {
    switch (act) {
      case 'start':
        await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '300']);
        break;
      case 'stop':
        await composeOk(slug, ['--profile', '*', 'stop']);
        break;
      case 'restart':
        await composeOk(slug, ['restart']);
        break;
      case 'studio-start':
        // Studio talks to postgres-meta: both come up together.
        await composeOk(slug, [
          '--profile',
          'studio',
          '--profile',
          'meta',
          'up',
          '-d',
          '--wait',
          '--wait-timeout',
          '180',
          'studio',
          'meta',
        ]);
        metaUsed.set(slug, Date.now());
        break;
      case 'studio-stop':
        await composeOk(slug, ['--profile', 'studio', 'rm', '-sf', 'studio']);
        break;
      default:
        throw new AgentError(400, `unknown action ${act}`);
    }
    return status(slug);
  });
}

// ---- the project's components ----
// db and the API gateway always run. Auth, the Data API (PostgREST), Storage,
// image transformations (imgproxy) and Realtime run only when the project
// turns them on (compose profiles in COMPOSE_PROFILES); postgres-meta, Studio
// and Edge Functions start when something needs them. A project that only
// needs a database with Auth uses a fraction of a full stack.

export const COMPONENTS = ['auth', 'rest', 'storage', 'imgproxy', 'realtime'] as const;
export type Component = (typeof COMPONENTS)[number];
export const DEFAULT_COMPONENTS: Record<Component, boolean> = {
  auth: true,
  rest: true,
  storage: true,
  imgproxy: false,
  realtime: false,
};
const OTHER_PROFILES = ['functions', 'pooler', 'mail']; // kept as they are

const profilesOf = (env: Map<string, string>) =>
  (env.get('COMPOSE_PROFILES') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/** Env values for a set of components (imgproxy needs Storage). */
export function componentEnv(env: Map<string, string>, want: Record<Component, boolean>) {
  const c = { ...want, imgproxy: want.imgproxy && want.storage };
  const keep = profilesOf(env).filter((x) => OTHER_PROFILES.includes(x));
  return {
    COMPOSE_PROFILES: [...keep, ...COMPONENTS.filter((k) => c[k])].join(','),
    HANGAR_IMGPROXY_ENABLED: c.imgproxy ? 'true' : 'false',
    HANGAR_FEATURES: '2',
  };
}

export function componentsOf(env: Map<string, string>): Record<Component, boolean> {
  const p = profilesOf(env);
  return Object.fromEntries(COMPONENTS.map((k) => [k, p.includes(k)])) as Record<Component, boolean>;
}

/**
 * Env made before components were optional: they had everything except
 * imgproxy (Realtime too before HANGAR_FEATURES=1). Returns the patched text,
 * or null when it is already current.
 */
export function upgradeComponentEnv(text: string): string | null {
  const env = parseEnv(text);
  const v = env.get('HANGAR_FEATURES') ?? '';
  if (v === '2') return null;
  const p = profilesOf(env);
  const had: Record<Component, boolean> = {
    auth: true,
    rest: true,
    storage: true,
    imgproxy: env.get('HANGAR_IMGPROXY_ENABLED') === 'true',
    realtime: v === '1' ? p.includes('realtime') : true,
  };
  return patchEnv(text, componentEnv(env, had));
}

export async function features(slug: string) {
  const env = parseEnv(await readEnvFile(slug));
  return { ...componentsOf(env), functions: profilesOf(env).includes('functions') };
}

export async function setFeatures(slug: string, input: Record<string, unknown>) {
  const changes = Object.entries(input).filter(([k]) => (COMPONENTS as readonly string[]).includes(k));
  if (!changes.length || changes.some(([, v]) => typeof v !== 'boolean'))
    throw new AgentError(400, `components: ${COMPONENTS.join(', ')} (true/false)`);
  return withLock(slug, async () => {
    const text = await readEnvFile(slug);
    const env = parseEnv(text);
    const want = { ...componentsOf(env), ...Object.fromEntries(changes) } as Record<Component, boolean>;
    await writeEnvFile(slug, patchEnv(text, componentEnv(env, want)));
    const now = componentsOf(parseEnv(await readEnvFile(slug)));
    // Start what is on (and recreate Storage when imgproxy changed), then remove what is off.
    await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '300']);
    for (const k of COMPONENTS) if (!now[k]) await composeOk(slug, ['--profile', k, 'rm', '-sf', k]);
    return features(slug);
  });
}

// postgres-meta on demand: started before a call that needs it, stopped after
// META_IDLE without use while Studio is not running.
const metaUsed = new Map<string, number>();
const META_IDLE = agentConfig().metaIdleMs;
const running = async (slug: string, svc: string) => {
  const r = await compose(
    slug,
    ['--profile', '*', 'ps', '--status', 'running', '--format', '{{.Service}}', svc],
    30_000,
  );
  return r.code === 0 && r.stdout.split('\n').some((l) => l.trim() === svc);
};
export async function ensureMeta(slug: string) {
  metaUsed.set(slug, Date.now());
  if (await running(slug, 'meta')) return;
  await withLock(slug, async () => {
    if (!(await running(slug, 'meta')))
      await composeOk(slug, ['--profile', 'meta', 'up', '-d', '--wait', '--wait-timeout', '120', 'meta'], 180_000);
  });
  metaUsed.set(slug, Date.now());
}
export async function reapMeta() {
  for (const slug of await ownProjects().catch(() => [] as string[])) {
    if (Date.now() - (metaUsed.get(slug) ?? 0) < META_IDLE) continue;
    if (!(await running(slug, 'meta')) || (await running(slug, 'studio'))) continue;
    await withLock(slug, () => composeOk(slug, ['--profile', 'meta', 'rm', '-sf', 'meta'])).catch((e) =>
      log.error('projects', `meta stop ${slug}: ${(e as Error).message}`),
    );
    metaUsed.delete(slug);
  }
}

/** Projects made before components became optional keep what they had (once, on agent start). */
export async function migrateFeatures() {
  for (const slug of await ownProjects().catch(() => [] as string[])) {
    try {
      const next = upgradeComponentEnv(await readEnvFile(slug));
      if (next) await writeEnvFile(slug, next);
    } catch (e) {
      log.error('projects', `components migration ${slug}: ${(e as Error).message}`);
    }
  }
}

export async function destroyProject(slug: string, confirm: string, receipt?: unknown) {
  if (confirm !== slug) throw new AgentError(400, 'confirmation does not match the project slug');
  const own = receiptOf(receipt);
  await readEnvFile(slug);
  return withLock(slug, async () => {
    await requireReceipt(projectDir(slug), own);
    await withoutVpn(`hangar-${slug}_default`, () =>
      composeOk(slug, ['--profile', '*', 'down', '-v', '--remove-orphans']),
    );
    await fs.rm(projectDir(slug), { recursive: true, force: true });
    return { slug, deleted: true };
  });
}

export async function readValues(slug: string, keys: string[]) {
  const env = parseEnv(await readEnvFile(slug));
  const out: Record<string, string> = {};
  for (const k of keys) {
    if (!READABLE_KEYS.has(k)) throw new AgentError(403, `key ${k} is not readable`);
    out[k] = env.get(k) ?? '';
  }
  return out;
}

// Recreate only the services whose configuration changed. `undo` puts back
// what the caller changed besides .env, before a rollback starts the old one.
export async function applyEnv(slug: string, values: Record<string, string>, undo?: () => Promise<void>) {
  const text = await readEnvFile(slug);
  // Hangar's own layer follows the installed Hangar version (the upstream
  // Supabase copy stays as the project was created until it is upgraded).
  const layer = path.join(projectDir(slug), 'hangar.override.yml');
  const oldLayer = await fs.readFile(layer).catch(() => null);
  await fs.copyFile(path.join(TEMPLATES, 'supabase/hangar.override.yml'), layer);
  await writeEnvFile(slug, patchEnv(text, values));
  try {
    await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '300']);
    const st = await status(slug);
    if (st.services.some((s) => s.service === 'studio' && s.state === 'running'))
      await composeOk(slug, ['--profile', 'studio', 'up', '-d', 'studio']);
  } catch (e) {
    // Roll back the files so a bad value does not stick. The old layer too: a
    // newer one can give settings an effect they did not have before.
    await writeEnvFile(slug, text);
    if (oldLayer) await fs.writeFile(layer, oldLayer);
    await undo?.();
    await compose(slug, ['up', '-d']);
    throw e;
  }
}

export async function writeSettings(slug: string, values: Record<string, string>) {
  const errors: string[] = [];
  for (const [k, v] of Object.entries(values)) {
    if (!WRITABLE_KEYS.has(k)) errors.push(`${k}: not allowed`);
    else if (typeof v !== 'string') errors.push(`${k}: must be a string`);
    else {
      const err = validateSetting(k, v);
      if (err) errors.push(err);
    }
  }
  if (errors.length) throw new AgentError(400, errors.join('; '));
  return withLock(slug, async () => {
    await applyEnv(slug, values);
    return status(slug);
  });
}

const HOST_RE = DOMAIN_RE;

// Main address (SUPABASE_PUBLIC_URL, API_EXTERNAL_URL) and additional hosts.
export async function setDomains(slug: string, publicUrl: string, extraHosts: unknown) {
  if (!/^https?:\/\/[^\s/']+$/.test(publicUrl)) throw new AgentError(400, 'invalid public URL');
  const hosts = Array.isArray(extraHosts) ? extraHosts : [];
  if (hosts.some((h) => typeof h !== 'string' || !HOST_RE.test(h))) throw new AgentError(400, 'invalid extra host');
  return withLock(slug, async () => {
    await applyEnv(slug, { ...urlValues(publicUrl), HANGAR_EXTERNAL_HOSTS: hosts.join(',') });
    return status(slug);
  });
}

const TIME_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})?$/;

export async function logs(slug: string, service: string, lines: number, since = '', until = '') {
  if (!/^[a-z-]+$/.test(service)) throw new AgentError(400, 'invalid service');
  const n = Math.min(Math.max(lines || 200, 1), 2000);
  const args = ['--profile', '*', 'logs', '--no-color', '--timestamps', '--no-log-prefix', '--tail', String(n)];
  if (since) {
    if (!TIME_RE.test(since)) throw new AgentError(400, 'invalid since');
    args.push('--since', since);
  }
  if (until) {
    if (!TIME_RE.test(until)) throw new AgentError(400, 'invalid until');
    args.push('--until', until);
  }
  const r = await compose(slug, [...args, service], 30_000);
  if (r.code !== 0) throw new AgentError(400, tail(r.stderr));
  return r.stdout;
}

// The projects on this server. Only a missing projects folder means none:
// any other error (unreadable, I/O) throws, because callers take absence
// from this list as permission to forget a project (core: deleteProject).
export async function listProjects(): Promise<string[]> {
  return (await readDirsOrNone(PROJECTS)).filter((e) => SLUG_RE.test(e)).sort();
}

/** Without the ones that are here only as a copy for another server (failover). */
export const ownProjects = async () => (await listProjects()).filter((slug) => !isProjectCopy(slug));

/** Folder names in `dir`; [] only when `dir` does not exist. */
export async function readDirsOrNone(dir: string): Promise<string[]> {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new AgentError(500, `cannot read ${dir}: ${(e as Error).message}`);
  }
}

// Memory/CPU per project and service, from one `docker stats` call.
export async function stats() {
  const ps = await runOk('docker', [
    'ps',
    '--filter',
    'label=com.docker.compose.project',
    '--format',
    '{{.ID}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.service"}}',
  ]);
  const byId = new Map<string, { project: string; service: string }>();
  for (const line of ps.split('\n')) {
    const [id, project, service] = line.split('\t');
    if (id && project?.startsWith('hangar-')) byId.set(id.slice(0, 12), { project: project.slice(7), service });
  }
  // Apps (plain containers labelled hangar.app) report as "app:<slug>".
  const apps = await runOk('docker', [
    'ps',
    '--filter',
    'label=hangar.app',
    '--format',
    '{{.ID}}\t{{.Label "hangar.app"}}\t{{.Names}}',
  ]);
  for (const line of apps.split('\n')) {
    const [id, app, name] = line.split('\t');
    if (id && app) byId.set(id.slice(0, 12), { project: `app:${app}`, service: name });
  }
  // One-click services report as "svc:<slug>".
  const svcs = await runOk('docker', [
    'ps',
    '--filter',
    'label=hangar.service',
    '--format',
    '{{.ID}}\t{{.Label "hangar.service"}}\t{{.Label "com.docker.compose.service"}}',
  ]);
  for (const line of svcs.split('\n')) {
    const [id, svc, name] = line.split('\t');
    if (id && svc) byId.set(id.slice(0, 12), { project: `svc:${svc}`, service: name });
  }
  const out: Record<
    string,
    { memBytes: number; cpu: number; services: Record<string, { memBytes: number; cpu: number }> }
  > = {};
  if (!byId.size) return out;
  const st = await runOk(
    'docker',
    ['stats', '--no-stream', '--format', '{{.ID}}\t{{.MemUsage}}\t{{.CPUPerc}}', ...byId.keys()],
    {
      timeoutMs: 30_000,
    },
  );
  for (const line of st.split('\n')) {
    const [id, mem, cpu] = line.split('\t');
    const meta = id && byId.get(id.slice(0, 12));
    if (!meta) continue;
    const memBytes = parseSize(mem.split('/')[0].trim());
    const cpuPct = parseFloat(cpu) || 0;
    const p = (out[meta.project] ??= { memBytes: 0, cpu: 0, services: {} });
    p.memBytes += memBytes;
    p.cpu += cpuPct;
    p.services[meta.service] = { memBytes, cpu: cpuPct };
  }
  return out;
}

function parseSize(s: string): number {
  const m = /^([\d.]+)\s*([KMGT]?i?B)$/i.exec(s);
  if (!m) return 0;
  const mult: Record<string, number> = {
    B: 1,
    KIB: 1024,
    MIB: 1024 ** 2,
    GIB: 1024 ** 3,
    TIB: 1024 ** 4,
    KB: 1e3,
    MB: 1e6,
    GB: 1e9,
    TB: 1e12,
  };
  return Math.round(parseFloat(m[1]) * (mult[m[2].toUpperCase()] ?? 1));
}
