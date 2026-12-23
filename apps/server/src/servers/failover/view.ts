// Failover as the panel and AI clients see it.

import * as nodes from '../nodes.ts';
import { getApp } from '../../apps/apps.ts';
import { cloudflareAccess } from '../../domains/dns.ts';
import { getService } from '../../services/services.ts';
import { getProject } from '../../supabase/projects.ts';
import type { User } from '../../lib/db.ts';
import { mayAccess } from '../../users/scope.ts';
import {
  type Pair,
  type Group,
  placeOf,
  other,
  inGuard,
  seenOf,
  sha,
  servicesOf,
  projectsOf,
  partsOf,
  working,
  isPanel,
  panelDomains,
  membersOf,
  label,
  same,
  type Move,
  DEFAULT_PORT,
  pairs,
  bucketName,
  online,
  LEASE_OK_MS,
  groupsOf,
  type Protectable,
  groupFor,
  pairById,
  pairOf,
} from './model.ts';
import { copyOf } from './copies.ts';
import { proxyOn, addressesOf, certsOn } from './addresses.ts';
import { busy, together, obstacle, everything } from './protect.ts';

// ---------------- for the panel ----------------

export function groupView(p: Pair, g: Group) {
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
  const guards = [seenOf(at)?.status?.guard, seenOf(to)?.status?.guard];
  // It answers, but could not renew its permission: the storage, not the server.
  const noStorage = guards.map((x) => !!x?.health && (x.health.lease === null || x.health.lease >= LEASE_OK_MS));
  // The guard names those of all its groups; this may be shown to the owner of one.
  const dns = guards
    .flatMap((x) => x?.problems?.addresses?.split('; ') ?? [])
    .filter((text) => addressesOf(g).some((d) => text.startsWith(`${d}: `)));
  const broken = c.rehearsed?.of === c.hash ? (c.rehearsed?.error ?? null) : null;
  const problems = [
    ...(!noStorage[0] && !working(seenOf(at)?.status ?? null) ? ['owner-unreachable'] : []),
    ...(!noStorage[1] && !working(seenOf(to)?.status ?? null) ? ['standby-unreachable'] : []),
    ...(noStorage.includes(true) ? ['storage-unreachable'] : []),
    ...(guards.every((x) => x?.health) && guards.some((x) => (x!.health.promise ?? Infinity) > LEASE_OK_MS * 2)
      ? ['link-down']
      : []),
    ...(c.error ? ['copy-failed'] : []),
    ...(broken ? ['rehearsal-failed'] : []),
    ...(cloudflareAccess() && dns.length ? ['dns-failed'] : []),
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
    /** What the machine said about a problem, as it said it. */
    details: {
      ...(c.error ? { 'copy-failed': c.error } : {}),
      ...(broken ? { 'rehearsal-failed': broken } : {}),
      ...(noStorage.includes(true) ? { 'storage-unreachable': guards[noStorage.indexOf(true)]?.problems?.bucket } : {}),
      ...(there?.files?.error ? { 'files-behind': there.files.error } : {}),
      ...(dns.length ? { 'dns-failed': [...new Set(dns)].join('; ') } : {}),
    } as Record<string, string | undefined>,
    rehearsedAt: c.rehearsed?.of === c.hash && !broken ? (c.rehearsed?.at ?? null) : null,
    moves: (JSON.parse(g.moves) as Move[]).reverse().map((m) => ({ at: m.at, to: label(m.to), planned: m.planned })),
  };
}

export function overview() {
  return {
    defaultPort: DEFAULT_PORT,
    pairs: pairs().map((p) => ({
      id: p.id,
      port: p.port,
      bucket: bucketName(p),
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
export async function failoverCard(user: User, t: Protectable) {
  const view = failoverView(t);
  if (user.role !== 'admin') return { ...forMember(user, view), filesOnDisk: [], folders: [] };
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

/** What goes with their app may be somebody else's, and what a machine said is for an admin. */
function forMember(user: User, view: ReturnType<typeof failoverView>): ReturnType<typeof failoverView> {
  const g = view.group;
  if (!g) return { ...view, obstacle: null, together: [] };
  const services = g.services.filter((x) => mayAccess(user, 'service', getService(x.slug)!));
  return {
    ...view,
    group: {
      ...g,
      apps: g.apps.filter((x) => mayAccess(user, 'app', getApp(x.slug)!)),
      services,
      projects: g.projects.filter((x) => mayAccess(user, 'project', getProject(x.slug)!)),
      behind: g.behind.filter((name) => services.some((x) => x.name === name)),
      dataError: null,
      details: {},
    },
  };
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
