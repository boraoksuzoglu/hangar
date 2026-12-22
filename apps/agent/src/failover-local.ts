// Between the agent and the guard on the same server. An app that failover
// protects is started and stopped by the guard; the agent, which deploys it,
// asks first and says what should run afterwards.

import http from 'node:http';
import path from 'node:path';
import { agentConfig } from './config.ts';
import { AgentError } from './projects.ts';
import { failoverStore, type Desired } from './failover-store.ts';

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

/** What of the app runs from now on, if it is protected. */
export async function setDesired(slug: string, change: Partial<Desired>) {
  const cur = store.desired(slug);
  if (!cur) return;
  store.saveDesired(slug, { ...cur, ...change });
  await guardCall('POST', '/pause', { app: slug, ms: 0 }).catch(() => {});
}
