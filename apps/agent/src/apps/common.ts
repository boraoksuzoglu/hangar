// The folder, names and network of an app.

import fs from 'node:fs/promises';
import path from 'node:path';
import { run } from '../lib/exec.ts';
import { AgentError, HANGAR_HOME } from '../supabase/projects.ts';
import { agentConfig } from '../lib/config.ts';
import { SLUG_RE } from '../lib/patterns.ts';
import { shq } from './detect.ts';

const APPS = path.join(HANGAR_HOME, 'apps');

export const APP_SLUG_RE = SLUG_RE;

export function appDir(slug: string) {
  if (!APP_SLUG_RE.test(slug)) throw new AgentError(400, 'invalid app slug');
  return path.join(APPS, slug);
}

const PROXY_MODE = agentConfig().proxyMode;

export const servesFiles = () => PROXY_MODE === 'nginx' || PROXY_MODE === 'caddy';

const SVC_NET_RE = /^hangar-svc-[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

export function validateNetworks(n: unknown) {
  if (n === undefined) return;
  if (!Array.isArray(n) || n.length > 10 || n.some((x) => typeof x !== 'string' || !SVC_NET_RE.test(x)))
    throw new AgentError(400, 'invalid networks');
}

export const imageName = (slug: string, id: number) => `hangar-app/${slug}:${id}`;

export async function writeEnvFiles(workDir: string, env: Record<string, string>) {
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

// Apps whose folders are being replaced: nothing of theirs starts meanwhile
// (a job, a worker, the app itself would run on half of the data).
export const restoring = new Set<string>();

export function notRestoring(slug: string) {
  if (restoring.has(slug))
    throw new AgentError(409, 'the persistent folders of this app are being restored', 'APP_FOLDERS_BUSY');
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
