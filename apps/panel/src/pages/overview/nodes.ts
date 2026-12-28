// What the map shows: one node per project, app, service, group and other
// system, with its links.

import type { TFunction } from 'i18next';
import type { Project } from '../../lib/api.ts';
import { isReadyApp, servicePath } from '../../components/ui/index.ts';
import { hasBrand } from '../../components/brands.tsx';
import { vpnPath, type VpnItem } from '../vpn/shared.ts';
import type { GroupRef } from '../../components/groups/index.ts';
import type { Group, GroupType, Kind, Node, Overview, ServiceRow } from './model.ts';

export type AppRow = {
  server?: number | null;
  slug: string;
  name: string;
  status: string;
  domain: string | null;
  supabaseProject: string | null;
  services?: string[];
  building: boolean;
  framework?: string | null;
  group?: GroupRef | null;
};

export type Lists = [{ projects: Project[] }, { apps: AppRow[] }, { services: ServiceRow[] }, { vpns: VpnItem[] }];

const appStatus = (s: string, building: boolean) =>
  building || s === 'building'
    ? 'starting'
    : s === 'live'
      ? 'running'
      : s === 'failed'
        ? 'error'
        : s === 'new'
          ? 'creating'
          : s;

// A resource that is in a group is shown as its group's node.
export const resolveNode = (nodes: Node[], id: string) =>
  nodes.some((n) => n.id === id) ? id : (nodes.find((n) => n.members?.some((m) => m.id === id))?.id ?? id);

// The worst state among a group's members (its status dot).
const RANK: Record<string, number> = {
  error: 5,
  deleting: 4,
  stopped: 3,
  starting: 2,
  creating: 2,
  restoring: 2,
  upgrading: 2,
  stopping: 2,
  running: 0,
};

const worst = (list: string[]) =>
  list.reduce((w, x) => ((RANK[x] ?? 1) > (RANK[w] ?? 1) ? x : w), list[0] ?? 'running');

export function buildNodes(ov: Overview, lists: Lists, t: TFunction<['overview', 'common']>): Node[] {
  const [{ projects }, { apps }, { services }, { vpns }] = lists;
  const groupsOf = (hub: number) => (hub === 0 ? ov.groups : (ov.servers?.find((x) => x.id === hub)?.groups ?? []));
  let hubNow = 0;
  const g = (type: GroupType, name: string) => groupsOf(hubNow).find((x) => x.type === type && x.name === name);
  const problem = (key: string) => ov.problems.find((p) => p.key === key)?.reason ?? null;
  const r = (mem: number) => 15 + Math.min(17, Math.sqrt(mem / 1024 ** 2) / 2.4);
  const make = (
    kind: Kind,
    slug: string,
    name: string,
    sub: string,
    status: string,
    gr: Group | undefined,
    prob: string | null,
    to: string | null,
    links: string[] = [],
  ): Node => ({
    id: `${kind}:${slug}`,
    kind,
    slug,
    name,
    sub,
    status,
    mem: gr?.memBytes ?? 0,
    cpu: gr?.cpu ?? 0,
    containers: gr?.containers ?? 0,
    problem: prob,
    to,
    links,
    brand: kind === 'supabase' ? 'supabase' : null,
    hub: hubNow,
    x: 0,
    y: 0,
    r: r(gr?.memBytes ?? 0),
  });
  const out: Node[] = [];
  for (const p of projects) {
    hubNow = p.server ?? 0;
    out.push(
      make(
        'supabase',
        p.slug,
        p.name,
        p.domain ?? p.slug,
        p.status,
        g('supabase', p.slug),
        problem(`project:${p.slug}`),
        `/projects/${p.slug}`,
      ),
    );
  }
  for (const s of services) {
    hubNow = s.server ?? 0;
    const ready = isReadyApp(s);
    const n = make(
      ready ? 'app' : 'service',
      s.slug,
      s.name,
      ready ? (s.domain ?? s.templateName) : s.templateName,
      s.status,
      g('service', s.slug),
      problem(`service:${s.slug}`),
      servicePath(s),
    );
    // The id stays service:<slug>: problems and links name services that way.
    n.id = `service:${s.slug}`;
    n.ready = ready;
    n.brand = hasBrand(s.template) ? s.template : null;
    out.push(n);
  }
  for (const a of apps) {
    hubNow = a.server ?? 0;
    const n = make(
      'app',
      a.slug,
      a.name,
      a.domain ?? a.slug,
      appStatus(a.status, a.building),
      g('app', a.slug),
      problem(`app:${a.slug}`),
      `/apps/${a.slug}`,
      [
        ...(a.supabaseProject ? [`supabase:${a.supabaseProject}`] : []),
        ...(a.services ?? []).map((s) => `service:${s}`),
      ],
    );
    n.brand = hasBrand(a.framework) ? a.framework : null;
    out.push(n);
  }
  for (const v of vpns) {
    hubNow = v.server ?? 0;
    const n = make(
      'app',
      String(v.id),
      'WireGuard',
      t('node.devices', { count: v.devices, online: v.online }),
      v.state === 'running' ? 'running' : v.state === 'ready' ? 'stopped' : 'error',
      groupsOf(hubNow).find((x) => x.type === 'vpn'),
      problem(`vpn:${v.id}`),
      vpnPath(v.id),
    );
    n.id = `vpn:${v.id}`;
    n.ready = true;
    n.vpn = true;
    n.brand = 'wireguard';
    out.push(n);
  }
  // Grouped resources become one node per group per server (the hub is part
  // of the id: a group with members on two servers has a node on each).
  const groupOf = new Map<string, GroupRef>();
  for (const p of projects as (Project & { group?: GroupRef | null })[])
    if (p.group) groupOf.set(`supabase:${p.slug}`, p.group);
  for (const s of services) if (s.group) groupOf.set(`service:${s.slug}`, s.group);
  for (const a of apps) if (a.group) groupOf.set(`app:${a.slug}`, a.group);
  const totals = new Map<string, number>();
  for (const g of groupOf.values()) totals.set(g.slug, (totals.get(g.slug) ?? 0) + 1);
  const alias = new Map<string, string>();
  const groupNodes = new Map<string, Node>();
  const kept: Node[] = [];
  for (const n of out) {
    const gr = groupOf.get(n.id);
    if (!gr) {
      kept.push(n);
      continue;
    }
    const id = `group:${n.hub}:${gr.slug}`;
    alias.set(n.id, id);
    let gn = groupNodes.get(id);
    if (!gn) {
      hubNow = n.hub;
      gn = {
        ...make('group', gr.slug, gr.name, '', 'running', undefined, null, null),
        id,
        members: [],
        total: totals.get(gr.slug) ?? 0,
      };
      groupNodes.set(id, gn);
      kept.push(gn);
    }
    gn.members!.push(n);
    gn.mem += n.mem;
    gn.cpu += n.cpu;
    gn.containers += n.containers;
    if (!gn.problem && n.problem) gn.problem = n.problem;
  }
  for (const gn of groupNodes.values()) {
    gn.status = worst(gn.members!.map((m) => m.status));
    gn.sub = t('node.resources', { count: gn.members!.length });
    gn.r = r(gn.mem) + 3;
  }
  // Links between members are inside the group; links to and from members go to the group's node.
  // (A group with members on two servers is not linked to itself across them.)
  const sameGroup = (n: Node, l: string) =>
    n.kind === 'group' && l.startsWith('group:') && l.slice(l.indexOf(':', 6) + 1) === n.slug;
  for (const n of kept)
    n.links = [
      ...new Set((n.members ? n.members.flatMap((m) => m.links) : n.links).map((l) => alias.get(l) ?? l)),
    ].filter((l) => l !== n.id && !sameGroup(n, l));
  out.length = 0;
  out.push(...kept);
  for (const hub of [0, ...(ov.servers ?? []).map((x) => x.id)]) {
    hubNow = hub;
    const others = groupsOf(hub)
      .filter((x) => x.type === 'other' || x.type === 'hangar')
      .sort((a, b) => b.memBytes - a.memBytes)
      .slice(0, 7);
    for (const o of others) {
      // The server is part of the id: every server has its own "Hangar" (and maybe same-named stacks).
      const n = make(
        'other',
        `${hub}-${o.type}-${o.name}`,
        o.label,
        o.type === 'hangar' ? 'Hangar' : t('node.containers', { count: o.containers }),
        'running',
        o,
        null,
        null,
      );
      n.r = 11 + Math.min(10, Math.sqrt(o.memBytes / 1024 ** 2) / 4);
      n.brand = o.type === 'hangar' ? 'hangar' : 'docker';
      out.push(n);
    }
  }
  return out;
}
