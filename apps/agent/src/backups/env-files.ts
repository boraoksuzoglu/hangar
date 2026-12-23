// Env files of apps (apps/<slug>/env) and services (services/<slug>/.env)
// for the Hangar registry backup and disaster recovery across servers.
//
// - Every server: readEnvFiles hands the core the env files of the slugs it
//   names (a joined server's apps and services, for the registry backup that
//   the main server's agent encrypts and uploads).
// - Main server: writeServerEnvTree lays those out under servers/<name>/ in a
//   private temp dir for the backup tarball; after `./hangar restore-all`
//   they are kept in $HANGAR_HOME/restore/servers/ until the server that owns
//   them connects (keptServerEnv / forgetServerEnv).
// - Joined server: putBackEnvFiles writes back what it is missing; it never
//   overwrites a file it has.
//
// The contents are secrets: they are never logged, only held in memory or in
// 0600 files.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SLUG_RE } from '../supabase/project-env.ts';
import { AgentError, HANGAR_HOME } from '../supabase/projects.ts';
import { SERVER_NAME_RE } from '../lib/patterns.ts';

export type EnvFiles = { apps: Record<string, string>; services: Record<string, string> };
export type ServerEnv = EnvFiles & { name: string };

const MAX_FILE = 1024 * 1024;

const appEnvPath = (slug: string) => path.join(HANGAR_HOME, 'apps', slug, 'env');
const serviceEnvPath = (slug: string) => path.join(HANGAR_HOME, 'services', slug, '.env');
// Where createService({ restoreEnv }) looks for a service's old .env.
const stagedServiceEnvPath = (slug: string) => path.join(HANGAR_HOME, 'restore', 'hangar', 'services', slug, '.env');
export const keptDir = () => path.join(HANGAR_HOME, 'restore', 'servers');

function slugs(v: unknown, what: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 1000) throw new AgentError(400, `${what}: a list of slugs is expected`);
  for (const s of v) if (typeof s !== 'string' || !SLUG_RE.test(s)) throw new AgentError(400, `${what}: invalid slug`);
  return [...new Set(v as string[])];
}

function contents(v: unknown, what: string): Record<string, string> {
  if (v === undefined) return {};
  if (!v || typeof v !== 'object' || Array.isArray(v))
    throw new AgentError(400, `${what}: an object of slug -> content is expected`);
  const out: Record<string, string> = {};
  for (const [slug, text] of Object.entries(v as Record<string, unknown>)) {
    if (!SLUG_RE.test(slug)) throw new AgentError(400, `${what}: invalid slug`);
    // The message never includes the content.
    if (typeof text !== 'string' || text.length > MAX_FILE || text.includes('\0'))
      throw new AgentError(400, `${what}: invalid content for ${slug}`);
    out[slug] = text;
  }
  return out;
}

async function readIfThere(file: string): Promise<string | null> {
  try {
    const st = await fs.stat(file);
    if (!st.isFile() || st.size > MAX_FILE) return null;
    return await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

async function writePrivate(file: string, text: string) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  await fs.writeFile(tmp, text, { mode: 0o600 });
  await fs.rename(tmp, file);
}

/** The env files of the given apps and services on this server (missing ones are left out). */
export async function readEnvFiles(input: { apps?: unknown; services?: unknown }): Promise<EnvFiles> {
  const out: EnvFiles = { apps: {}, services: {} };
  for (const slug of slugs(input?.apps, 'apps')) {
    const t = await readIfThere(appEnvPath(slug));
    if (t !== null) out.apps[slug] = t;
  }
  for (const slug of slugs(input?.services, 'services')) {
    const t = await readIfThere(serviceEnvPath(slug));
    if (t !== null) out.services[slug] = t;
  }
  return out;
}

export function validateServers(v: unknown): ServerEnv[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 100) throw new AgentError(400, 'servers: a list is expected');
  const seen = new Set<string>();
  return v.map((s) => {
    const name = (s as { name?: unknown })?.name;
    if (typeof name !== 'string' || !SERVER_NAME_RE.test(name) || seen.has(name))
      throw new AgentError(400, 'servers: invalid server name');
    seen.add(name);
    return {
      name,
      apps: contents((s as EnvFiles).apps, 'apps'),
      services: contents((s as EnvFiles).services, 'services'),
    };
  });
}

/** Writes servers/<name>/apps/<slug>/env and servers/<name>/services/<slug>/.env under dir; returns the relative paths. */
export async function writeServerEnvTree(dir: string, servers: ServerEnv[]): Promise<string[]> {
  const rel: string[] = [];
  const add = async (p: string, text: string) => {
    await writePrivate(path.join(dir, p), text);
    rel.push(p);
  };
  for (const s of servers) {
    for (const [slug, text] of Object.entries(s.apps))
      await add(path.posix.join('servers', s.name, 'apps', slug, 'env'), text);
    for (const [slug, text] of Object.entries(s.services))
      await add(path.posix.join('servers', s.name, 'services', slug, '.env'), text);
  }
  return rel;
}

/** A private temp dir (in memory where possible), removed after fn. */
export async function withPrivateDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const base = existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir();
  const dir = await fs.mkdtemp(path.join(base, 'hangar-env-'));
  await fs.chmod(dir, 0o700);
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** After restore-all: the joined servers' env files from the backup, still waiting for their server. */
export async function keptServerEnv(): Promise<EnvFiles> {
  const out: EnvFiles = { apps: {}, services: {} };
  const root = keptDir();
  for (const name of await fs.readdir(root).catch(() => [] as string[])) {
    if (!SERVER_NAME_RE.test(name)) continue;
    for (const kind of ['apps', 'services'] as const) {
      for (const slug of await fs.readdir(path.join(root, name, kind)).catch(() => [] as string[])) {
        if (!SLUG_RE.test(slug)) continue;
        const t = await readIfThere(path.join(root, name, kind, slug, kind === 'apps' ? 'env' : '.env'));
        if (t !== null) out[kind][slug] = t;
      }
    }
  }
  return out;
}

/** Drops kept env files once the server that owns them has them. */
export async function forgetServerEnv(input: { apps?: unknown; services?: unknown }) {
  const root = keptDir();
  const apps = slugs(input?.apps, 'apps');
  const services = slugs(input?.services, 'services');
  let removed = 0;
  for (const name of await fs.readdir(root).catch(() => [] as string[])) {
    if (!SERVER_NAME_RE.test(name)) continue;
    for (const [kind, list] of [
      ['apps', apps],
      ['services', services],
    ] as const) {
      for (const slug of list) {
        const d = path.join(root, name, kind, slug);
        if (!existsSync(d)) continue;
        await fs.rm(d, { recursive: true, force: true });
        removed++;
      }
      await fs.rmdir(path.join(root, name, kind)).catch(() => {});
    }
    await fs.rmdir(path.join(root, name)).catch(() => {});
  }
  await fs.rmdir(root).catch(() => {});
  return { removed };
}

export type PutBack = { apps: Record<string, 'written' | 'present'>; services: Record<string, 'staged' | 'present'> };

/**
 * Joined server, after the main server was restored: writes the app env
 * files it is missing, and stages the .env of services it does not have
 * (createService with restoreEnv takes the old passwords from there).
 * Nothing it has is overwritten.
 */
export async function putBackEnvFiles(input: { apps?: unknown; services?: unknown }): Promise<PutBack> {
  const apps = contents(input?.apps, 'apps');
  const services = contents(input?.services, 'services');
  const out: PutBack = { apps: {}, services: {} };
  for (const [slug, text] of Object.entries(apps)) {
    if (existsSync(appEnvPath(slug))) out.apps[slug] = 'present';
    else {
      await writePrivate(appEnvPath(slug), text);
      out.apps[slug] = 'written';
    }
  }
  for (const [slug, text] of Object.entries(services)) {
    if (existsSync(path.dirname(serviceEnvPath(slug)))) out.services[slug] = 'present';
    else {
      await writePrivate(stagedServiceEnvPath(slug), text);
      out.services[slug] = 'staged';
    }
  }
  return out;
}
