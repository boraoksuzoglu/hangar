// The folder and the containers of a service.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { run, tail } from '../lib/exec.ts';
import { parseEnv } from '../supabase/project-env.ts';
import { AgentError, HANGAR_HOME } from '../supabase/projects.ts';
import { composeVolumes } from './compose-volumes.ts';
import { isSize, type SizeId } from './sizes.ts';
import { agentConfig } from '../lib/config.ts';
import { SLUG_RE } from '../lib/patterns.ts';
import { serviceProtected } from '../failover/local.ts';
import { type Manifest } from './templates.ts';
import { volumesLabelled, VOLUME_RE } from './restore.ts';

const TEMPLATES = agentConfig().templates;

export const TPL = path.join(TEMPLATES, 'services');

export const SERVICES = path.join(HANGAR_HOME, 'services');

export const SERVICE_SLUG_RE = SLUG_RE;

export const HELPER_IMAGE = 'alpine:3';

export function serviceDir(slug: string) {
  if (!SERVICE_SLUG_RE.test(slug)) throw new AgentError(400, 'invalid service slug');
  return path.join(SERVICES, slug);
}

/** The guard starts and stops a protected service, and its copy must stay the same (failover/services.ts). */
export function notProtected(slug: string) {
  if (serviceProtected(slug))
    throw new AgentError(409, `failover protects ${slug}`, 'FAILOVER_SERVICE_PROTECTED', { service: slug });
}

export async function readEnv(slug: string): Promise<Map<string, string>> {
  try {
    return parseEnv(await fs.readFile(path.join(serviceDir(slug), '.env'), 'utf8'));
  } catch {
    throw new AgentError(404, `service ${slug} not found`);
  }
}

export async function readManifest(slug: string): Promise<Manifest> {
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

export function compose(slug: string, args: string[], timeoutMs = 600_000, env?: NodeJS.ProcessEnv) {
  return run('docker', ['compose', ...args], { cwd: serviceDir(slug), timeoutMs, env });
}

export async function composeOk(slug: string, args: string[], timeoutMs = 600_000, env?: NodeJS.ProcessEnv) {
  const r = await compose(slug, args, timeoutMs, env);
  if (r.code !== 0) throw new AgentError(500, `docker compose ${args[0]} failed: ${tail(r.stderr || r.stdout)}`);
  return r.stdout;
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
export async function redisAofOn(slug: string, service: string) {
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

// GNU tar in the service's own container. Its exit code 1 means a file changed
// or went away while it was read, which a running site does all the time; a
// file it could not read is 2, and fails the backup.
export const liveTar = (l: { path: string; exclude?: string[] }) =>
  `tar -C '${l.path}' ${(l.exclude ?? []).map((x) => `--exclude='${x}' `).join('')}-cf - . ; s=$?; [ $s -le 1 ]`;

export const volumeName = (slug: string, volume: string) => `hangar_svc_${slug}_${volume}`;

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
