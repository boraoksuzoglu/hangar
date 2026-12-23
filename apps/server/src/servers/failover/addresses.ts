// Addresses and certificates of what is protected.

import { db, kvGet, type Project } from '../../lib/db.ts';
import { config } from '../../lib/config.ts';
import { HttpError } from '../../lib/errors.ts';
import * as nodes from '../nodes.ts';
import { type App, type Deployment } from '../../apps/apps.ts';
import { type Service } from '../../services/services.ts';
import { extraDomains, syncProxy, type ProxySite } from '../../supabase/projects.ts';
import {
  groupOfApp,
  type Group,
  isPanel,
  panelDomains,
  membersOf,
  servicesOf,
  projectsOf,
  groupOfMember,
  type Server,
  pairs,
  groupsOf,
  placeOf,
  inGuard,
  seenOf,
  panelOf,
  other,
} from './model.ts';

/** Refuses a change that would take the app out of the group behind the guards' back. */
export function notProtected(slug: string) {
  if (groupOfApp(slug)) throw new HttpError(409, 'FAILOVER_PROTECTED', { app: slug });
}

export function domainsOf(a: App): string[] {
  if (!a.domain) return [];
  const more = db.prepare('SELECT domain FROM app_domains WHERE app_id = ? ORDER BY domain').all(a.id) as {
    domain: string;
  }[];
  return [a.domain, ...more.map((d) => d.domain)];
}

/** The addresses of a project: its own, more of them, and those that only lead to it. */
export function projectDomains(x: Project): string[] {
  if (!x.domain) return [];
  const more = db.prepare('SELECT domain FROM resource_redirects WHERE project_id = ? ORDER BY domain').all(x.id) as {
    domain: string;
  }[];
  return [x.domain, ...extraDomains(x), ...more.map((d) => d.domain)];
}

export function serviceDomains(s: Service): string[] {
  if (!s.domain) return [];
  const more = db.prepare('SELECT domain FROM resource_redirects WHERE service_id = ? ORDER BY domain').all(s.id) as {
    domain: string;
  }[];
  return [s.domain, ...more.map((d) => d.domain)];
}

export const addressesOf = (g: Group) => [
  ...(isPanel(g) ? panelDomains() : []),
  ...membersOf(g).flatMap(domainsOf),
  ...servicesOf(g).flatMap(serviceDomains),
  ...projectsOf(g).flatMap(projectDomains),
];

/** A change its copy cannot follow, or that would pull it out from under the guards. */
export function projectNotProtected(x: Pick<Project, 'slug' | 'name'>) {
  if (groupOfMember('project', x.slug)) throw new HttpError(409, 'FAILOVER_PROTECTED', { app: x.name });
}

/** Every address that failover moves, with the server it points at now. */
export function protectedDomains(): Map<string, Server> {
  const out = new Map<string, Server>();
  for (const p of pairs()) for (const g of groupsOf(p)) for (const d of addressesOf(g)) out.set(d, placeOf(g));
  return out;
}

// Addresses a standby server has a certificate for. Without one its proxy
// would try to request it, for an address that points elsewhere.
export const certsOn = (): Record<string, string[]> => JSON.parse(kvGet('failover_certs') ?? '{}');

export const proxyOn = (s: Server) =>
  s ? (nodes.listServers().find((x) => x.id === s)?.info.proxyMode ?? 'none') : config.proxyMode;

const imageTag = (d: Deployment) => Number(/:(\d+)$/.exec(d.image ?? '')?.[1]) || undefined;

/** The deployment a server's guard would start, when it is not the live one. */
function versionOn(g: Group, s: Server, a: App) {
  const id = inGuard(seenOf(s)?.status, g)?.versions?.[a.slug];
  if (!id || id === a.live_deployment_id) return undefined;
  return db.prepare('SELECT * FROM deployments WHERE id = ? AND app_id = ?').get(id, a.id) as Deployment | undefined;
}

/** The same sites on the server that stands by (called by syncProxy). */
export function addStandbySites(main: ProxySite[], remote: Map<number, ProxySite[]>) {
  const have = certsOn();
  const extra: [Server, ProxySite][] = [];
  for (const p of pairs())
    for (const g of groupsOf(p)) {
      for (const [x, domains] of [
        ...projectsOf(g).map((x) => [x, projectDomains(x)] as const),
        ...servicesOf(g).map((x) => [x, serviceDomains(x)] as const),
        ...panelOf(g).map((x) => [x, panelDomains()] as const),
      ]) {
        const to = other(p, x.server_id ?? null);
        if (proxyOn(to) === 'none') continue;
        const mine = new Set(domains.filter((d) => have[String(to ?? 0)]?.includes(d)));
        for (const s of (x.server_id ? remote.get(x.server_id) : main) ?? [])
          if (mine.has(s.domain)) extra.push([to, structuredClone(s)]);
      }
      for (const a of membersOf(g)) {
        const to = other(p, a.server_id);
        if (proxyOn(to) === 'none') continue;
        const mine = new Set(domainsOf(a).filter((d) => have[String(to ?? 0)]?.includes(d)));
        // The version that would start there: a newer one may still be on its way.
        const there = versionOn(g, to, a);
        for (const s of (a.server_id ? remote.get(a.server_id) : main) ?? [])
          if (mine.has(s.domain))
            extra.push([
              to,
              {
                ...structuredClone(s),
                ...(there && s.kind === 'app' ? { port: there.host_port ?? s.port } : {}),
                ...(there && s.kind === 'static' ? { deploy: imageTag(there) ?? s.deploy } : {}),
              },
            ]);
      }
    }
  for (const [to, site] of extra) {
    if (!to) main.push(site);
    else if (remote.has(to)) remote.get(to)!.push(site);
    else remote.set(to, [site]);
  }
}

// The proxies have to be told; tried again until it worked.
let proxyDue = false;
export const proxyChanged = () => void (proxyDue = true);

export async function settleProxy() {
  if (!proxyDue) return;
  proxyDue = false;
  try {
    await syncProxy();
  } catch (e) {
    proxyDue = true;
    throw e;
  }
}
