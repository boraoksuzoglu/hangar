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
// Size presets (services/sizes.ts) set the memory limits and the settings
// inside each container; HANGAR_SIZE in .env. Services made before sizes
// have none and keep their compose.yml and .env as they are until a size is
// picked (PUT /services/:slug/size).

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { run, tail, withLock } from '../lib/exec.ts';
import { formatValue, parseEnv, patchEnv } from '../supabase/project-env.ts';
import { receiptOf, requireOrigin, requireReceipt, writeReceipt } from '../lib/receipts.ts';
import { AgentError, HANGAR_HOME, readDirsOrNone } from '../supabase/projects.ts';
import { isSize, renderSize, sizeForMemory, sizingOf, type SizeId } from './sizes.ts';
import { parseCpus } from '../lib/cpus.ts';
import {
  serviceDir,
  SERVICES,
  TPL,
  composeOk,
  serviceStatus,
  notProtected,
  readManifest,
  redisAofOn,
  readEnv,
  compose,
  fill,
  SERVICE_SLUG_RE,
} from './common.ts';
import { listTemplates, templateManifest } from './templates.ts';
import { waitHttp, umamiSetup, wordpressSetup } from './first-run.ts';
import { restoreCopies } from './restore.ts';
export {
  SERVICE_SLUG_RE,
  serviceDir,
  fill,
  type ServiceStatus,
  serviceStatus,
  liveTar,
  serviceVolumes,
} from './common.ts';
export { type Step, type Manifest, type TemplateInfo, listTemplates, templateManifest } from './templates.ts';
export {
  MARIADB_RESTORE,
  restoreService,
  completeSqlDump,
  SQL_DUMP_END,
  restoreCopies,
  leftoverRestoreCopies,
  snapshotName,
  copyVolume,
} from './restore.ts';
import { withoutVpn } from '../vpn/networks.ts';
export { freezeStops, backupService, listServiceBackups } from './backup.ts';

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

async function writeEnvFile(slug: string, text: string) {
  const file = path.join(serviceDir(slug), '.env');
  await fs.writeFile(`${file}.tmp`, text, { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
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
      // again once the restore is accepted (server backups/dr.ts).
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
    await withoutVpn(`hangar-svc-${slug}`, () => composeOk(slug, ['down', '-v', '--remove-orphans']));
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

// The services on this server; throws when the folder cannot be read (a
// missing folder is none): see listProjects.
export async function listServices(): Promise<string[]> {
  return (await readDirsOrNone(SERVICES)).filter((e) => SERVICE_SLUG_RE.test(e)).sort();
}
