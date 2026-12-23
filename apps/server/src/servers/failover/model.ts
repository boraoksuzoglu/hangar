// Failover in the registry: pairs, groups and what belongs to them.

import { createHash } from 'node:crypto';
import { db, type Project } from '../../lib/db.ts';
import { config } from '../../lib/config.ts';
import { notifyT } from '../../lib/locale.ts';
import { decrypt } from '../../users/security.ts';
import * as nodes from '../nodes.ts';
import { getApp, type App } from '../../apps/apps.ts';
import { getService, templates, type Service } from '../../services/services.ts';
import { getProject } from '../../supabase/projects.ts';
import { cloudflareAccess, serverIps } from '../../domains/dns.ts';
import { PANEL } from '../../../../agent/src/failover/docker.ts';
import { projectHealth } from './protect.ts';
import { addressesOf } from './addresses.ts';

export type Server = number | null;
// null: the main one
export type Pair = {
  id: number;
  tag: string;
  server_a: Server;
  server_b: Server;
  host_a: string;
  host_b: string;
  port: number;
  key_enc: string;
  bucket_enc: string | null; // a bucket of its own for the records (JSON); null: the backup storage
};

export type Move = { at: string; to: Server; planned: boolean };

export type Group = {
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

export type Status = {
  paired: boolean;
  me?: string;
  rev?: string;
  arch?: string;
  build?: string | null;
  bucketChanged?: boolean;
  guard?: GuardStatus;
};

export const DEFAULT_PORT = 7443;

export const LEASE_OK_MS = 40_000;

export const same = (a: Server | undefined, b: Server | undefined) => (a ?? null) === (b ?? null);

export const label = (s: Server) => nodes.serverName(s) ?? nodes.mainLabel();

export const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 24);

export const online = (s: Server) => nodes.isOnline(s);

// ---------------- the registry ----------------

export const pairs = () => db.prepare('SELECT * FROM failover_pairs ORDER BY id').all() as Pair[];

export const pairById = (id: number) =>
  db.prepare('SELECT * FROM failover_pairs WHERE id = ?').get(id) as Pair | undefined;

export const pairOf = (server: Server) => pairs().find((p) => same(p.server_a, server) || same(p.server_b, server));

/** The name of its own bucket, for the panel; the keys never leave the core but to the agents. */
export const bucketName = (p: Pair) =>
  p.bucket_enc ? (JSON.parse(decrypt(p.bucket_enc)) as { bucket: string }).bucket : null;

export const groupsOf = (p: Pair) =>
  db.prepare('SELECT * FROM failover_groups WHERE pair_id = ? ORDER BY id').all(p.id) as Group[];

export const membersOf = (g: Group) =>
  (
    db.prepare(`SELECT slug FROM failover_members WHERE group_id = ? AND kind = 'app' ORDER BY slug`).all(g.id) as {
      slug: string;
    }[]
  )
    .map((m) => getApp(m.slug))
    .filter((a): a is App => !!a);

export const servicesOf = (g: Group) =>
  (
    db.prepare(`SELECT slug FROM failover_members WHERE group_id = ? AND kind = 'service' ORDER BY slug`).all(g.id) as {
      slug: string;
    }[]
  )
    .map((m) => getService(m.slug))
    .filter((s): s is Service => !!s);

export const projectsOf = (g: Group) =>
  (
    db.prepare(`SELECT slug FROM failover_members WHERE group_id = ? AND kind = 'project' ORDER BY slug`).all(g.id) as {
      slug: string;
    }[]
  )
    .map((m) => getProject(m.slug))
    .filter((x): x is Project => !!x);

export type Kind = 'app' | 'service' | 'project' | 'panel';

/** Hangar itself: the core with its registry. */
type Panel = { slug: 'core'; name: string; server_id: Server };

/** What failover is turned on for: an app, a service, a Supabase project, or the panel. */
export type Protectable =
  | { kind: 'app'; x: App }
  | { kind: 'service'; x: Service }
  | { kind: 'project'; x: Project }
  | { kind: 'panel'; x: Panel };

/** Where the core runs is not in the registry: this process knows. */
export const here = (): Server => config.coreOn || null;

export const thePanel = (): Panel => ({ slug: 'core', name: notifyT('failover:panel'), server_id: here() });

export const panel = (): Protectable => ({ kind: 'panel', x: thePanel() });

export const isPanel = (g: Group) =>
  !!db.prepare(`SELECT 1 FROM failover_members WHERE group_id = ? AND kind = 'panel'`).get(g.id);

export const panelOf = (g: Group) => (isPanel(g) ? [thePanel()] : []);

/** Its address moves along, if Hangar serves it. */
export const panelDomains = () =>
  config.managePanelSite && config.proxyMode !== 'none' && config.panelUrl.startsWith('https://')
    ? [config.panelHost]
    : [];

/**
 * The services that can be copied live (the agent's failover/services.ts).
 * db: it has a database. alike: whose files only suit the same kind of
 * processor. web: visitors come to it. folders: it keeps files.
 */
export const SERVICES: Record<string, { db?: true; alike?: true; web?: true; folders?: true }> = {
  postgres: { db: true, alike: true },
  redis: { db: true },
  mariadb: { db: true, alike: true },
  wordpress: { db: true, alike: true, web: true, folders: true },
  umami: { db: true, alike: true, web: true },
  'uptime-kuma': { web: true, folders: true },
};

export const partsOf = (s: Service) => (Object.hasOwn(SERVICES, s.template) ? SERVICES[s.template] : {});

export const groupOfMember = (kind: Kind, slug: string) =>
  db
    .prepare(
      `SELECT g.* FROM failover_groups g JOIN failover_members m ON m.group_id = g.id WHERE m.kind = ? AND m.slug = ?`,
    )
    .get(kind, slug) as Group | undefined;

export const groupOfApp = (slug: string) => groupOfMember('app', slug);

export const groupFor = (t: Protectable) => groupOfMember(t.kind, t.x.slug);

export const other = (p: Pair, s: Server): Server => (same(s, p.server_a) ? p.server_b : p.server_a);

export const nameOn = (p: Pair, s: Server) => `${p.tag}-${same(s, p.server_a) ? 'a' : 'b'}`;

export const placeOf = (g: Group): Server =>
  isPanel(g) ? here() : ((membersOf(g)[0] ?? projectsOf(g)[0] ?? servicesOf(g)[0])?.server_id ?? null);

// ---------------- what the guards say ----------------

export const seen = new Map<string, { at: number; status: Status | null; error: string; goodSince: number | null }>();

export const seenOf = (s: Server) => seen.get(String(s ?? 0));

export async function ask(s: Server): Promise<Status | null> {
  const before = seenOf(s);
  const r = await nodes.agentOn<Status>(s, 'GET', '/failover', undefined, 10_000).then(
    (status) => ({ status, error: status.guard?.error ?? '' }),
    (e: Error) => ({ status: null, error: e.message }),
  );
  const good = working(r.status);
  seen.set(String(s ?? 0), { at: Date.now(), ...r, goodSince: good ? (before?.goodSince ?? Date.now()) : null });
  return r.status;
}

export const working = (s: Status | null) => {
  const lease = s?.guard?.health?.lease ?? null;
  return lease !== null && lease < LEASE_OK_MS;
};

export const inGuard = (s: Status | null | undefined, g: Group) => s?.guard?.groups?.find((x) => x.id === g.tag);

// ---------------- telling the guards what is protected ----------------

export async function push(p: Pair, s: Server) {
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
