// Failover (optional): two servers watch each other, and what is protected
// starts on the other one when its own is lost. The decision and the switch
// itself are the guards' work (apps/agent/src/failover-guard.ts): they need
// neither this panel nor each other to be there. The core
//   - pairs two servers and tells them what is protected,
//   - keeps the copy on the standby server ready (same version, same ports),
//     its certificates and its proxy sites; a database there is filled and
//     followed by the guards,
//   - follows: when a group moved, the registry says where it is,
//   - starts the way back (by hand, or at night if the admin wants that).

import { createHash, randomBytes } from 'node:crypto';
import { audit, db, kvDelete, kvGet, kvSet, type Project, type User } from './db.ts';
import { config } from './config.ts';
import { SERVER_VARS } from './config-vars.ts';
import { HttpError, type ErrorCode, type ErrorParams } from './errors.ts';
import { decrypt, encrypt } from './security.ts';
import { esc, notify } from './notify.ts';
import { notifyT } from './locale.ts';
import * as nodes from './nodes.ts';
import { getApp, linkedServices, buildRequest, supabaseEnv, type App, type Deployment } from './apps.ts';
import { getService, linkedApps, serviceBusy, serviceEnvFor, templates, type Service } from './services.ts';
import { secretFiles, secretFilesHash } from './secret-files.ts';
import { componentsOf, extraDomains, getProject, jobRunning, syncProxy, type ProxySite } from './projects.ts';
import { adoptRecords, cloudflareAccess, serverIps } from './dns.ts';
import { inRehearsal } from './rehearsal.ts';
import { every } from './schedule.ts';
import { localParts } from './report.ts';
import { log } from '../../agent/src/log.ts';
import { PANEL } from '../../agent/src/failover-docker.ts';

type Server = number | null; // null: the main one
type Pair = {
  id: number;
  tag: string;
  server_a: Server;
  server_b: Server;
  host_a: string;
  host_b: string;
  port: number;
  key_enc: string;
};
type Move = { at: string; to: Server; planned: boolean };
type Copy = { hash?: string; error?: string; tried?: number; at?: string };
type Group = {
  id: number;
  tag: string;
  pair_id: number;
  home: Server;
  epoch: number;
  way_back: 'button' | 'night';
  moves: string;
  copy: string;
};
type GuardGroup = {
  id: string;
  owner: string | null;
  epoch: number;
  open: boolean;
  mayRun: boolean;
  running: boolean;
  switching: boolean;
  missing: string[];
  versions: Record<string, number | null>;
  databases?: { id: string; mode: string | null; complete: boolean; receiving: boolean; error: string | null }[];
  files?: { complete: boolean | null; error: string | null } | null;
};
type GuardEvent = { id: number; at: string; type: string; groups: string[]; detail?: string };
type GuardStatus = {
  health: { lease: number | null; promise: number | null; peerSilent: number | null };
  problems: Record<string, string>;
  groups: GuardGroup[];
  events: GuardEvent[];
  error?: string;
};
type Status = {
  paired: boolean;
  me?: string;
  rev?: string;
  arch?: string;
  build?: string | null;
  bucketChanged?: boolean;
  guard?: GuardStatus;
};

export const DEFAULT_PORT = 7443;
const LEASE_OK_MS = 40_000;
const CERTS_MS = 3600_000;
const RETRY_MS = 2 * 60_000;
const HOST_RE = /^[A-Za-z0-9.:-]{1,253}$/;

const same = (a: Server | undefined, b: Server | undefined) => (a ?? null) === (b ?? null);
const label = (s: Server) => nodes.serverName(s) ?? nodes.mainLabel();
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 24);
const online = (s: Server) => nodes.isOnline(s);

// ---------------- the registry ----------------

const pairs = () => db.prepare('SELECT * FROM failover_pairs ORDER BY id').all() as Pair[];
const pairById = (id: number) => db.prepare('SELECT * FROM failover_pairs WHERE id = ?').get(id) as Pair | undefined;
export const pairOf = (server: Server) => pairs().find((p) => same(p.server_a, server) || same(p.server_b, server));
const groupsOf = (p: Pair) =>
  db.prepare('SELECT * FROM failover_groups WHERE pair_id = ? ORDER BY id').all(p.id) as Group[];
const membersOf = (g: Group) =>
  (
    db.prepare(`SELECT slug FROM failover_members WHERE group_id = ? AND kind = 'app' ORDER BY slug`).all(g.id) as {
      slug: string;
    }[]
  )
    .map((m) => getApp(m.slug))
    .filter((a): a is App => !!a);
const servicesOf = (g: Group) =>
  (
    db.prepare(`SELECT slug FROM failover_members WHERE group_id = ? AND kind = 'service' ORDER BY slug`).all(g.id) as {
      slug: string;
    }[]
  )
    .map((m) => getService(m.slug))
    .filter((s): s is Service => !!s);
const projectsOf = (g: Group) =>
  (
    db.prepare(`SELECT slug FROM failover_members WHERE group_id = ? AND kind = 'project' ORDER BY slug`).all(g.id) as {
      slug: string;
    }[]
  )
    .map((m) => getProject(m.slug))
    .filter((x): x is Project => !!x);
type Kind = 'app' | 'service' | 'project' | 'panel';
/** Hangar itself: the core with its registry. */
type Panel = { slug: 'core'; name: string; server_id: Server };
/** What failover is turned on for: an app, a service, a Supabase project, or the panel. */
export type Protectable =
  | { kind: 'app'; x: App }
  | { kind: 'service'; x: Service }
  | { kind: 'project'; x: Project }
  | { kind: 'panel'; x: Panel };
/** Where the core runs is not in the registry: this process knows. */
const here = (): Server => config.coreOn || null;
const thePanel = (): Panel => ({ slug: 'core', name: notifyT('failover:panel'), server_id: here() });
export const panel = (): Protectable => ({ kind: 'panel', x: thePanel() });
const isPanel = (g: Group) =>
  !!db.prepare(`SELECT 1 FROM failover_members WHERE group_id = ? AND kind = 'panel'`).get(g.id);
const panelOf = (g: Group) => (isPanel(g) ? [thePanel()] : []);
/** Its address moves along, if Hangar serves it. */
const panelDomains = () =>
  config.managePanelSite && config.proxyMode !== 'none' && config.panelUrl.startsWith('https://')
    ? [config.panelHost]
    : [];
/**
 * The services that can be copied live (the agent's failover-services.ts).
 * db: it has a database. alike: whose files only suit the same kind of
 * processor. web: visitors come to it. folders: it keeps files.
 */
const SERVICES: Record<string, { db?: true; alike?: true; web?: true; folders?: true }> = {
  postgres: { db: true, alike: true },
  redis: { db: true },
  mariadb: { db: true, alike: true },
  wordpress: { db: true, alike: true, web: true, folders: true },
  umami: { db: true, alike: true, web: true },
  'uptime-kuma': { web: true, folders: true },
};
const partsOf = (s: Service) => (Object.hasOwn(SERVICES, s.template) ? SERVICES[s.template] : {});
const groupOfMember = (kind: Kind, slug: string) =>
  db
    .prepare(
      `SELECT g.* FROM failover_groups g JOIN failover_members m ON m.group_id = g.id WHERE m.kind = ? AND m.slug = ?`,
    )
    .get(kind, slug) as Group | undefined;
export const groupOfApp = (slug: string) => groupOfMember('app', slug);
const groupFor = (t: Protectable) => groupOfMember(t.kind, t.x.slug);
/** As it is now: a switch may have moved it since it was read. */
const again = (t: Protectable): Protectable =>
  t.kind === 'app'
    ? { kind: 'app', x: getApp(t.x.slug)! }
    : t.kind === 'service'
      ? { kind: 'service', x: getService(t.x.slug)! }
      : t.kind === 'project'
        ? { kind: 'project', x: getProject(t.x.slug)! }
        : panel();
/** What people know the group by: a database only when there is nothing else. */
const namesOf = (g: Group) => {
  const main = [...panelOf(g), ...projectsOf(g), ...servicesOf(g).filter((s) => partsOf(s).web), ...membersOf(g)];
  return (main.length ? main : servicesOf(g)).map((x) => x.name);
};

const other = (p: Pair, s: Server): Server => (same(s, p.server_a) ? p.server_b : p.server_a);
const nameOn = (p: Pair, s: Server) => `${p.tag}-${same(s, p.server_a) ? 'a' : 'b'}`;
const placeOf = (g: Group): Server =>
  isPanel(g) ? here() : ((membersOf(g)[0] ?? projectsOf(g)[0] ?? servicesOf(g)[0])?.server_id ?? null);

/** Refuses a change that would take the app out of the group behind the guards' back. */
export function notProtected(slug: string) {
  if (groupOfApp(slug)) throw new HttpError(409, 'FAILOVER_PROTECTED', { app: slug });
}

function domainsOf(a: App): string[] {
  if (!a.domain) return [];
  const more = db.prepare('SELECT domain FROM app_domains WHERE app_id = ? ORDER BY domain').all(a.id) as {
    domain: string;
  }[];
  return [a.domain, ...more.map((d) => d.domain)];
}

/** The addresses of a project: its own, more of them, and those that only lead to it. */
function projectDomains(x: Project): string[] {
  if (!x.domain) return [];
  const more = db.prepare('SELECT domain FROM resource_redirects WHERE project_id = ? ORDER BY domain').all(x.id) as {
    domain: string;
  }[];
  return [x.domain, ...extraDomains(x), ...more.map((d) => d.domain)];
}
function serviceDomains(s: Service): string[] {
  if (!s.domain) return [];
  const more = db.prepare('SELECT domain FROM resource_redirects WHERE service_id = ? ORDER BY domain').all(s.id) as {
    domain: string;
  }[];
  return [s.domain, ...more.map((d) => d.domain)];
}
const addressesOf = (g: Group) => [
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
const certsOn = (): Record<string, string[]> => JSON.parse(kvGet('failover_certs') ?? '{}');
const proxyOn = (s: Server) =>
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

// ---------------- what the guards say ----------------

const seen = new Map<string, { at: number; status: Status | null; error: string; goodSince: number | null }>();
const seenOf = (s: Server) => seen.get(String(s ?? 0));

async function ask(s: Server): Promise<Status | null> {
  const before = seenOf(s);
  const r = await nodes.agentOn<Status>(s, 'GET', '/failover', undefined, 10_000).then(
    (status) => ({ status, error: status.guard?.error ?? '' }),
    (e: Error) => ({ status: null, error: e.message }),
  );
  const good = working(r.status);
  seen.set(String(s ?? 0), { at: Date.now(), ...r, goodSince: good ? (before?.goodSince ?? Date.now()) : null });
  return r.status;
}

const working = (s: Status | null) => {
  const lease = s?.guard?.health?.lease ?? null;
  return lease !== null && lease < LEASE_OK_MS;
};
const inGuard = (s: Status | null | undefined, g: Group) => s?.guard?.groups?.find((x) => x.id === g.tag);

/** Before a deploy: whether the app may run on the server the registry names. */
export async function mayDeploy(a: App): Promise<boolean> {
  const g = groupOfApp(a.slug);
  return !g || inGuard(await ask(a.server_id), g)?.mayRun === true;
}

// ---------------- pairing ----------------

/** Two servers from now on watch each other. */
export async function pair(
  user: User,
  input: { a?: unknown; b?: unknown; hostA?: unknown; hostB?: unknown; port?: unknown },
) {
  return alone('pairing', () => pairNow(user, input));
}

async function pairNow(user: User, input: Parameters<typeof pair>[1]) {
  const [a, b] = [nodes.resolveServer(input.a), nodes.resolveServer(input.b)];
  if (same(a, b)) throw new HttpError(400, 'FAILOVER_SAME_SERVER');
  for (const s of [a, b]) {
    if (pairOf(s)) throw new HttpError(409, 'FAILOVER_ALREADY_PAIRED', { server: label(s) });
    if (!online(s)) throw new HttpError(503, 'SERVER_NOT_CONNECTED');
  }
  const port = Number(input.port ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new HttpError(400, 'FAILOVER_PORT_INVALID');
  const [hostA, hostB] = [await hostOf(a, input.hostA), await hostOf(b, input.hostB)];

  const checks = await Promise.all(
    [a, b].map((s) =>
      nodes.agentOn<{ bucket: string }>(s, 'POST', '/failover/check', {}, 60_000).catch((e: HttpError) => {
        if (e.status === 404) throw new HttpError(409, 'FAILOVER_SERVER_OUTDATED', { server: label(s) });
        throw e;
      }),
    ),
  );
  if (checks[0].bucket !== checks[1].bucket) throw new HttpError(409, 'FAILOVER_BUCKETS_DIFFER');

  const p: Pair = {
    id: 0,
    tag: `p${randomBytes(5).toString('hex')}`,
    server_a: a,
    server_b: b,
    host_a: hostA,
    host_b: hostB,
    port,
    key_enc: encrypt(randomBytes(32).toString('base64')),
  };
  const done: Server[] = []; // one that belongs to another pair keeps it
  try {
    for (const s of [a, b]) {
      await pairOn(p, s);
      done.push(s);
    }
    await linkUp(p);
  } catch (e) {
    await Promise.all(
      done.map((s) => nodes.agentOn(s, 'DELETE', '/failover', undefined, 60_000).catch(() => undefined)),
    );
    throw e;
  }
  db.prepare(
    'INSERT INTO failover_pairs (tag, server_a, server_b, host_a, host_b, port, key_enc) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(p.tag, a, b, hostA, hostB, port, p.key_enc);
  audit(user.id, 'failover.pair', `${label(a)} + ${label(b)}`, `port ${port}`);
  return overview();
}

async function hostOf(s: Server, given: unknown): Promise<string> {
  const host = typeof given === 'string' ? given.trim() : '';
  if (host) {
    if (!HOST_RE.test(host)) throw new HttpError(400, 'FAILOVER_HOST_INVALID');
    return host;
  }
  const ips = s ? nodes.serverIps(s) : await serverIps();
  const found = ips.v4 ?? ips.v6;
  if (!found) throw new HttpError(400, 'FAILOVER_HOST_UNKNOWN', { server: label(s) });
  return found;
}

const pairOn = (p: Pair, s: Server) =>
  nodes.agentOn(
    s,
    'PUT',
    '/failover',
    {
      me: nameOn(p, s),
      peer: nameOn(p, other(p, s)),
      key: decrypt(p.key_enc),
      listen: { host: '::', port: p.port },
      to: { host: same(s, p.server_a) ? p.host_b : p.host_a, port: p.port },
    },
    120_000,
  );

/** Both have reached the storage and each other: otherwise nothing could be protected. */
async function linkUp(p: Pair) {
  let last: (Status | null)[] = [];
  for (let i = 0; i < 45; i++) {
    last = await Promise.all([ask(p.server_a), ask(p.server_b)]);
    if (last.every((s) => working(s) && (s!.guard!.health.promise ?? Infinity) < LEASE_OK_MS)) return;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  if (!last.every(working)) throw new HttpError(502, 'FAILOVER_GUARD_NOT_READY');
  throw new HttpError(502, 'FAILOVER_LINK_BLOCKED', { port: p.port });
}

export async function unpair(user: User, id: number) {
  const p = pairById(id);
  if (!p) throw new HttpError(404, 'FAILOVER_PAIR_NOT_FOUND');
  if (groupsOf(p).length) throw new HttpError(409, 'FAILOVER_PAIR_IN_USE', { count: groupsOf(p).length });
  // First here, or the clockwork would pair them again meanwhile. One that
  // cannot be reached now is told when it comes back (forgotten()).
  db.prepare('DELETE FROM failover_pairs WHERE id = ?').run(id);
  const have = certsOn();
  for (const s of [p.server_a, p.server_b]) delete have[String(s ?? 0)];
  kvSet('failover_certs', JSON.stringify(have));
  for (const s of [p.server_a, p.server_b]) {
    await nodes.agentOn(s, 'POST', '/failover/retire', {}, 60_000).catch(() => undefined);
    await nodes.agentOn(s, 'DELETE', '/failover', undefined, 60_000).catch((e: Error) => {
      toForget.add(s);
      log.warn('failover', `unpairing ${label(s)}: ${e.message}`);
    });
    seen.delete(String(s ?? 0));
  }
  audit(user.id, 'failover.unpair', `${label(p.server_a)} + ${label(p.server_b)}`);
}

// ---------------- telling the guards what is protected ----------------

async function push(p: Pair, s: Server) {
  const health = new Map((await templates()).map((t) => [t.id, t.web?.health ?? '/']));
  const groups = groupsOf(p).map((g) => {
    const [apps, services, projects] = [membersOf(g), servicesOf(g), projectsOf(g)];
    return {
      id: g.tag,
      home: nameOn(p, g.home),
      dbs: [
        ...projects.map((x) => `sb-${x.slug}`),
        ...services.filter((x) => partsOf(x).db).map((x) => `svc-${x.slug}`),
      ],
      apps: [
        ...panelOf(g).map(() => ({ slug: PANEL, ports: [config.listenPort], health: '/api/state' })),
        // First: the apps need them.
        ...projects.map((x) => ({ slug: `sb.${x.slug}`, ports: [x.gw_port], health: projectHealth(x) })),
        ...services
          .filter((x) => partsOf(x).web)
          .map((x) => ({ slug: `svc.${x.slug}`, ports: [x.port], health: health.get(x.template) ?? '/' })),
        ...apps.map((a) => ({ slug: a.slug, ports: [a.port_a, a.port_b], health: a.health_path || '/' })),
      ],
      domains: addressesOf(g),
    };
  });
  const body = { groups, dns: cloudflareAccess(), ips: s ? nodes.serverIps(s) : await serverIps() };
  const rev = sha(body);
  if (seenOf(s)?.status?.rev === rev) return;
  await nodes.agentOn(s, 'PUT', '/failover/groups', { ...body, rev }, 90_000);
  await ask(s);
}

// ---------------- protecting an app ----------------

/** An answer that comes from Auth itself, not only from the gateway in front of it. */
const projectHealth = (x: Project) => (componentsOf(x).auth ? '/auth/v1/.well-known/jwks.json' : '/');

type Together = { apps: App[]; services: Service[]; projects: Project[] };
/** What has to move at once: the app, the services and the project it uses, and every other app that uses those. */
function together(t: Protectable): Together {
  const at = t.x.server_id ?? null;
  if (t.kind === 'panel') return { apps: [], services: [], projects: [] };
  const apps = new Map<string, App>();
  const services = new Map<string, Service>();
  const projects = new Map<string, Project>();
  const addApps = (list: { slug: string }[]) => {
    for (const { slug } of list) {
      const x = apps.has(slug) ? undefined : getApp(slug);
      // One on a third server reaches the project by its address, wherever that points.
      if (x && same(x.server_id, at)) apps.set(slug, x);
    }
  };
  const addProject = (x: Project | undefined) => {
    if (!x || projects.has(x.slug) || !same(x.server_id, at)) return;
    projects.set(x.slug, x);
    addApps(db.prepare('SELECT slug FROM apps WHERE supabase_project = ? ORDER BY slug').all(x.slug) as App[]);
  };
  if (t.kind === 'app') apps.set(t.x.slug, t.x);
  else if (t.kind === 'project') addProject(t.x);
  else {
    services.set(t.x.slug, t.x);
    addApps(linkedApps(t.x.slug));
  }
  // (an entry that is added while this runs is visited too)
  for (const x of apps.values()) {
    if (x.supabase_project) addProject(getProject(x.supabase_project));
    for (const slug of linkedServices(x)) {
      const s = services.has(slug) ? undefined : getService(slug);
      if (!s) continue;
      services.set(slug, s);
      addApps(linkedApps(slug));
    }
  }
  return { apps: [...apps.values()], services: [...services.values()], projects: [...projects.values()] };
}
const everything = (t: Together) => [...t.projects, ...t.services, ...t.apps];

type Obstacle = { code: ErrorCode; params?: ErrorParams };
/** Why this app or project cannot be protected (yet). */
function obstacle(t: Protectable, p: Pair): Obstacle | null {
  const all = together(t);
  for (const x of all.apps) {
    const code = appObstacle(x);
    if (code)
      return t.kind === 'app' && x.slug === t.x.slug
        ? { code }
        : { code: 'FAILOVER_OTHER_APP', params: { app: x.name } };
  }
  for (const s of all.services) {
    const params = { service: s.name };
    if (!Object.hasOwn(SERVICES, s.template)) return { code: 'FAILOVER_SERVICE_KIND', params };
    if (s.status !== 'running' || serviceBusy(s.slug)) return { code: 'FAILOVER_SERVICE_NOT_RUNNING', params };
    if (s.public === 1) return { code: 'FAILOVER_SERVICE_PUBLIC', params };
  }
  for (const x of all.projects)
    if (x.status !== 'running' || x.recovery_hold === 1 || jobRunning(x.slug))
      return { code: 'FAILOVER_SERVICE_NOT_RUNNING', params: { service: x.name } };
  const [x, y] = [seenOf(p.server_a)?.status?.arch, seenOf(p.server_b)?.status?.arch];
  // The files of a database are only certain to be the same on the same kind of processor.
  const alike = all.projects.length > 0 || all.services.some((s) => partsOf(s).alike);
  return alike && x && y && x !== y ? { code: 'FAILOVER_ARCH_DIFFERS' } : null;
}

function appObstacle(a: App): ErrorCode | null {
  if (!a.live_deployment_id) return 'FAILOVER_APP_NOT_LIVE';
  if (a.status === 'building') return 'APP_DEPLOY_RUNNING';
  if (a.catch_all === 1) return 'FAILOVER_APP_CATCH_ALL';
  const routes = db.prepare('SELECT 1 FROM app_routes WHERE app_id = ?1 OR owner_app_id = ?1 LIMIT 1').get(a.id);
  return routes ? 'FAILOVER_APP_ROUTES' : null;
}

const busy = new Set<string>();
async function alone<T>(key: string, fn: () => Promise<T>): Promise<T> {
  if (busy.has(key)) throw new HttpError(409, 'FAILOVER_BUSY');
  busy.add(key);
  try {
    return await fn();
  } finally {
    busy.delete(key);
  }
}

const aloneAll = <T>(keys: string[], fn: () => Promise<T>): Promise<T> =>
  keys.length ? alone(keys[0], () => aloneAll(keys.slice(1), fn)) : fn();

const wayBackOf = (v: unknown): Group['way_back'] => (v === 'night' ? 'night' : 'button');

export async function protect(user: User, t: Protectable, input: { wayBack?: unknown }) {
  const place = t.x.server_id ?? null;
  const cur = groupFor(t);
  if (cur) {
    db.prepare('UPDATE failover_groups SET way_back = ? WHERE id = ?').run(wayBackOf(input.wayBack), cur.id);
    audit(user.id, 'failover.way_back', t.x.slug, wayBackOf(input.wayBack));
    return failoverView(again(t));
  }
  const p = pairOf(place);
  if (!p) throw new HttpError(409, 'FAILOVER_NOT_PAIRED', { server: label(place) });
  // How both servers are is asked now, not remembered.
  const [guard] = await Promise.all([ask(place), ask(other(p, place))]);
  const why = obstacle(t, p);
  if (why) throw new HttpError(409, why.code, why.params);
  if (!working(guard)) throw new HttpError(503, 'FAILOVER_GUARD_NOT_READY');
  const tag = `g${randomBytes(6).toString('hex')}`;
  const all = together(t);
  const { apps, services, projects } = all;
  // Before the guard there listens on it for visitors who come too early.
  const own = t.kind === 'panel' ? [config.listenPort] : [];
  for (const port of [...own, ...projects.map((x) => x.gw_port), ...services.map((x) => x.port)]) {
    const to = other(p, place);
    const { free } = await nodes.agentOn<{ free: boolean }>(to, 'GET', `/ports/${port}`);
    if (!free) throw new HttpError(409, 'FAILOVER_PORT_USED', { port, server: label(to) });
  }
  const at = place;
  const keys = [
    ...(t.kind === 'panel' ? ['panel'] : []),
    ...apps.map((x) => x.slug),
    ...services.map((x) => `service:${x.slug}`),
    ...projects.map((x) => `project:${x.slug}`),
  ];
  return aloneAll([...keys, tag], async () => {
    const id = Number(
      db
        .prepare('INSERT INTO failover_groups (tag, pair_id, home, way_back) VALUES (?, ?, ?, ?)')
        .run(tag, p.id, at, wayBackOf(input.wayBack)).lastInsertRowid,
    );
    const add = db.prepare('INSERT INTO failover_members (group_id, kind, slug) VALUES (?, ?, ?)');
    for (const x of apps) add.run(id, 'app', x.slug);
    for (const x of services) add.run(id, 'service', x.slug);
    for (const x of projects) add.run(id, 'project', x.slug);
    if (t.kind === 'panel') add.run(id, 'panel', t.x.slug);
    try {
      if (t.kind === 'panel')
        await nodes.agentOn(at, 'PUT', '/failover/panels/core', {
          port: config.listenPort,
          token: nodes.newMainToken(),
        });
      for (const x of projects) await nodes.agentOn(at, 'PUT', `/failover/projects/${x.slug}`, {}, 30 * 60_000);
      for (const x of services) await nodes.agentOn(at, 'PUT', `/failover/services/${x.slug}`, {}, 30 * 60_000);
      for (const x of apps) {
        const live = liveOf(x)!;
        await nodes.agentOn(at, 'PUT', `/failover/apps/${x.slug}`, {
          container: live.container,
          deploy: live.id,
          stopped: x.status === 'stopped',
        });
      }
      // First where it runs: its guard puts the ownership on record.
      await push(p, at);
    } catch (e) {
      db.prepare('DELETE FROM failover_groups WHERE id = ?').run(id);
      for (const s of [at, other(p, at)]) await push(p, s).catch(() => undefined);
      if (t.kind === 'panel') addCleanup(at, t.x.slug, 'panel', true);
      for (const x of projects) addCleanup(at, x.slug, 'project', true);
      for (const x of services) addCleanup(at, x.slug, 'service', true);
      for (const x of apps) addCleanup(at, x.slug, 'app', true);
      throw e;
    }
    audit(
      user.id,
      'failover.protect',
      (t.kind === 'panel' ? [t.x] : everything(all)).map((x) => x.slug).join(', '),
      `${label(at)} → ${label(other(p, at))}`,
    );
    void copies.runNow();
    return failoverView(again(t));
  });
}

export async function unprotect(user: User, t: Protectable) {
  const g = groupFor(t);
  if (!g) throw new HttpError(404, 'FAILOVER_NOT_PROTECTED');
  // Its home is where its container and settings are looked after (./hangar).
  if (t.kind === 'panel') nodes.notAway();
  const p = pairById(g.pair_id)!;
  await alone(g.tag, async () => {
    const own = placeOf(g);
    const [apps, services, projects] = [membersOf(g), servicesOf(g), projectsOf(g)];
    const core = panelOf(g);
    const domains = addressesOf(g);
    // On record first: from here on neither server takes it from the other.
    const released = await nodes.agentOn<boolean>(own, 'POST', '/failover/release', { group: g.tag }, 90_000);
    if (released !== true) throw new HttpError(409, 'FAILOVER_NOT_HERE');
    db.prepare('DELETE FROM failover_groups WHERE id = ?').run(g.id);
    for (const x of core) addCleanup(own, x.slug, 'panel', true);
    for (const x of core) addCleanup(other(p, own), x.slug, 'panel');
    // The databases first: they wait for a copy that is about to go.
    for (const x of projects) addCleanup(own, x.slug, 'project', true);
    for (const x of services) addCleanup(own, x.slug, 'service', true);
    for (const x of apps) addCleanup(own, x.slug, 'app', true);
    for (const x of apps) addCleanup(other(p, own), x.slug, 'app');
    for (const x of projects) addCleanup(other(p, own), x.slug, 'project');
    for (const x of services) addCleanup(other(p, own), x.slug, 'service');
    proxyDue = true;
    await push(p, own);
    await cleanUp(own);
    await push(p, other(p, own)).catch(() => undefined); // told again when it is back
    audit(user.id, 'failover.unprotect', [...core, ...projects, ...services, ...apps].map((x) => x.slug).join(', '));
    for (const d of domains) await adoptRecords(d).catch(() => undefined);
    void tick.runNow();
    await settleProxy();
  });
}

// What is left to do on a server that may be away right now: remove a copy,
// or (own) make it an ordinary app or service again where it runs.
type Cleanup = { server: number; slug: string; kind: Kind; own: boolean };
const cleanups = () => JSON.parse(kvGet('failover_cleanup') ?? '[]') as Cleanup[];
const addCleanup = (s: Server, slug: string, kind: Kind, own = false) =>
  kvSet('failover_cleanup', JSON.stringify([...cleanups(), { server: s ?? 0, slug, kind, own }]));
const cleanupPath = (c: Cleanup) =>
  ({
    app: ['apps', 'copies'],
    service: ['services', 'service-copies'],
    project: ['projects', 'project-copies'],
    panel: ['panels', 'panel-copies'],
  })[c.kind][c.own ? 0 : 1];

async function cleanUp(only?: Server) {
  for (const c of cleanups()) {
    const s = c.server || null;
    if (only !== undefined && !(c.own && same(s, only))) continue;
    const x = { app: getApp, service: getService, project: getProject, panel: thePanel }[c.kind](c.slug);
    // Protected again, or (a copy) it lives there by now.
    const keep = !!x && (!!groupOfMember(c.kind, c.slug) || (!c.own && same(x.server_id, s)));
    if (!keep) {
      if (!online(s)) continue;
      try {
        await nodes.agentOn(s, 'DELETE', `/failover/${cleanupPath(c)}/${c.slug}`, undefined, 20 * 60_000);
      } catch (e) {
        log.warn('failover', `cleaning up ${c.slug} on ${label(s)}: ${(e as Error).message}`);
        continue;
      }
    }
    const done = JSON.stringify(c);
    kvSet('failover_cleanup', JSON.stringify(cleanups().filter((y) => JSON.stringify(y) !== done)));
  }
}

// The proxies have to be told; tried again until it worked.
let proxyDue = false;
async function settleProxy() {
  if (!proxyDue) return;
  proxyDue = false;
  try {
    await syncProxy();
  } catch (e) {
    proxyDue = true;
    throw e;
  }
}

// ---------------- the ready copy ----------------

const liveOf = (a: App) =>
  a.live_deployment_id
    ? (db.prepare('SELECT * FROM deployments WHERE id = ?').get(a.live_deployment_id) as Deployment | undefined)
    : undefined;

async function copyApp(p: Pair, g: Group, a: App) {
  const from = a.server_id ?? null;
  const to = other(p, from);
  const d = liveOf(a);
  if (!d?.image || a.status === 'building') return null;
  const workers = db
    .prepare(`SELECT name, command, memory FROM app_jobs WHERE app_id = ? AND kind = 'worker' AND enabled = 1`)
    .all(a.id) as { name: string; command: string; memory: string }[];
  const stopped = a.status === 'stopped';
  const hash = sha([to ?? 0, d.id, stopped, workers, a.memory, a.cpus, secretFilesHash(a)]);
  return {
    hash,
    make: async () => {
      const { values } = await nodes.agentOn<{ values: Record<string, string> }>(from, 'GET', `/apps/${a.slug}/env`);
      // Those of the version that runs: a change of the list comes with the next deploy.
      const folders = (
        await nodes.agentOn<{ folders: { path: string; bytes: number; used: boolean }[] }>(
          from,
          'GET',
          `/apps/${a.slug}/folders`,
          undefined,
          6 * 60_000,
        )
      ).folders.filter((f) => f.used);
      const linked = await serviceEnvFor(linkedServices(a));
      const extraEnv = { ...(await supabaseEnv(a)), ...linked.env };
      const [here, there] = [seenOf(from)?.status?.arch, seenOf(to)?.status?.arch];
      let build: Record<string, unknown> | undefined;
      // Another processor type cannot run the same image: built there from the same source.
      if (d.static !== 1 && here !== there) {
        if (!a.repo_url) {
          if (d.trigger === 'rollback') throw new HttpError(409, 'FAILOVER_ROLLBACK_UPLOAD');
          await (await import('./move.ts')).copySource(a.slug, from, to);
        }
        build = {
          ...(await buildRequest(a, d.id, d.host_port ?? a.port_a, extraEnv, linked.networks)),
          ...(a.repo_url && d.commit_sha ? { commit: d.commit_sha } : {}),
        };
      }
      // No longer protected, or moved, while this was put together.
      if (groupOfApp(a.slug)?.id !== g.id || !same(getApp(a.slug)?.server_id, from)) return;
      await nodes.agentOn(
        to,
        'PUT',
        `/failover/copies/${a.slug}`,
        {
          deploy: d.id,
          image: d.image,
          static: d.static === 1,
          stopped,
          hostPort: d.host_port ?? a.port_a,
          containerPort: d.container_port ?? 0,
          memory: a.memory,
          ...(a.cpus ? { cpus: a.cpus } : {}),
          healthPath: a.health_path,
          env: values,
          extraEnv,
          networks: linked.networks,
          secretFiles: secretFiles(a),
          workers,
          folders: folders.map((f) => f.path),
          bytes: folders.reduce((n, f) => n + f.bytes, 0),
          ...(build ? { build } : {}),
        },
        60 * 60_000,
      );
    },
  };
}

/** The containers of a service: its guard there fills them. Nothing about it changes while it is protected. */
function copyService(p: Pair, g: Group, s: Service) {
  const from = s.server_id ?? null;
  const to = other(p, from);
  return {
    hash: sha([to ?? 0, s.slug]),
    make: async () => {
      const what = await nodes.agentOn<object>(from, 'GET', `/failover/services/${s.slug}`, undefined, 120_000);
      if (groupOfMember('service', s.slug)?.id !== g.id || !same(getService(s.slug)?.server_id, from)) return;
      await nodes.agentOn(to, 'PUT', `/failover/service-copies/${s.slug}`, what, 60 * 60_000);
    },
  };
}

/** The same for a project, whose settings can change while it is protected. */
async function copyProject(p: Pair, g: Group, x: Project) {
  const from = x.server_id ?? null;
  const to = other(p, from);
  const { version } = await nodes.agentOn<{ version: string }>(from, 'GET', `/failover/projects/${x.slug}/version`);
  return {
    hash: sha([to ?? 0, x.slug, version]),
    make: async () => {
      const what = await nodes.agentOn<object>(from, 'GET', `/failover/projects/${x.slug}`, undefined, 10 * 60_000);
      if (groupOfMember('project', x.slug)?.id !== g.id || !same(getProject(x.slug)?.server_id, from)) return;
      await nodes.agentOn(to, 'PUT', `/failover/project-copies/${x.slug}`, what, 60 * 60_000);
    },
  };
}

/**
 * The core on the other server: with the settings of this one, from its own
 * image. On the main server it is the one ./hangar made.
 */
async function copyPanel(p: Pair) {
  const to = other(p, here());
  if (!to) return { hash: 'home', make: async () => {} };
  const ips = await serverIps();
  const env: Record<string, string> = {
    ...Object.fromEntries(
      SERVER_VARS.filter((v) => !OF_THE_MACHINE.has(v.name) && process.env[v.name]).map((v) => [
        v.name,
        process.env[v.name]!,
      ]),
    ),
    HANGAR_CORE_ON: String(to),
    ...(ips.v4 ? { HANGAR_PUBLIC_IP: ips.v4 } : {}),
    ...(ips.v6 ? { HANGAR_PUBLIC_IPV6: ips.v6 } : {}),
  };
  return {
    hash: sha([to, env, config.listenPort, seenOf(to)?.status?.build ?? '']),
    make: async () => {
      await nodes.agentOn(to, 'PUT', '/failover/panel-copies/core', { port: config.listenPort, env }, 5 * 60_000);
    },
  };
}
/** Settings that belong to the server or the image, not to the panel. */
const OF_THE_MACHINE = new Set([
  'HANGAR_AGENT_TOKEN',
  'HANGAR_AGENT_SOCKET',
  'HANGAR_DATA',
  'HANGAR_TEMPLATES',
  'HANGAR_PANEL_DIST',
  'HANGAR_BUILD_VERSION',
  'HANGAR_BUILD_COMMIT',
  'HANGAR_CORE_ON',
]);

const copyOf = (g: Group) => JSON.parse(g.copy) as Copy;
const saveCopy = (g: Group, c: Copy) =>
  db.prepare('UPDATE failover_groups SET copy = ? WHERE id = ?').run(JSON.stringify(c), g.id);

async function keepCopies() {
  if (inRehearsal()) return;
  for (const p of pairs()) {
    if (!online(p.server_a) || !online(p.server_b)) continue;
    for (const g of groupsOf(p)) {
      const to = other(p, placeOf(g));
      const there = inGuard(seenOf(to)?.status, g);
      if (!there || there.mayRun || busy.has(g.tag)) continue;
      const before = copyOf(g);
      // The databases first: their networks are what the apps are connected to.
      const todo = [
        ...(isPanel(g) ? [await copyPanel(p)] : []),
        ...(await Promise.all(projectsOf(g).map((x) => copyProject(p, g, x)))),
        ...servicesOf(g).map((x) => copyService(p, g, x)),
        ...(await Promise.all(membersOf(g).map((a) => copyApp(p, g, a)))).filter((x) => x !== null),
      ];
      const hash = sha(todo.map((t) => t.hash));
      if (!todo.length || (before.hash === hash && !before.error && !there.missing.length)) continue;
      if (before.hash === hash && Date.now() - (before.tried ?? 0) < RETRY_MS) continue;
      try {
        for (const t of todo) await t.make();
        saveCopy(g, { hash, tried: Date.now(), at: new Date().toISOString() });
        proxyDue = true; // the version that would start there is another one now
      } catch (e) {
        const error = (e as Error).message;
        if (before.error !== error) log.error('failover', `copy on ${label(to)}: ${error}`);
        saveCopy(g, { hash, tried: Date.now(), error, at: before.at });
      }
      await ask(to);
    }
    await keepCerts(p).catch((e) => log.error('failover', `certificates: ${(e as Error).message}`));
    await settleProxy();
  }
}

const certsAt = new Map<number, { at: number; of: string }>();
async function keepCerts(p: Pair) {
  const all = groupsOf(p).flatMap((g) => [
    ...panelOf(g).map((x) => ({ server_id: x.server_id, domains: panelDomains() })),
    ...membersOf(g).map((a) => ({ server_id: a.server_id ?? null, domains: domainsOf(a) })),
    ...servicesOf(g).map((x) => ({ server_id: x.server_id ?? null, domains: serviceDomains(x) })),
    ...projectsOf(g).map((x) => ({ server_id: x.server_id ?? null, domains: projectDomains(x) })),
  ]);
  const keep = all.flatMap((a) => a.domains);
  const last = certsAt.get(p.id);
  const of = JSON.stringify(all.map((a) => [a.server_id, a.domains]));
  const have = certsOn();
  const missing = all.some((a) => {
    const to = other(p, a.server_id);
    return proxyOn(to) !== 'none' && a.domains.some((d) => !have[String(to ?? 0)]?.includes(d));
  });
  if (last?.of === of && Date.now() - last.at < (missing ? RETRY_MS : CERTS_MS)) return;
  certsAt.set(p.id, { at: Date.now(), of });
  for (const from of [p.server_a, p.server_b]) {
    const to = other(p, from);
    if (proxyOn(to) === 'none') continue;
    const domains = all.filter((a) => same(a.server_id, from)).flatMap((a) => a.domains);
    const { certs } = domains.length
      ? await nodes.agentOn<{ certs: object }>(from, 'POST', '/failover/certs/export', { domains }, 120_000)
      : { certs: {} };
    const r = await nodes.agentOn<{ changed: boolean; have: string[] }>(
      to,
      'PUT',
      '/failover/certs',
      { certs, keep },
      60_000,
    );
    const now = certsOn();
    const list = r.have.sort();
    if (r.changed || JSON.stringify(now[String(to ?? 0)] ?? []) !== JSON.stringify(list)) {
      kvSet('failover_certs', JSON.stringify({ ...now, [String(to ?? 0)]: list }));
      proxyDue = true;
    }
  }
}

// ---------------- following ----------------

/**
 * A server that was lost right after a deploy: the other one went on with the
 * version before. That is the live one now; the newer one can be deployed again.
 */
function runsVersion(a: App, id: number | null | undefined) {
  if (!id || id === a.live_deployment_id) return;
  const d = db.prepare('SELECT * FROM deployments WHERE id = ? AND app_id = ?').get(id, a.id) as Deployment | undefined;
  if (!d) return;
  db.prepare(`UPDATE deployments SET status = 'superseded' WHERE id = ? AND status = 'live'`).run(a.live_deployment_id);
  db.prepare(`UPDATE deployments SET status = 'live' WHERE id = ?`).run(id);
  db.prepare('UPDATE apps SET live_deployment_id = ?, active_port = ? WHERE id = ?').run(
    id,
    d.static === 1 ? null : d.host_port,
    a.id,
  );
  audit(null, 'failover.older_version', a.slug, `#${a.live_deployment_id} → #${id}`);
}

/** The panel was moved on purpose: known only by what was written before it stopped. */
const PLANNED = 'failover_panel_switch';
const placeOnRecord = (g: Group): Server =>
  isPanel(g) ? ((JSON.parse(g.moves) as Move[]).at(-1)?.to ?? g.home) : placeOf(g);

export function follow(p: Pair, all: (Status | null)[]): boolean {
  let moved = false;
  for (const g of groupsOf(p)) {
    const best = all
      .map((s) => inGuard(s, g))
      .filter((x) => !!x?.owner)
      .sort((x, y) => y!.epoch - x!.epoch)[0];
    if (!best || best.epoch <= g.epoch) continue;
    const at = [p.server_a, p.server_b].find((s) => nameOn(p, s) === best.owner);
    if (at === undefined) continue; // nobody's: it is being released
    const from = placeOnRecord(g);
    const runs = inGuard(all[same(at, p.server_a) ? 0 : 1], g)?.versions ?? {};
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE failover_groups SET epoch = ? WHERE id = ?').run(best.epoch, g.id);
      if (!same(at, from)) {
        const moves = JSON.parse(g.moves) as Move[];
        const planned = isPanel(g) ? kvGet(PLANNED) === String(g.epoch) : busy.has(g.tag);
        moves.push({ at: new Date().toISOString(), to: at, planned });
        db.prepare('UPDATE failover_groups SET moves = ? WHERE id = ?').run(JSON.stringify(moves.slice(-20)), g.id);
        for (const a of membersOf(g)) {
          db.prepare('UPDATE apps SET server_id = ? WHERE id = ?').run(at, a.id);
          db.prepare(
            'UPDATE route_hosts SET server_id = ? WHERE domain IN (SELECT domain FROM app_routes WHERE app_id = ?)',
          ).run(at, a.id);
          audit(null, 'failover.moved', a.slug, `${label(from)} → ${label(at)}`);
          runsVersion(a, runs[a.slug]);
        }
        for (const x of panelOf(g)) audit(null, 'failover.moved', x.slug, `${label(from)} → ${label(at)}`);
        for (const x of servicesOf(g)) {
          db.prepare('UPDATE services SET server_id = ? WHERE id = ?').run(at, x.id);
          audit(null, 'failover.moved', x.slug, `${label(from)} → ${label(at)}`);
        }
        for (const x of projectsOf(g)) {
          db.prepare('UPDATE projects SET server_id = ? WHERE id = ?').run(at, x.id);
          audit(null, 'failover.moved', x.slug, `${label(from)} → ${label(at)}`);
        }
        // It served them until now, so it has their certificates: its proxy
        // keeps the addresses and passes visitors on, without a gap.
        const have = certsOn();
        const old = String(from ?? 0);
        have[old] = [...new Set([...(have[old] ?? []), ...addressesOf(g)])];
        kvSet('failover_certs', JSON.stringify(have));
        moved = true;
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return moved;
}

const TOLD: Record<string, 'critical' | 'warn' | 'info'> = {
  'took-over': 'critical',
  unhealthy: 'critical',
  'not-taken': 'warn',
  'files-until': 'warn',
  'files-rescued': 'info',
  'folders-until': 'warn',
  'files-kept': 'warn',
  fenced: 'warn',
  'gave-back': 'warn',
  alone: 'warn',
  protected: 'info',
};

/** What happened on a server since the last time, as notifications. */
function tell(p: Pair, s: Server, status: Status | null) {
  const events = status?.guard?.events ?? [];
  if (!events.length) return;
  const key = `failover_told:${p.tag}:${s ?? 0}`;
  const last = Number(kvGet(key) ?? 0);
  const groups = groupsOf(p);
  for (const e of events.filter((x) => x.id > last)) {
    const names = groups.filter((g) => e.groups.includes(g.tag)).flatMap(namesOf);
    if (!(e.type in TOLD) || !names.length) continue;
    notify(
      'failover',
      {
        title: notifyT(`failover:events.${e.type}.title`, { apps: names.join(', '), server: label(s) }),
        text: notifyT(`failover:events.${e.type}.text`, {
          server: label(s),
          other: label(other(p, s)),
          detail: e.detail ?? '',
        }),
        severity: TOLD[e.type],
        icon: e.type === 'took-over' ? '🔁' : TOLD[e.type] === 'info' ? '🟢' : '⚠️',
        link: `${config.panelUrl}/settings/servers`,
        fields: [{ name: notifyT('failover:at'), value: e.at }],
      },
      { key: `failover:${p.tag}:${s ?? 0}:${e.id}`, everyMs: 0 },
    );
    audit(null, `failover.${e.type}`, names.join(', '), `${label(s)}${e.detail ? `: ${esc(e.detail)}` : ''}`);
  }
  if (events.at(-1)!.id > last) kvSet(key, String(events.at(-1)!.id));
}

// ---------------- switching and the way back ----------------

/** Moves a group to the other server on purpose: nothing is lost, visitors wait a few seconds. */
async function switchGroup(g: Group, by: number | null) {
  const p = pairById(g.pair_id)!;
  const from = placeOf(g);
  const to = other(p, from);
  await alone(g.tag, async () => {
    if (isPanel(g)) {
      // This process is stopped by it: on record first, and nothing after it is certain to run.
      audit(by, 'failover.switch', namesOf(g).join(', '), `${label(from)} → ${label(to)}`);
      kvSet(PLANNED, String(g.epoch));
      try {
        await nodes.agentOn(from, 'POST', '/failover/switch', { group: g.tag, wait: false }, 60_000);
      } catch (e) {
        kvDelete(PLANNED);
        throw e;
      }
      return;
    }
    await nodes.agentOn(from, 'POST', '/failover/switch', { group: g.tag }, 6 * 60_000);
    audit(by, 'failover.switch', namesOf(g).join(', '), `${label(from)} → ${label(to)}`);
    if (follow(p, await Promise.all([ask(p.server_a), ask(p.server_b)]))) proxyDue = true;
    await settleProxy();
  });
  return to;
}

export async function switchOver(user: User, t: Protectable) {
  const g = groupFor(t);
  if (!g) throw new HttpError(404, 'FAILOVER_NOT_PROTECTED');
  if (membersOf(g).some((a) => a.status === 'building')) throw new HttpError(409, 'APP_DEPLOY_RUNNING');
  return { server: label(await switchGroup(g, user.id)) };
}

/**
 * Back home by itself, at night, if the admin chose that: only to a server
 * that has been well for an hour, and not when the group was thrown back and
 * forth lately (then someone has to look at the server first).
 */
export function mayReturn(
  g: Pick<Group, 'way_back' | 'moves'>,
  now: Date,
  homeGoodSince: number | null,
  hour = localParts(now).hour,
): boolean {
  if (g.way_back !== 'night' || hour < 3 || hour >= 5) return false;
  if (homeGoodSince === null || now.getTime() - homeGoodSince < 3600_000) return false;
  const lost = (JSON.parse(g.moves) as Move[]).filter(
    (m) => !m.planned && now.getTime() - Date.parse(m.at) < 7 * 86400_000,
  );
  return lost.length < 3;
}

const triedBack = new Map<string, string>(); // group -> day
async function wayBack(p: Pair) {
  const now = new Date();
  const day = localParts(now).day;
  for (const g of groupsOf(p)) {
    if (same(placeOf(g), g.home) || triedBack.get(g.tag) === day || busy.has(g.tag)) continue;
    const home = seenOf(g.home);
    if (!mayReturn(g, now, home?.goodSince ?? null)) continue;
    const v = groupView(p, g);
    if (v.state !== 'ready' || v.problems.some((x) => x !== 'dns-by-hand')) continue;
    if (membersOf(g).some((a) => a.status === 'building')) continue;
    triedBack.set(g.tag, day);
    await switchGroup(g, null).catch((e) => log.error('failover', `way back: ${(e as Error).message}`));
  }
}

// ---------------- the clockwork ----------------

async function watch() {
  if (inRehearsal()) return;
  await cleanUp();
  for (const s of toForget)
    if (online(s)) await forgotten(s).catch((e) => log.warn('failover', `${label(s)}: ${(e as Error).message}`));
  for (const p of pairs()) {
    const servers = [p.server_a, p.server_b];
    const all = await Promise.all(servers.map(ask));
    try {
      if (follow(p, all)) proxyDue = true;
    } finally {
      servers.forEach((s, i) => tell(p, s, all[i]));
    }
    for (const [i, s] of servers.entries()) {
      try {
        // A server set up anew knows nothing of the pair.
        if (all[i] && !all[i].paired) await pairOn(p, s);
        else if (all[i]?.guard && !all[i].guard.error) await push(p, s);
      } catch (e) {
        log.warn('failover', `${label(s)}: ${(e as Error).message}`);
      }
    }
    await settleProxy().catch((e) => log.error('failover', `proxy: ${(e as Error).message}`));
    await wayBack(p);
  }
}

const toForget = new Set<Server>(); // tried again until it worked
/** A server that was away while its pair ended still believes in it. */
async function forgotten(s: Server) {
  if (inRehearsal() || busy.has('pairing')) return;
  if (!pairOf(s)) {
    const status = await ask(s);
    if (!status) return;
    if (status.paired) await nodes.agentOn(s, 'DELETE', '/failover', undefined, 60_000);
  }
  toForget.delete(s);
}

let tick = { stop: () => {}, runNow: async () => {} };
let copies = { stop: () => {}, runNow: async () => {} };

export function startFailover() {
  tick = every('failover', 10_000, watch);
  copies = every('failover copies', 15_000, keepCopies);
  const check = (s: Server) => void forgotten(s).catch((e) => log.warn('failover', `${label(s)}: ${e.message}`));
  check(null);
  nodes.onNodeHello(async (id) => check(id));
}

// ---------------- for the panel ----------------

function groupView(p: Pair, g: Group) {
  const at = placeOf(g);
  const to = other(p, at);
  const [here, there] = [inGuard(seenOf(at)?.status, g), inGuard(seenOf(to)?.status, g)];
  // An older version there would start if this server were lost, but it is not what runs now.
  // Right after a switch one of the two may still speak of the time before it.
  const agree = !!there && (!here || here.epoch === there.epoch);
  const ready = agree && !there.missing.length && sha(there.versions) === sha(here?.versions ?? there.versions);
  const [services, projects] = [servicesOf(g), projectsOf(g)];
  // In the order of what an admin has to know: being filled, then not (or no longer) complete.
  const data = !(services.some((x) => partsOf(x).db) || projects.length)
    ? null
    : !here?.databases?.length || !there?.databases?.length
      ? 'unknown'
      : here.databases.every((d) => d.complete)
        ? 'complete'
        : there.databases.some((d) => d.mode !== 'standby')
          ? 'copying'
          : 'behind';
  const dataError = [...(there?.databases ?? []), ...(here?.databases ?? [])].find((d) => d.error)?.error ?? null;
  const c = copyOf(g);
  const missingCerts = proxyOn(to) === 'none' ? [] : addressesOf(g);
  const have = certsOn()[String(to ?? 0)] ?? [];
  const problems = [
    ...(!working(seenOf(at)?.status ?? null) ? ['owner-unreachable'] : []),
    ...(!working(seenOf(to)?.status ?? null) ? ['standby-unreachable'] : []),
    ...(c.error ? ['copy-failed'] : []),
    ...(data === 'behind' ? ['data-behind'] : []),
    ...(there?.files?.error ? ['files-behind'] : []),
    ...(missingCerts.some((d) => !have.includes(d)) ? ['certificates-missing'] : []),
    ...((!cloudflareAccess() && addressesOf(g).length) || (isPanel(g) && !panelDomains().length)
      ? ['dns-by-hand']
      : []),
  ];
  return {
    panel: isPanel(g),
    apps: membersOf(g).map((a) => ({ slug: a.slug, name: a.name })),
    services: services.map((x) => ({ slug: x.slug, name: x.name })),
    projects: projects.map((x) => ({ slug: x.slug, name: x.name })),
    data,
    dataError: data === 'complete' ? null : dataError,
    // Confirms a write before its copy has it.
    behind: services.filter((x) => x.template === 'redis').map((x) => x.name),
    files: !here?.files ? null : there?.files?.complete ? ('complete' as const) : ('copying' as const),
    server: label(at),
    standby: label(to),
    home: label(g.home),
    atHome: same(at, g.home),
    wayBack: g.way_back,
    state:
      here?.switching || busy.has(g.tag)
        ? 'switching'
        : ready && (!data || data === 'complete')
          ? 'ready'
          : 'preparing',
    problems,
    copyError: c.error ?? null,
    moves: (JSON.parse(g.moves) as Move[]).reverse().map((m) => ({ at: m.at, to: label(m.to), planned: m.planned })),
  };
}

export function overview() {
  return {
    defaultPort: DEFAULT_PORT,
    pairs: pairs().map((p) => ({
      id: p.id,
      port: p.port,
      servers: [p.server_a, p.server_b].map((s) => {
        const x = seenOf(s);
        return {
          name: label(s),
          host: same(s, p.server_a) ? p.host_a : p.host_b,
          arch: x?.status?.arch ?? null,
          online: online(s),
          working: working(x?.status ?? null),
          linked: (x?.status?.guard?.health?.promise ?? Infinity) < LEASE_OK_MS * 2,
          bucketChanged: x?.status?.bucketChanged === true,
          problems: x?.error ? { panel: x.error } : (x?.status?.guard?.problems ?? {}),
        };
      }),
      groups: groupsOf(p).map((g) => groupView(p, g)),
    })),
  };
}

/**
 * With what an admin has to know before turning it on: whose Storage files are
 * on the server's disk, and what else keeps files there.
 */
export async function failoverCard(t: Protectable) {
  const view = failoverView(t);
  if (view.group || !view.paired || view.obstacle) return { ...view, filesOnDisk: [], folders: [] };
  const { apps, services, projects } = together(t);
  const all = await Promise.all(
    projects.map(async (x) => {
      const url = `/projects/${x.slug}/storage`;
      const s = await nodes.agentOn<{ backend: string }>(x.server_id ?? null, 'GET', url).catch(() => null);
      return s?.backend === 'disk' ? [x.name] : [];
    }),
  );
  const folders = [...services.filter((s) => partsOf(s).folders), ...apps.filter((a) => a.folders !== '[]')];
  return { ...view, filesOnDisk: all.flat(), folders: folders.map((x) => x.name) };
}

export function failoverView(t: Protectable) {
  const g = groupFor(t);
  const at = t.x.server_id ?? null;
  const p = g ? pairById(g.pair_id)! : pairOf(at);
  return {
    paired: !!p,
    standby: p ? label(other(p, at)) : null,
    obstacle: g || !p ? null : obstacle(t, p),
    // What would move along.
    together:
      g || !p
        ? []
        : everything(together(t))
            .filter((x) => x !== t.x)
            .map((x) => x.name),
    group: g ? groupView(p!, g) : null,
  };
}
