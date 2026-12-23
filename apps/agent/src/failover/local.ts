// Between the agent and the guard on the same server. An app that failover
// protects is started and stopped by the guard; the agent, which deploys it,
// asks first and says what should run afterwards.

import http from 'node:http';
import path from 'node:path';
import { agentConfig } from '../lib/config.ts';
import { run, tail } from '../lib/exec.ts';
import { AgentError } from '../supabase/projects.ts';
import { failoverStore, type Desired } from './store.ts';

export const store = failoverStore(agentConfig().home);

export const guardSocket = () =>
  path.join(
    agentConfig().agentSocket.startsWith('/') ? path.dirname(agentConfig().agentSocket) : store.dir,
    'guard.sock',
  );

export function guardCall<T>(
  method: 'GET' | 'POST',
  route: string,
  body: unknown = {},
  timeoutMs = 15_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const data = method === 'POST' ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        socketPath: guardSocket(),
        agent: false, // a kept connection may be one to a guard that was replaced
        method,
        path: route,
        headers: {
          authorization: `Bearer ${agentConfig().agentToken}`,
          ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
        },
      },
      async (res) => {
        try {
          let raw = '';
          for await (const c of res) raw += c;
          const out = JSON.parse(raw);
          if (res.statusCode === 200) resolve(out as T);
          else reject(new AgentError(res.statusCode ?? 502, out.error ?? 'the guard refused', out.code, out.params));
        } catch (e) {
          reject(new AgentError(502, `the failover guard: ${(e as Error).message}`, 'FAILOVER_GUARD_DOWN'));
        }
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('no answer')));
    req.on('error', (e) =>
      reject(new AgentError(503, `the failover guard does not answer (${e.message})`, 'FAILOVER_GUARD_DOWN')),
    );
    req.end(data);
  });
}

/** Protected, or a copy for the other server: Docker never starts it by itself. */
export const isProtected = (slug: string) => store.desired(slug) !== null;
export const restartPolicy = (slug: string) => (isProtected(slug) ? 'no' : 'unless-stopped');

const PAUSE_MS = 2 * 60_000;

/**
 * Around everything that starts or stops containers of an app. A protected
 * app is only touched while this server may run it, and the guard keeps its
 * hands off meanwhile. `settled: false`: the change goes on after `fn` (a
 * deploy is over only once the core has switched the proxy and `setDesired`
 * was called).
 */
export async function whileChanging<T>(slug: string, fn: () => Promise<T>, settled = true): Promise<T> {
  if (!isProtected(slug)) return fn();
  const pause = () =>
    guardCall<{ protected: boolean; allowed: boolean }>('POST', '/pause', { app: slug, ms: PAUSE_MS });
  const r = await pause();
  if (!r.protected) return fn();
  if (!r.allowed)
    throw new AgentError(409, `failover: ${slug} may not run on this server right now`, 'FAILOVER_NOT_HERE');
  const again = setInterval(() => void pause().catch(() => {}), PAUSE_MS / 4);
  let ok = false;
  try {
    const out = await fn();
    ok = true;
    return out;
  } finally {
    clearInterval(again);
    if (settled || !ok) await guardCall('POST', '/pause', { app: slug, ms: 0 }).catch(() => {});
  }
}

// ---------------- a service ----------------

/** What the guard knows a service as: its database, and the app visitors come to (failover/services.ts). */
export const serviceDb = (slug: string) => `svc-${slug}`;
export const serviceKey = (slug: string) => `svc.${slug}`;
export const serviceProtected = (slug: string) => !!store.database(serviceDb(slug)) || isProtected(serviceKey(slug));

/** Here only as a copy for the other server: nothing but the guard touches it. */
export function isServiceCopy(slug: string) {
  const db = store.database(serviceDb(slug));
  if (db) return db.mode !== 'primary';
  // Without a database: it was never used here since the other server had it.
  const folders = store.desired(serviceKey(slug))?.folders ?? [];
  return folders.some((f) => !store.files(`${serviceKey(slug)}@${f.id}`)?.owned);
}

// ---------------- a Supabase project ----------------

/** What the guard knows a project's containers as. */
export const projectKey = (slug: string) => `sb.${slug}`;
/** Where it keeps its Storage files, unless they are in a bucket. */
export const projectFiles = (key: string) =>
  path.join(agentConfig().home, 'projects', key.replace(/^sb\./, ''), 'volumes/storage');
/** Started when someone opens the panel, never by the guard. */
const ON_DEMAND = ['studio', 'meta'];

/** The containers that make up a project, apart from its database. */
export async function projectBoxes(slug: string) {
  const format = '{{.Label "com.docker.compose.service"}} {{.Names}}';
  const filter = `label=com.docker.compose.project=hangar-${slug}`;
  const r = await run('docker', ['ps', '-a', '--filter', filter, '--format', format], { timeoutMs: 30_000 });
  if (r.code !== 0) throw new AgentError(500, `docker ps failed: ${tail(r.stderr)}`);
  const all = r.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' '))
    .filter(([service]) => service !== 'db' && !ON_DEMAND.includes(service));
  return {
    gateway: all.find(([service]) => service === 'api-gw')?.[1] ?? null,
    others: all.filter(([service]) => service !== 'api-gw').map(([, name]) => name),
  };
}

const CHANGES = ['up', 'stop', 'restart', 'rm', 'down'];
/** What a `docker compose` call does: its first word that is not an option. */
const verb = (args: string[]) => args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '--profile') ?? '';

/**
 * Around every `docker compose` call for a project. One that starts or stops
 * something is only made where the project may run, and afterwards the guard
 * keeps running what is there then (a component may have come or gone).
 */
export async function composing<T extends { code: number }>(slug: string, args: string[], fn: () => Promise<T>) {
  const key = projectKey(slug);
  if (!CHANGES.includes(verb(args)) || !isProtected(key)) return fn();
  return whileChanging(key, async () => {
    const out = await fn();
    const { gateway, others } = await projectBoxes(slug);
    const cur = store.desired(key);
    if (cur && gateway) store.saveDesired(key, { ...cur, container: gateway, workers: others });
    return out;
  });
}

/** Here only as a copy for the other server: nothing but the guard touches it. */
export function isProjectCopy(slug: string) {
  const db = store.database(`sb-${slug}`);
  return !!db && db.mode !== 'primary';
}

/** What of the app runs from now on, if it is protected. */
export async function setDesired(slug: string, change: Partial<Desired>) {
  const cur = store.desired(slug);
  if (!cur) return;
  store.saveDesired(slug, { ...cur, ...change });
  await guardCall('POST', '/pause', { app: slug, ms: 0 }).catch(() => {});
}
