// Per-project resource limits: memory per service and a CPU cap (cores per
// service), as values in the project's .env read by hangar.override.yml.
// Empty = the template's default (memory) or no limit (CPU).

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { runOk, withLock } from './exec.ts';
import { parseEnv, patchEnv } from './project-env.ts';
import { AgentError, projectDir } from './projects.ts';
import { parseCpus } from './cpus.ts';

const TEMPLATES = process.env.HANGAR_TEMPLATES ?? path.resolve(import.meta.dirname, '../../../templates');

// panel key -> .env variable, template default
export const MEMORY: Record<string, [string, string]> = {
  db: ['HANGAR_MEM_DB', '1g'],
  realtime: ['HANGAR_MEM_REALTIME', '512m'],
  storage: ['HANGAR_MEM_STORAGE', '384m'],
  rest: ['HANGAR_MEM_REST', '384m'],
  auth: ['HANGAR_MEM_AUTH', '256m'],
  meta: ['HANGAR_MEM_META', '256m'],
  'api-gw': ['HANGAR_MEM_API_GW', '256m'],
  studio: ['HANGAR_MEM_STUDIO', '768m'],
  functions: ['FUNCTIONS_MEMORY_LIMIT', '1g'],
  imgproxy: ['HANGAR_MEM_IMGPROXY', '512m'],
  supavisor: ['HANGAR_MEM_POOLER', '512m'],
};

export async function getLimits(slug: string) {
  const file = path.join(projectDir(slug), '.env');
  if (!existsSync(file)) throw new AgentError(404, `project ${slug} not found`);
  const env = parseEnv(await fs.readFile(file, 'utf8'));
  return {
    memory: Object.fromEntries(
      Object.entries(MEMORY).map(([k, [v, def]]) => [k, { value: env.get(v) ?? '', default: def }]),
    ),
    cpus: env.get('HANGAR_CPUS') ?? '',
  };
}

export async function setLimits(slug: string, input: { memory?: Record<string, unknown>; cpus?: unknown }) {
  const dir = projectDir(slug);
  if (!existsSync(path.join(dir, '.env'))) throw new AgentError(404, `project ${slug} not found`);
  const values: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.memory ?? {})) {
    if (!(k in MEMORY)) throw new AgentError(400, `unknown service ${k}`);
    const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
    if (s && !/^\d{2,5}m$|^\d{1,2}(\.\d)?g$/.test(s)) throw new AgentError(400, `${k}: memory like 512m or 2g`);
    values[MEMORY[k][0]] = s;
  }
  if (input.cpus !== undefined) values.HANGAR_CPUS = parseCpus(input.cpus) ?? '';
  return withLock(slug, async () => {
    const text = await fs.readFile(path.join(dir, '.env'), 'utf8');
    await fs.writeFile(path.join(dir, '.env'), patchEnv(text, values), { mode: 0o600 });
    // Older projects' override has no cpus lines yet.
    await fs.copyFile(path.join(TEMPLATES, 'supabase/hangar.override.yml'), path.join(dir, 'hangar.override.yml'));
    // Only the containers whose limits changed are recreated.
    await runOk('docker', ['compose', 'up', '-d', '--wait', '--wait-timeout', '300'], { cwd: dir, timeoutMs: 600_000 });
    return getLimits(slug);
  });
}
