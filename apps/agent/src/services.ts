// One-click services: databases (Postgres, MariaDB, MongoDB, Redis) and web
// apps (WordPress, Umami, Uptime Kuma, Plausible), each a Docker Compose
// project made from templates/services/<template> in $HANGAR_HOME/services/<slug>.
//
// Ports bind to 127.0.0.1 (databases can be opened to the internet from the
// panel). Apps linked to a service join its network `hangar-svc-<slug>` and
// reach it as `hangar-svc-<slug>`. Backups are per template steps (pg_dump,
// mariadb-dump, mongodump, a Redis RDB snapshot, or a tar of a volume), encrypted with age
// like the project backups, under _services/<slug>/<date>/<time>Z/.
//
// Size presets (service-sizes.ts) set the memory limits and the settings
// inside each container; HANGAR_SIZE in .env. Services made before sizes
// have none and keep their compose.yml and .env as they are until a size is
// picked (PUT /services/:slug/size).

import fs from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { createGunzip } from 'node:zlib';
import { run, runOk, tail, withLock } from './exec.ts';
import { formatValue, parseEnv, patchEnv } from './project-env.ts';
import { receiptOf, requireOrigin, requireReceipt, writeReceipt } from './receipts.ts';
import { AgentError, HANGAR_HOME, readDirsOrNone } from './projects.ts';
import {
  REMOTE,
  feed,
  listObjects,
  rcloneEnv,
  requireConfig,
  spawnLogged,
  stageObject,
  stamp,
  upload,
  uploadPlain,
  withIdentity,
  withStaging,
  type S3,
} from './backup.ts';
import { composeVolumes, type ComposeVolume } from './compose-volumes.ts';
import { isSize, renderSize, sizeForMemory, sizingOf, type ServiceSizing, type SizeId } from './service-sizes.ts';
import { parseCpus } from './cpus.ts';
import { agentConfig } from './config.ts';
import { SLUG_RE } from './patterns.ts';
import { serviceKey, serviceProtected, whileChanging } from './failover-local.ts';

const TEMPLATES = agentConfig().templates;
const TPL = path.join(TEMPLATES, 'services');
const SERVICES = path.join(HANGAR_HOME, 'services');
export const SERVICE_SLUG_RE = SLUG_RE;
const HELPER_IMAGE = 'alpine:3';

export type Step =
  | { type: 'pg_dump'; service: string; user: string; db: string; file: string }
  | { type: 'mongodump'; service: string; user: string; password: string; file: string }
  // Password and database come from the container's own MARIADB_* variables.
  | { type: 'mariadb_dump'; service: string; file: string }
  | { type: 'redis'; service: string; file: string }
  // live: read through the running service instead of stopping it (files that
  // may change one by one, not a database). A move's last backup still stops it.
  | {
      type: 'volume';
      volume: string;
      stop?: string[];
      live?: { service: string; path: string; exclude?: string[] };
      file: string;
    };

export type Manifest = {
  id: string;
  name: string;
  // "app": a ready-made web app (Umami…), shown with the apps in the panel.
  // Anything else ("database", later "queue", "cache", "storage"…): a service
  // the apps use behind the scenes, shown under Servisler.
  category: string;
  description: string;
  main: string;
  tcp?: { port: number };
  web?: { port: number; health?: string };
  memory: string;
  defaults: Record<string, string>;
  secrets: Record<string, 'hex12' | 'hex24' | 'hex32' | 'b64_32' | 'b64_48'>;
  connection?: { url: string; env: string[]; fields: string[] };
  login?: { user: string; passwordVar: string };
  setup?: 'umami' | 'wordpress';
  firstRun?: string;
  backup: Step[];
};

// What GET /service-templates gives: the manifest, where the template has
// them its size presets, and its named volumes (from compose.yml).
export type TemplateInfo = Manifest & Partial<ServiceSizing> & { volumes: ComposeVolume[] };

const secret = (kind: string) => {
  switch (kind) {
    case 'hex12':
      return crypto.randomBytes(12).toString('hex');
    case 'hex24':
      return crypto.randomBytes(24).toString('hex');
    case 'hex32':
      return crypto.randomBytes(32).toString('hex');
    case 'b64_32':
      return crypto.randomBytes(32).toString('base64');
    case 'b64_48':
      return crypto.randomBytes(48).toString('base64');
    default:
      throw new AgentError(500, `unknown secret kind ${kind}`);
  }
};

export async function listTemplates(): Promise<TemplateInfo[]> {
  const out: TemplateInfo[] = [];
  for (const e of await fs.readdir(TPL, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    try {
      const volumes = composeVolumes(await fs.readFile(path.join(TPL, e.name, 'compose.yml'), 'utf8').catch(() => ''));
      out.push({ ...(await templateManifest(e.name)), ...sizingOf(e.name), volumes });
    } catch {}
  }
  const order = ['postgres', 'mariadb', 'mongodb', 'redis', 'wordpress', 'umami', 'plausible', 'uptime-kuma'];
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  // Databases, then the other services, then ready-made web apps.
  const group = (c: string) => (c === 'database' ? 0 : c === 'app' ? 2 : 1);
  return out.sort(
    (a, b) => group(a.category) - group(b.category) || rank(a.id) - rank(b.id) || a.name.localeCompare(b.name),
  );
}

export async function templateManifest(id: string): Promise<Manifest> {
  return { ...(JSON.parse(await fs.readFile(path.join(TPL, id, 'service.json'), 'utf8')) as Manifest), id };
}

export function serviceDir(slug: string) {
  if (!SERVICE_SLUG_RE.test(slug)) throw new AgentError(400, 'invalid service slug');
  return path.join(SERVICES, slug);
}

/** The guard starts and stops a protected service, and its copy must stay the same (failover-services.ts). */
function notProtected(slug: string) {
  if (serviceProtected(slug))
    throw new AgentError(409, `failover protects ${slug}`, 'FAILOVER_SERVICE_PROTECTED', { service: slug });
}

async function readEnv(slug: string): Promise<Map<string, string>> {
  try {
    return parseEnv(await fs.readFile(path.join(serviceDir(slug), '.env'), 'utf8'));
  } catch {
    throw new AgentError(404, `service ${slug} not found`);
  }
}

async function readManifest(slug: string): Promise<Manifest> {
  try {
    return JSON.parse(await fs.readFile(path.join(serviceDir(slug), '.hangar-service.json'), 'utf8')) as Manifest;
  } catch {
    throw new AgentError(404, `service ${slug} not found`);
  }
}

// ${NAME} from the service's .env (and extra values like HOST/PORT).
export function fill(text: string, env: Map<string, string>, extra: Record<string, string> = {}) {
  return text.replace(/\$\{([A-Z0-9_]+)\}/g, (_, k: string) => extra[k] ?? env.get(k) ?? '');
}

async function writeEnvFile(slug: string, text: string) {
  const file = path.join(serviceDir(slug), '.env');
  await fs.writeFile(`${file}.tmp`, text, { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
}

function compose(slug: string, args: string[], timeoutMs = 600_000, env?: NodeJS.ProcessEnv) {
  return run('docker', ['compose', ...args], { cwd: serviceDir(slug), timeoutMs, env });
}

async function composeOk(slug: string, args: string[], timeoutMs = 600_000, env?: NodeJS.ProcessEnv) {
  const r = await compose(slug, args, timeoutMs, env);
  if (r.code !== 0) throw new AgentError(500, `docker compose ${args[0]} failed: ${tail(r.stderr || r.stdout)}`);
  return r.stdout;
}

async function copyTemplate(src: string, dest: string) {
  for (const e of await fs.readdir(src, { withFileTypes: true })) {
    if (e.name === 'service.json') continue;
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) {
      await fs.mkdir(d, { recursive: true, mode: 0o755 });
      await copyTemplate(s, d);
    } else {
      await fs.copyFile(s, d);
      await fs.chmod(d, 0o644); // mounted config files are read by non-root users
    }
  }
}

// Config files of a size (ClickHouse); mounted read-only, read by non-root users.
async function writeSizeFiles(dir: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    const f = path.join(dir, name);
    await fs.mkdir(path.dirname(f), { recursive: true, mode: 0o755 });
    await fs.writeFile(`${f}.tmp`, text, { mode: 0o644 });
    await fs.chmod(`${f}.tmp`, 0o644);
    await fs.rename(`${f}.tmp`, f);
  }
}

function checkMode(id: string, mode: unknown): string | undefined {
  if (mode === undefined || mode === null || mode === '') return undefined;
  if (!sizingOf(id)?.modes?.some((x) => x.id === mode)) throw new AgentError(400, `invalid mode for ${id}`);
  return mode as string;
}

// restoreEnv: disaster recovery, use the old .env (passwords) staged under
// $HANGAR_HOME/restore/hangar/services/<slug>/.env.
// size: a preset of the template. Without one: the old .env's size, else the
// preset that fits `memory` (sent by older panels) or the old .env's memory
// limit, else the template's default. mode: Redis data|cache.
// cpus: CPU limit in cores of each container (HANGAR_CPUS, compose `cpus:`; none without it).
export type CreateServiceInput = {
  template: string;
  port: number;
  url?: string;
  memory?: string;
  size?: string;
  mode?: string;
  restoreEnv?: boolean;
  cpus?: string | number;
  // The owner's address, for the admin account a template sets up (WordPress).
  email?: string;
  // A move's id: written into the new folder (receipts.ts).
  receipt?: string;
};

export async function createService(slug: string, input: CreateServiceInput) {
  const dir = serviceDir(slug);
  const templates = await listTemplates();
  const m = templates.find((t) => t.id === input.template);
  if (!m) throw new AgentError(400, `unknown template ${input.template}`);
  if (!Number.isInteger(input.port) || input.port < 1024 || input.port > 65535)
    throw new AgentError(400, 'invalid port');
  if (input.url !== undefined && input.url !== '' && !/^https?:\/\/[^\s/'"]+$/.test(input.url))
    throw new AgentError(400, 'invalid url');
  const memory = input.memory || m.memory;
  if (!/^\d+[mg]$/.test(memory)) throw new AgentError(400, 'invalid memory');
  const sizing = sizingOf(m.id);
  if (input.size !== undefined && input.size !== '' && !(sizing && isSize(input.size)))
    throw new AgentError(400, `invalid size for ${m.id}`);
  const mode = checkMode(m.id, input.mode);
  const cpus = parseCpus(input.cpus);
  if (input.email !== undefined && !/^[^\s@'"]+@[^\s@'"]+$/.test(input.email))
    throw new AgentError(400, 'invalid email');
  const receipt = receiptOf(input.receipt);
  return withLock(`svc:${slug}`, async () => {
    if (existsSync(dir)) throw new AgentError(409, `service ${slug} already exists`);
    await fs.mkdir(SERVICES, { recursive: true, mode: 0o700 });
    await fs.mkdir(dir, { mode: 0o700 });
    await writeReceipt(dir, receipt);
    await copyTemplate(path.join(TPL, m.id), dir);
    await fs.writeFile(path.join(dir, '.hangar-service.json'), JSON.stringify(m, null, 2), { mode: 0o600 });
    const values: Record<string, string> = {
      HANGAR_SLUG: slug,
      HANGAR_TEMPLATE: m.id,
      HANGAR_BIND: '127.0.0.1',
      HANGAR_PORT: String(input.port),
      HANGAR_MEM: memory,
      HANGAR_URL: input.url || `http://127.0.0.1:${input.port}`,
      ...m.defaults,
    };
    for (const [k, kind] of Object.entries(m.secrets)) values[k] = secret(kind);
    if (m.setup === 'wordpress' && input.email) values.HANGAR_ADMIN_EMAIL = input.email;
    const staged = path.join(HANGAR_HOME, 'restore', 'hangar', 'services', slug, '.env');
    const restored = !!input.restoreEnv && existsSync(staged);
    if (restored) {
      // Old passwords (linked apps keep working); this server's port and URL.
      // Never the old public bind: the service starts empty and its data is
      // loaded after, so it listens on 127.0.0.1 until the core opens it
      // again once the restore is accepted (server/dr.ts).
      const old = parseEnv(await fs.readFile(staged, 'utf8'));
      for (const [k, v] of old)
        if (!['HANGAR_PORT', 'HANGAR_URL', 'HANGAR_SLUG', 'HANGAR_TEMPLATE', 'HANGAR_BIND'].includes(k)) values[k] = v;
    }
    // Given: this one; else a restored .env keeps its own.
    if (cpus) values.HANGAR_CPUS = cpus;
    if (sizing) {
      // The settings follow the size (recomputed, also over an old .env's).
      let size: SizeId = sizing.defaultSize;
      if (isSize(input.size)) size = input.size;
      else if (isSize(values.HANGAR_SIZE)) size = values.HANGAR_SIZE;
      else if (input.memory || restored) size = sizeForMemory(m.id, values.HANGAR_MEM, m.main);
      const r = renderSize(m.id, size, { mode: mode ?? values.HANGAR_MODE, fresh: true });
      Object.assign(values, r.env);
      await writeSizeFiles(dir, r.files);
    }
    await writeEnvFile(
      slug,
      Object.entries(values)
        .map(([k, v]) => `${k}=${formatValue(v)}`)
        .join('\n') + '\n',
    );
    await composeOk(slug, ['pull', '--quiet'], 30 * 60_000);
    await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600'], 15 * 60_000);
    const warnings: string[] = [];
    if (m.web)
      await waitHttp(input.port, m.web.health ?? '/', 180_000).catch((e) => warnings.push((e as Error).message));
    if (m.setup === 'umami' && !input.restoreEnv)
      await umamiSetup(slug).catch((e) => warnings.push(`Umami admin password not set: ${(e as Error).message}`));
    // Not a warning: without it there is no way in. Starting the service tries again.
    if (m.setup === 'wordpress') await wordpressSetup(slug);
    // A move's staged copy of the old passwords is used up (it is in the .env
    // now). Disaster recovery keeps its staged copies until restore-all ends
    // (a failed restore may need them again).
    if (restored && receipt) await fs.rm(path.dirname(staged), { recursive: true, force: true });
    return { ...(await serviceStatus(slug)), warnings };
  });
}

async function waitHttp(port: number, p: string, timeoutMs: number) {
  const until = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < until) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
      if (r.status < 500) return;
      last = `HTTP ${r.status}`;
    } catch (e) {
      last = (e as Error).message;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`web check ${p}: ${last}`);
}

// Umami starts with admin / umami. Replace that with the generated password
// before the address is published (the proxy is set up after this).
async function umamiSetup(slug: string) {
  const env = await readEnv(slug);
  const base = `http://127.0.0.1:${env.get('HANGAR_PORT')}`;
  const pw = env.get('HANGAR_ADMIN_PASSWORD');
  if (!pw) throw new Error('no generated password');
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'umami' }),
  });
  if (!login.ok) throw new Error(`login with the default password: HTTP ${login.status}`);
  const { token } = (await login.json()) as { token: string };
  const change = await fetch(`${base}/api/me/password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ currentPassword: 'umami', newPassword: pw }),
  });
  if (!change.ok) throw new Error(`password change: HTTP ${change.status}`);
}

// WordPress' web installer makes whoever opens it first the admin, and bots
// look for those: the template blocks it (apache.conf), and Hangar runs
// WordPress' own install function in the container, with the generated
// password. Once per service (the marker file); an installed site is left as it is.
const WP_DONE = '.hangar-installed';
const WP_INSTALL = `<?php
define('WP_INSTALLING', true);
require '/var/www/html/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/upgrade.php';
$has_admin = fn() => (bool) get_users(array('role' => 'administrator', 'number' => 1));
// Installed without an admin: an earlier try was cut off half-way.
if (!is_blog_installed() || !$has_admin()) {
  $r = wp_install('WordPress', 'admin', getenv('HANGAR_SETUP_EMAIL'), true, '', getenv('HANGAR_SETUP_PASSWORD'));
  wp_set_password(getenv('HANGAR_SETUP_PASSWORD'), $r['user_id']);
  update_option('permalink_structure', '/%postname%/');
}
wp_cache_flush();
echo is_blog_installed() && $has_admin() ? 'hangar:installed' : 'hangar:missing';
`;

async function wordpressSetup(slug: string) {
  const done = path.join(serviceDir(slug), WP_DONE);
  if (existsSync(done)) return;
  const env = await readEnv(slug);
  const pw = env.get('HANGAR_ADMIN_PASSWORD');
  if (!pw) throw new AgentError(500, 'WordPress setup: no generated password');
  // Passed by name: the values stay out of the process list.
  const vars = {
    ...process.env,
    HANGAR_SETUP_PASSWORD: pw,
    HANGAR_SETUP_EMAIL: env.get('HANGAR_ADMIN_EMAIL') || 'admin@example.com',
  };
  const p = spawnLogged(
    'docker',
    // prettier-ignore
    ['compose', 'exec', '-T', '-u', 'www-data', '-e', 'HANGAR_SETUP_PASSWORD', '-e', 'HANGAR_SETUP_EMAIL', 'wordpress', 'php'],
    { cwd: serviceDir(slug), env: vars },
  );
  let out = '';
  p.child.stdout!.on('data', (d) => (out += d));
  p.child.stdin!.end(WP_INSTALL);
  await p.done.catch((e) => {
    throw new AgentError(500, `WordPress setup failed: ${(e as Error).message}`);
  });
  if (!out.trim().endsWith('hangar:installed')) throw new AgentError(500, `WordPress setup failed: ${tail(out)}`);
  await fs.writeFile(done, '', { mode: 0o600 });
}

// size: the preset (null = made before sizes, its own settings); memory: the
// main container's limit; mode: Redis data|cache.
export type ServiceStatus = {
  slug: string;
  exists: boolean;
  containers: { service: string; state: string; health: string; status: string }[];
  size?: SizeId | null;
  mode?: string | null;
  memory?: string | null;
};

export async function serviceStatus(slug: string): Promise<ServiceStatus> {
  const dir = serviceDir(slug);
  if (!existsSync(path.join(dir, '.env'))) return { slug, exists: false, containers: [] };
  const r = await compose(slug, ['ps', '--all', '--format', 'json'], 30_000);
  if (r.code !== 0) throw new AgentError(500, `status failed: ${tail(r.stderr)}`);
  const containers: ServiceStatus['containers'] = [];
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue;
    const items = line.trim().startsWith('[') ? JSON.parse(line) : [JSON.parse(line)];
    for (const s of items)
      containers.push({ service: s.Service, state: s.State, health: s.Health ?? '', status: s.Status });
  }
  const env = await readEnv(slug).catch(() => new Map<string, string>());
  const size = env.get('HANGAR_SIZE');
  return {
    slug,
    exists: true,
    containers,
    size: isSize(size) ? size : null,
    mode: env.get('HANGAR_MODE') ?? null,
    memory: env.get('HANGAR_MEM') ?? null,
  };
}

// Change a service's size (and Redis mode). Its compose files are refreshed
// from the current template (a service made before sizes gets the sized
// one), the settings written to .env, and running containers recreated with
// them; the data volumes stay. A stopped service picks them up on start.
// Turn AOF on in a running Redis and wait until it is written from memory.
// (Redis started with AOF on and no AOF file starts empty, ignoring dump.rdb.)
async function redisAofOn(slug: string, service: string) {
  await composeOk(slug, ['exec', '-T', service, 'redis-cli', 'config', 'set', 'appendonly', 'yes'], 60_000);
  for (let i = 0; i < 120; i++) {
    const info = await compose(slug, ['exec', '-T', service, 'redis-cli', 'info', 'persistence'], 30_000);
    if (
      /aof_enabled:1/.test(info.stdout) &&
      /aof_rewrite_in_progress:0/.test(info.stdout) &&
      !/aof_rewrite_scheduled:1/.test(info.stdout)
    )
      return;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

export async function setServiceSize(slug: string, input: { size?: unknown; mode?: unknown; cpus?: unknown }) {
  notProtected(slug);
  const m = await readManifest(slug);
  if (!sizingOf(m.id)) throw new AgentError(400, `${m.id} has no sizes`);
  if (!isSize(input.size)) throw new AgentError(400, 'invalid size');
  const size = input.size;
  const mode = checkMode(m.id, input.mode);
  // undefined: keep the CPU limit; '' or null: none.
  const cpus = input.cpus === undefined ? undefined : (parseCpus(input.cpus) ?? '');
  const dir = serviceDir(slug);
  return withLock(`svc:${slug}`, async () => {
    const text = await fs.readFile(path.join(dir, '.env'), 'utf8');
    const old = parseEnv(text);
    const r = renderSize(m.id, size, { mode: mode ?? old.get('HANGAR_MODE') });
    const running = (await serviceStatus(slug)).containers.some((c) => c.state === 'running');
    // Redis cache → data: AOF on before the restart, or the keys are gone
    // (a stopped one is started with its old settings for that).
    const aofOn = m.id === 'redis' && old.get('HANGAR_REDIS_AOF') === 'no' && r.env.HANGAR_REDIS_AOF === 'yes';
    if (aofOn) {
      if (!running) await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '300'], 600_000);
      await redisAofOn(slug, m.main);
    }
    await copyTemplate(path.join(TPL, m.id), dir);
    await fs.writeFile(path.join(dir, '.hangar-service.json'), JSON.stringify(await templateManifest(m.id), null, 2), {
      mode: 0o600,
    });
    await writeSizeFiles(dir, r.files);
    await writeEnvFile(slug, patchEnv(text, cpus === undefined ? r.env : { ...r.env, HANGAR_CPUS: cpus }));
    if (running || aofOn) await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600'], 15 * 60_000);
    if (!running && aofOn) await composeOk(slug, ['stop']);
    return serviceStatus(slug);
  });
}

export async function serviceAction(slug: string, act: string) {
  notProtected(slug);
  const m = await readManifest(slug);
  return withLock(`svc:${slug}`, async () => {
    if (act === 'start') await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600'], 15 * 60_000);
    else if (act === 'stop') await composeOk(slug, ['stop']);
    else if (act === 'restart') await composeOk(slug, ['restart']);
    else throw new AgentError(400, `unknown action ${act}`);
    if (act !== 'stop' && m.setup === 'wordpress') await wordpressSetup(slug);
    return serviceStatus(slug);
  });
}

export async function deleteService(slug: string, confirm: string, receipt?: unknown, origin?: unknown) {
  if (confirm !== slug) throw new AgentError(400, 'confirmation does not match the service slug');
  notProtected(slug);
  const own = receiptOf(receipt);
  const kept = receiptOf(origin);
  await readEnv(slug);
  return withLock(`svc:${slug}`, async () => {
    await requireReceipt(serviceDir(slug), own);
    await requireOrigin(serviceDir(slug), kept);
    const images = await compose(slug, ['config', '--images'], 60_000);
    await composeOk(slug, ['down', '-v', '--remove-orphans']);
    // Its images too, 100 MB to over 1 GB: Docker keeps one that another
    // container still uses, and a new service downloads them again.
    if (images.code === 0)
      for (const i of new Set(images.stdout.split('\n').map((x) => x.trim())))
        if (i) await run('docker', ['image', 'rm', i], { timeoutMs: 120_000 });
    // Copies a failed restore could not put back (restoreService) go with it.
    for (const v of await restoreCopies(slug)) await run('docker', ['volume', 'rm', '-f', v], { timeoutMs: 120_000 });
    await fs.rm(serviceDir(slug), { recursive: true, force: true });
    return { slug, deleted: true };
  });
}

export async function serviceLogs(slug: string, service: string, lines: number) {
  if (!/^[a-z0-9_-]+$/.test(service)) throw new AgentError(400, 'invalid service');
  await readEnv(slug);
  const n = Math.min(Math.max(lines || 200, 1), 2000);
  const r = await compose(
    slug,
    ['logs', '--no-color', '--timestamps', '--no-log-prefix', '--tail', String(n), service],
    30_000,
  );
  if (r.code !== 0) throw new AgentError(400, tail(r.stderr));
  return { text: r.stdout };
}

// How to connect: from linked apps (internal), from this server (local) and,
// when opened, from the internet (needs the server's address).
export async function serviceConnection(slug: string) {
  const [env, m] = await Promise.all([readEnv(slug), readManifest(slug)]);
  const out: {
    template: string;
    host: string;
    port: number | null;
    localPort: number;
    public: boolean;
    internalUrl: string | null;
    localUrl: string | null;
    env: string[];
    fields: Record<string, string>;
    login: { user: string; password: string } | null;
  } = {
    template: m.id,
    host: `hangar-svc-${slug}`,
    port: m.tcp?.port ?? m.web?.port ?? null,
    localPort: Number(env.get('HANGAR_PORT')),
    public: env.get('HANGAR_BIND') === '0.0.0.0',
    internalUrl: null,
    localUrl: null,
    env: m.connection?.env ?? [],
    fields: {},
    login: m.login ? { user: m.login.user, password: env.get(m.login.passwordVar) ?? '' } : null,
  };
  if (m.connection) {
    out.internalUrl = fill(m.connection.url, env, { HOST: out.host, PORT: String(out.port) });
    out.localUrl = fill(m.connection.url, env, { HOST: '127.0.0.1', PORT: String(out.localPort) });
    for (const f of m.connection.fields) out.fields[f] = env.get(f) ?? '';
  }
  return out;
}

// Databases only: listen on all interfaces (the port is then open to the
// internet; Docker bypasses ufw) or on 127.0.0.1 only.
export async function setServicePublic(slug: string, open: boolean) {
  const m = await readManifest(slug);
  if (!m.tcp) throw new AgentError(400, 'only databases can be opened');
  notProtected(slug);
  return withLock(`svc:${slug}`, async () => {
    const text = await fs.readFile(path.join(serviceDir(slug), '.env'), 'utf8');
    await writeEnvFile(slug, patchEnv(text, { HANGAR_BIND: open ? '0.0.0.0' : '127.0.0.1' }));
    await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600'], 15 * 60_000);
    return serviceStatus(slug);
  });
}

export async function setServiceUrl(slug: string, url: string) {
  if (!/^https?:\/\/[^\s/'"]+$/.test(url)) throw new AgentError(400, 'invalid url');
  await readEnv(slug);
  notProtected(slug);
  return withLock(`svc:${slug}`, async () => {
    const text = await fs.readFile(path.join(serviceDir(slug), '.env'), 'utf8');
    if (parseEnv(text).get('HANGAR_URL') === url) return serviceStatus(slug);
    await writeEnvFile(slug, patchEnv(text, { HANGAR_URL: url }));
    await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600'], 15 * 60_000);
    return serviceStatus(slug);
  });
}

// ---------------- backups ----------------

// Run in the MariaDB container, as root (views and procedures of any user).
// One consistent snapshot of the tables without locking them. The password
// goes by variable, not on the command line; pipefail: a failed dump is not
// hidden by gzip.
const MARIADB_DUMP = `set -o pipefail
export MYSQL_PWD="$MARIADB_ROOT_PASSWORD"
mariadb-dump --user=root --single-transaction --quick --routines --triggers --events --hex-blob --dump-history --max-allowed-packet=1G "$MARIADB_DATABASE" | gzip`;
// An empty database first (with its collation): tables made after the backup
// do not stay behind. A binary value is twice as long in the dump: the packet
// limit is raised to its maximum while it loads.
export const MARIADB_RESTORE = `set -eo pipefail
export MYSQL_PWD="$MARIADB_ROOT_PASSWORD"
q() { mariadb --user=root -N -e "$1"; }
packet=$(q "SELECT @@GLOBAL.max_allowed_packet")
collation=$(q "SELECT default_collation_name FROM information_schema.schemata WHERE schema_name = '$MARIADB_DATABASE'")
q "SET GLOBAL max_allowed_packet = 1073741824; DROP DATABASE IF EXISTS \\\`$MARIADB_DATABASE\\\`; CREATE DATABASE \\\`$MARIADB_DATABASE\\\` \${collation:+COLLATE $collation}"
gunzip | mariadb --user=root --max-allowed-packet=1G "$MARIADB_DATABASE"
q "SET GLOBAL max_allowed_packet = $packet"`;

// GNU tar in the service's own container. Its exit code 1 means a file changed
// or went away while it was read, which a running site does all the time; a
// file it could not read is 2, and fails the backup.
export const liveTar = (l: { path: string; exclude?: string[] }) =>
  `tar -C '${l.path}' ${(l.exclude ?? []).map((x) => `--exclude='${x}' `).join('')}-cf - . ; s=$?; [ $s -le 1 ]`;

const volumeName = (slug: string, volume: string) => `hangar_svc_${slug}_${volume}`;

/**
 * A frozen backup (the last one before a move): the compose services that
 * write to the data but are not read by a backup step (a web app such as
 * Umami) stop first, so nothing is written after the snapshot. The
 * databases the steps read from keep running for the dump.
 */
export function freezeStops(services: string[], steps: Step[]): string[] {
  const read = new Set(steps.flatMap((st) => ('service' in st ? [st.service] : [])));
  return services.filter((x) => x && !read.has(x));
}

// freeze: a move's last backup (freezeStops). Nothing it stops is started
// again; the move stops the rest of the service right after, or starts it
// all again when it gives up.
export async function backupService(slug: string, opts: { freeze?: boolean } = {}) {
  const { s3, recipient } = requireConfig();
  const [env, m] = await Promise.all([readEnv(slug), readManifest(slug)]);
  return withLock(`svc:${slug}`, async () => {
    const prefix = `_services/${slug}/${stamp()}`;
    const started = Date.now();
    const objects: Record<string, number> = {};
    const dir = serviceDir(slug);
    if (opts.freeze) {
      const all = (await composeOk(slug, ['config', '--services'], 60_000)).split('\n').map((x) => x.trim());
      const stop = freezeStops(all, m.backup);
      if (stop.length) await composeOk(slug, ['stop', ...stop], 300_000);
    }
    const running = (await composeOk(slug, ['ps', '--status', 'running', '--services'], 60_000)).split('\n');
    // Also the ones that keep restarting: everything a "stop" would change.
    const up = (await composeOk(slug, ['ps', '--services'], 60_000)).split('\n');
    for (const step of m.backup) {
      const key = `${prefix}/${step.file}.age`;
      if (step.type === 'pg_dump') {
        const p = spawnLogged(
          'docker',
          [
            'compose',
            'exec',
            '-T',
            step.service,
            'pg_dump',
            '-U',
            fill(step.user, env),
            '-d',
            fill(step.db, env),
            '-Fc',
          ],
          { cwd: dir },
        );
        p.child.stdin!.end();
        objects[`${step.file}.age`] = await upload(s3, recipient, key, { stdout: p.child.stdout!, done: p.done });
      } else if (step.type === 'mongodump') {
        const p = spawnLogged(
          'docker',
          [
            'compose',
            'exec',
            '-T',
            step.service,
            'mongodump',
            '--quiet',
            '--username',
            fill(step.user, env),
            '--password',
            fill(step.password, env),
            '--authenticationDatabase',
            'admin',
            '--archive',
            '--gzip',
          ],
          { cwd: dir },
        );
        p.child.stdin!.end();
        objects[`${step.file}.age`] = await upload(s3, recipient, key, { stdout: p.child.stdout!, done: p.done });
      } else if (step.type === 'mariadb_dump') {
        const p = spawnLogged('docker', ['compose', 'exec', '-T', step.service, 'bash', '-c', MARIADB_DUMP], {
          cwd: dir,
        });
        p.child.stdin!.end();
        objects[`${step.file}.age`] = await upload(s3, recipient, key, { stdout: p.child.stdout!, done: p.done });
      } else if (step.type === 'redis') {
        const p = spawnLogged(
          'docker',
          [
            'compose',
            'exec',
            '-T',
            step.service,
            'sh',
            '-c',
            'redis-cli --rdb /tmp/hangar-backup.rdb >/dev/null && cat /tmp/hangar-backup.rdb && rm -f /tmp/hangar-backup.rdb',
          ],
          { cwd: dir },
        );
        p.child.stdin!.end();
        objects[`${step.file}.age`] = await upload(s3, recipient, key, { stdout: p.child.stdout!, done: p.done });
      } else if (step.type === 'volume' && step.live && running.includes(step.live.service) && !opts.freeze) {
        const p = spawnLogged('docker', ['compose', 'exec', '-T', step.live.service, 'sh', '-c', liveTar(step.live)], {
          cwd: dir,
        });
        p.child.stdin!.end();
        objects[`${step.file}.age`] = await upload(s3, recipient, key, { stdout: p.child.stdout!, done: p.done });
      } else if (step.type === 'volume') {
        // A consistent copy: the services that write to it are stopped, and
        // only those started again (a stopped service stays stopped).
        const stop = (step.stop ?? []).filter((x) => up.includes(x));
        // The guard would start a protected one again at once.
        await whileChanging(serviceKey(slug), async () => {
          if (stop.length) await composeOk(slug, ['stop', ...stop], 300_000);
          try {
            const p = spawnLogged('docker', [
              'run',
              '--rm',
              '-v',
              `${volumeName(slug, step.volume)}:/v:ro`,
              HELPER_IMAGE,
              'tar',
              '-C',
              '/v',
              '-cf',
              '-',
              '.',
            ]);
            p.child.stdin!.end();
            objects[`${step.file}.age`] = await upload(s3, recipient, key, { stdout: p.child.stdout!, done: p.done });
          } finally {
            if (stop.length && !opts.freeze)
              await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600', ...stop], 15 * 60_000);
          }
        });
      }
    }
    const manifest = {
      service: slug,
      template: m.id,
      createdAt: new Date().toISOString(),
      seconds: Math.round((Date.now() - started) / 1000),
      objects,
      encryption: { tool: 'age', recipient },
    };
    await uploadPlain(s3, `${prefix}/manifest.json`, JSON.stringify(manifest, null, 2));
    return { prefix, objects };
  });
}

export async function listServiceBackups(slug: string, s3: S3 = requireConfig().s3) {
  if (!SERVICE_SLUG_RE.test(slug)) throw new AgentError(400, 'invalid slug');
  const listed = await listObjects(s3, `_services/${slug}`, ['--max-depth', '3']);
  if (!listed) return { backups: [] };
  const groups = new Map<string, { prefix: string; objects: Record<string, number>; modTime: string }>();
  for (const o of listed) {
    const mm = /^(\d{4}-\d{2}-\d{2}\/\d{6}Z)\/([^/]+)$/.exec(o.Path);
    if (!mm) continue;
    const prefix = `_services/${slug}/${mm[1]}`;
    const g = groups.get(prefix) ?? { prefix, objects: {}, modTime: o.ModTime };
    g.objects[mm[2]] = o.Size;
    groups.set(prefix, g);
  }
  return {
    backups: [...groups.values()]
      .map((g) => ({ ...g, complete: 'manifest.json' in g.objects }))
      .sort((a, b) => b.prefix.localeCompare(a.prefix)),
  };
}

// Replace this service's data with a backup (of this or another service
// made from the same template). The live data is only touched once every
// object of the backup is downloaded, decrypted and checked, and a copy of
// the service's volumes is taken first: if anything fails after that, the
// copy is put back. The copy is removed once the service runs again on the
// restored data, or once it was put back. A copy that could not be put back
// (or one left by an agent that stopped half-way) is never removed by a
// later restore: each restore makes its own (restoreCopies), and only
// deleting the service removes them.
export async function restoreService(slug: string, input: { source: string; identity: string }) {
  notProtected(slug);
  const { s3 } = requireConfig();
  if (!/^_services\/[a-z][a-z0-9-]{1,30}[a-z0-9]\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/.test(input.source))
    throw new AgentError(400, 'invalid backup source');
  const [env, m] = await Promise.all([readEnv(slug), readManifest(slug)]);
  const man = await run('rclone', ['cat', `${REMOTE}:${s3.bucket}/${input.source}/manifest.json`], {
    timeoutMs: 60_000,
    env: rcloneEnv(s3),
  });
  if (man.code !== 0) throw new AgentError(404, 'backup not found');
  const backup = JSON.parse(man.stdout) as { template: string; objects: Record<string, number> };
  if (backup.template !== m.id)
    throw new AgentError(400, `this backup is of a ${backup.template} service, not ${m.id}`);
  for (const step of m.backup)
    if (!(`${step.file}.age` in (backup.objects ?? {}))) throw new AgentError(400, `backup has no ${step.file}`);
  const dir = serviceDir(slug);
  return withLock(`svc:${slug}`, () =>
    withIdentity(input.identity, (idFile) =>
      withStaging(async (stage) => {
        const report: string[] = [];
        // 1. Everything downloaded and checked; nothing live is touched yet.
        const files = new Map<Step, string>();
        for (const step of m.backup) {
          const file = path.join(stage, `${step.file}`);
          await stageObject(s3, idFile, `${input.source}/${step.file}.age`, file);
          await checkStaged(step, file);
          files.set(step, file);
        }
        // Copies an earlier restore left behind: kept, and said so.
        const earlier = await restoreCopies(slug);
        if (earlier.length)
          report.push(
            `copies of the data from an earlier restore that did not finish are kept: ${earlier.join(', ')} (remove them once checked: docker volume rm)`,
          );
        // 2. A copy of the live volumes, taken with the service stopped.
        await composeOk(slug, ['stop'], 300_000);
        let snaps: Snapshot[];
        try {
          snaps = await snapshotVolumes(slug);
        } catch (e) {
          await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600'], 15 * 60_000).catch(() => {});
          throw new AgentError(
            500,
            `could not copy the current data before the restore; nothing was changed: ${(e as Error).message}`,
          );
        }
        // 3. The restore; on any failure the copy goes back. Only the databases
        // the steps load into start first: the app may be broken (why someone
        // restores), and must not see half of its data. Not Redis: its step
        // replaces the files while it is stopped, and a damaged append-only
        // file would keep it from starting.
        const load = [
          ...new Set(m.backup.flatMap((st) => ('service' in st && st.type !== 'redis' ? [st.service] : []))),
        ];
        try {
          if (load.length) await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600', ...load], 15 * 60_000);
          for (const step of m.backup) await restoreStep(slug, dir, env, step, files.get(step)!, report);
          await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600'], 15 * 60_000);
        } catch (e) {
          const msg = (e as Error).message;
          try {
            await composeOk(slug, ['stop'], 300_000);
            await rollbackVolumes(snaps);
            await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600'], 15 * 60_000);
          } catch (e2) {
            throw new AgentError(
              500,
              `restore failed (${msg}) and putting the previous data back failed too (${(e2 as Error).message}); the previous data is kept in the Docker volume(s) ${snaps.map((x) => x.copy).join(', ')}`,
            );
          }
          await dropSnapshots(snaps);
          throw new AgentError(500, `restore failed; the previous data was put back: ${msg}`);
        }
        await dropSnapshots(snaps);
        return { ...(await serviceStatus(slug)), report };
      }),
    ),
  );
}

// A staged object that cannot be what its step needs is refused before the
// live data is touched (pg_dump archives are checked by pg_restore --list,
// which needs the running service: restoreStep).
async function checkStaged(step: Step, file: string) {
  if (step.type === 'volume') {
    const r = await run('tar', ['-tf', file], { timeoutMs: 3600_000 });
    if (r.code !== 0) throw new AgentError(400, `${step.file}: the archive is damaged: ${tail(r.stderr, 2)}`);
  } else if (step.type === 'mariadb_dump') {
    if (!(await completeSqlDump(file))) throw new AgentError(400, `${step.file}: not a complete mariadb-dump file`);
  } else if (step.type === 'redis') {
    const fh = await fs.open(file, 'r');
    try {
      const head = Buffer.alloc(5);
      await fh.read(head, 0, 5, 0);
      if (head.toString('latin1') !== 'REDIS') throw new AgentError(400, `${step.file}: not a Redis snapshot`);
    } finally {
      await fh.close();
    }
  }
}

/** A gzipped mariadb-dump that ran to its end (its last line says so). */
export async function completeSqlDump(file: string): Promise<boolean> {
  let end = '';
  try {
    for await (const c of createReadStream(file).pipe(createGunzip())) end = (end + (c as Buffer)).slice(-200);
  } catch {
    return false;
  }
  return SQL_DUMP_END.test(end);
}
export const SQL_DUMP_END = /^-- Dump completed/m;

// Deadlines of a service restore's steps: reading a dump's table of
// contents, and loading the data (the core waits 6 hours for the whole
// restore). A step past its deadline is stopped and is an error: the copy
// taken before goes back.
const CHECK_TIMEOUT_MS = 30 * 60_000;
const RESTORE_TIMEOUT_MS = 5 * 3600_000;

async function restoreStep(
  slug: string,
  dir: string,
  env: Map<string, string>,
  step: Step,
  file: string,
  report: string[],
) {
  if (step.type === 'pg_dump') {
    const exec = ['compose', 'exec', '-T', step.service, 'pg_restore'];
    // Only the table of contents is read; its listing is dropped.
    await feed(file, spawnLogged('docker', [...exec, '--list'], { cwd: dir }), {
      timeoutMs: CHECK_TIMEOUT_MS,
      partialInput: true,
    }).catch((e) => {
      throw new Error(`${step.file}: not a readable pg_dump archive: ${(e as Error).message}`);
    });
    // One transaction: any error rolls the whole restore back (the old data
    // stays as it was), instead of a half-restored database.
    await feed(
      file,
      spawnLogged(
        'docker',
        [
          ...exec,
          '-U',
          fill(step.user, env),
          '-d',
          fill(step.db, env),
          '--clean',
          '--if-exists',
          '--no-owner',
          '--single-transaction',
          '--exit-on-error',
        ],
        { cwd: dir },
      ),
      { timeoutMs: RESTORE_TIMEOUT_MS },
    ).catch((e) => {
      // One transaction locks every table it replaces: a database with many
      // thousands of them can exceed the lock table. Nothing was changed.
      const msg = (e as Error).message;
      if (/max_locks_per_transaction|out of shared memory/i.test(msg))
        throw new Error(
          `${step.file}: the database has more tables, indexes and sequences than one transaction can lock (PostgreSQL's max_locks_per_transaction); nothing was changed. Raise max_locks_per_transaction for this service and restore again: ${msg}`,
        );
      throw e;
    });
    report.push(`${step.file}: restored`);
  } else if (step.type === 'mongodump') {
    await feed(
      file,
      spawnLogged(
        'docker',
        [
          'compose',
          'exec',
          '-T',
          step.service,
          'mongorestore',
          '--quiet',
          '--username',
          fill(step.user, env),
          '--password',
          fill(step.password, env),
          '--authenticationDatabase',
          'admin',
          '--archive',
          '--gzip',
          '--drop',
        ],
        { cwd: dir },
      ),
      { timeoutMs: RESTORE_TIMEOUT_MS },
    );
    report.push(`${step.file}: restored`);
  } else if (step.type === 'mariadb_dump') {
    // Not one transaction (MySQL has none for tables): the copy of the volumes goes back if this fails.
    await feed(
      file,
      spawnLogged('docker', ['compose', 'exec', '-T', step.service, 'bash', '-c', MARIADB_RESTORE], { cwd: dir }),
      { timeoutMs: RESTORE_TIMEOUT_MS },
    );
    report.push(`${step.file}: restored`);
  } else if (step.type === 'redis') {
    await composeOk(slug, ['stop', step.service]);
    await feed(
      file,
      spawnLogged('docker', [
        'run',
        '--rm',
        '-i',
        '-v',
        `${volumeName(slug, 'data')}:/hangar-data`,
        HELPER_IMAGE,
        'sh',
        '-c',
        'rm -rf /hangar-data/appendonlydir /hangar-data/*.aof && cat > /hangar-data/dump.rdb',
      ]),
      { timeoutMs: RESTORE_TIMEOUT_MS },
    );
    // With AOF on, Redis would start empty and ignore the RDB: load it
    // with AOF off, then turn AOF on (Redis writes it from memory).
    const noAof = { ...process.env, HANGAR_REDIS_AOF: 'no' };
    await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '300', step.service], 600_000, noAof);
    // Cache mode runs without AOF: the RDB is all it needs.
    if (env.get('HANGAR_REDIS_AOF') !== 'no') await redisAofOn(slug, step.service);
    await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '300', step.service], 600_000);
    report.push(`${step.file}: restored`);
  } else if (step.type === 'volume') {
    await composeOk(slug, ['stop', ...(step.stop ?? [])], 300_000);
    await feed(
      file,
      spawnLogged('docker', [
        'run',
        '--rm',
        '-i',
        '-v',
        `${volumeName(slug, step.volume)}:/hangar-to`,
        HELPER_IMAGE,
        'sh',
        '-c',
        'find /hangar-to -mindepth 1 -delete && tar -C /hangar-to -xf -',
      ]),
      { timeoutMs: RESTORE_TIMEOUT_MS },
    );
    report.push(`${step.file}: restored`);
  }
}

// ---- copies of the live volumes, for putting them back after a failed restore ----

type Snapshot = { volume: string; copy: string };
const snapshotLabel = (slug: string) => `hangar.prerestore=${slug}`;
const VOLUME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/;

async function volumesLabelled(label: string): Promise<string[]> {
  const r = await run('docker', ['volume', 'ls', '-q', '--filter', `label=${label}`], { timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(`docker volume ls: ${tail(r.stderr, 2)}`);
  return r.stdout
    .split('\n')
    .map((v) => v.trim())
    .filter((v) => VOLUME_RE.test(v))
    .sort();
}

/** Pre-restore copies of a service's volumes that are still there (a restore that did not finish). */
export const restoreCopies = (slug: string) => volumesLabelled(snapshotLabel(slug));

/** Every service's leftover pre-restore copies (logged when the agent starts). */
export async function leftoverRestoreCopies(): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const v of await volumesLabelled('hangar.prerestore')) {
    const r = await run('docker', ['volume', 'inspect', '--format', '{{index .Labels "hangar.prerestore"}}', v], {
      timeoutMs: 60_000,
    });
    const slug = r.stdout.trim() || '?';
    (out[slug] ??= []).push(v);
  }
  return out;
}

// A name of its own for each restore's copy: a copy an earlier restore left
// (the last good data, if putting it back failed) is never replaced. Copies
// are told apart from live volumes by their label (hangar.prerestore), never
// by their name: a service may be called "prerestore-cache".
export const snapshotName = (volume: string, d = new Date()) =>
  `${volume}_prerestore_${d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.(\d+)Z$/, '$1Z')}`;

/**
 * The service's live Docker volumes: those of its compose project, less any
 * pre-restore copy (by label). Each named volume its compose.yml declares
 * must be among them: a restore never goes ahead with a volume it would not
 * copy first.
 */
export async function serviceVolumes(slug: string): Promise<string[]> {
  const r = await run(
    'docker',
    ['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=hangar_svc_${slug}`],
    { timeoutMs: 60_000 },
  );
  if (r.code !== 0) throw new Error(`docker volume ls: ${tail(r.stderr, 2)}`);
  const copies = new Set(await volumesLabelled('hangar.prerestore'));
  const live = r.stdout
    .split('\n')
    .map((v) => v.trim())
    .filter((v) => VOLUME_RE.test(v) && !copies.has(v));
  // What compose.yml declares (an unreadable one is an error, not "none").
  const declared = composeVolumes(await fs.readFile(path.join(serviceDir(slug), 'compose.yml'), 'utf8')).map((v) =>
    volumeName(slug, v.name),
  );
  const missing = [...new Set(declared)].filter((v) => !live.includes(v));
  if (missing.length) throw new Error(`the data volume(s) ${missing.join(', ')} were not found`);
  if (!live.length) throw new Error('the service has no data volume to copy');
  return live;
}

// The copy is checked as well as made: same number of files and folders on
// both sides (the service is stopped, nothing changes them meanwhile).
const COPY_CHECK =
  "a=$(cd /hangar-from && find . | wc -l | tr -d ' ') && b=$(cd /hangar-to && find . | wc -l | tr -d ' ') && " +
  '{ [ "$a" -eq "$b" ] || { echo "the copy is incomplete: $a entries in the source, $b in the copy" >&2; exit 1; }; }';

export async function copyVolume(from: string, to: string, wipe: boolean) {
  await runOk(
    'docker',
    [
      'run',
      '--rm',
      '-v',
      `${from}:/hangar-from:ro`,
      '-v',
      `${to}:/hangar-to`,
      HELPER_IMAGE,
      'sh',
      '-c',
      `${wipe ? 'find /hangar-to -mindepth 1 -delete && ' : ''}cp -a /hangar-from/. /hangar-to/ && ${COPY_CHECK}`,
    ],
    { timeoutMs: 6 * 3600_000 },
  );
}

async function snapshotVolumes(slug: string): Promise<Snapshot[]> {
  const out: Snapshot[] = [];
  try {
    const at = new Date();
    for (const volume of await serviceVolumes(slug)) {
      const copy = snapshotName(volume, at);
      // `docker volume create` of an existing name succeeds and keeps its
      // contents: never reuse one.
      const there = await run('docker', ['volume', 'inspect', copy], { timeoutMs: 60_000 });
      if (there.code === 0) throw new Error(`a volume named ${copy} already exists`);
      await runOk('docker', ['volume', 'create', '--label', snapshotLabel(slug), copy], { timeoutMs: 60_000 });
      out.push({ volume, copy });
      // Ours (labelled for this service) before anything goes into it: a
      // name Docker would create on the fly in `docker run -v` is not.
      const label = await run(
        'docker',
        ['volume', 'inspect', '--format', '{{index .Labels "hangar.prerestore"}}', copy],
        {
          timeoutMs: 60_000,
        },
      );
      if (label.code !== 0 || label.stdout.trim() !== slug) throw new Error(`the copy ${copy} could not be created`);
      await copyVolume(volume, copy, false);
    }
    return out;
  } catch (e) {
    await dropSnapshots(out);
    throw e;
  }
}

async function rollbackVolumes(snaps: Snapshot[]) {
  if (!snaps.length) throw new Error('there is no copy to put back');
  for (const s of snaps) await copyVolume(s.copy, s.volume, true);
}

async function dropSnapshots(snaps: Snapshot[]) {
  for (const s of snaps) await run('docker', ['volume', 'rm', '-f', s.copy], { timeoutMs: 120_000 });
}

// The services on this server; throws when the folder cannot be read (a
// missing folder is none): see listProjects.
export async function listServices(): Promise<string[]> {
  return (await readDirsOrNone(SERVICES)).filter((e) => SERVICE_SLUG_RE.test(e)).sort();
}
