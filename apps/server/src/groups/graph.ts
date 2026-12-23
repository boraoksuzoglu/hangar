// A group as an architecture graph (the panel's group canvas, MCP
// hangar_groups "get"): one node per member a user can access, plus one per
// worker / cron job of a member app, and edges for how they depend on each
// other, always from the consumer to what it uses:
//
//   app -> service           the app is linked to the service ("uses")
//   app -> Supabase project  the app's Supabase project
//   app -> app               path route: the domain's owner sends a prefix
//                            (e.g. /api/) to the route app
//   worker / cron -> app     a job runs from its app's image
//
// Only links between members are drawn. Card positions the users arranged
// are kept on the group (groups.layout), shared by everyone; a user only
// changes positions of the nodes they can see.

import { agent } from '../lib/agent.ts';
import { db, type User } from '../lib/db.ts';
import { linkedServices, liveFramework, liveSite, queueState, type App } from '../apps/apps.ts';
import { type Job } from '../apps/jobs.ts';
import * as G from './groups.ts';
import * as nodes from '../servers/nodes.ts';
import { componentsOf, liveStatus } from '../supabase/projects.ts';
import { HttpError } from '../lib/errors.ts';
import { templates, type Service } from '../services/services.ts';
import type { Project } from '../lib/db.ts';

export type NodeType = 'app' | 'service' | 'project' | 'worker' | 'cron';
export type GraphNode = {
  id: string; // app:<slug>, service:<slug>, project:<slug>, job:<app>:<name>
  type: NodeType;
  slug: string;
  name: string;
  status: string;
  server: number | null;
  serverName: string | null;
  memBytes: number | null;
  cpu: number | null;
  containers: { name: string; memBytes: number | null; cpu: number | null }[];
  domain?: string | null;
  // Apps
  framework?: string | null;
  buildType?: string;
  static?: boolean;
  memoryLimit?: string;
  lastDeploy?: {
    id: number;
    status: string;
    trigger: string;
    createdAt: string;
    finishedAt: string | null;
    commit: string;
    message: string;
  } | null;
  // Services
  template?: string;
  templateName?: string;
  category?: string;
  // Services and Supabase projects: where their data lives.
  volumes?: { name: string; path: string; container?: string }[];
  // Supabase projects
  components?: string[];
  // Workers and cron jobs
  app?: string;
  jobId?: number;
  command?: string;
  schedule?: string;
  tz?: string;
  enabled?: boolean;
  lastRun?: string | null;
  lastStatus?: string;
};
export type EdgeKind = 'service' | 'supabase' | 'route' | 'job';
export type GraphEdge = { id: string; from: string; to: string; kind: EdgeKind; label: string };
export type Positions = Record<string, [number, number]>;
export type Graph = { group: G.GroupView; nodes: GraphNode[]; edges: GraphEdge[]; layout: Positions };

const parseLayout = (raw: string | null | undefined): Positions => {
  try {
    const v = JSON.parse(raw || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Positions) : {};
  } catch {
    return {};
  }
};

type Live = Awaited<ReturnType<typeof liveStatus>>[string] | undefined;
const liveOf = (l: Live) => ({
  memBytes: l?.memBytes ?? null,
  cpu: l?.cpu ?? null,
  containers: Object.entries(l?.services ?? {})
    .map(([name, x]) => ({ name, memBytes: x.memBytes ?? null, cpu: (x as { cpu?: number }).cpu ?? null }))
    .sort((a, b) => (b.memBytes ?? 0) - (a.memBytes ?? 0)),
});

/** The group's graph for this user (only members they can access). `live: false` skips the agents (MCP: structure only). */
export async function groupGraph(user: User, ref: unknown, opts: { live?: boolean } = {}): Promise<Graph> {
  const row = G.groupForUser(user, ref);
  const group = G.getGroupView(user, row.slug);
  const live =
    opts.live === false ? {} : await liveStatus().catch(() => ({}) as Awaited<ReturnType<typeof liveStatus>>);
  const tpls = await templates().catch(() => []);
  const slugs = (t: G.MemberType) => group.members.filter((m) => m.type === t).map((m) => m.slug);
  const pick = <T>(table: string, list: string[]) =>
    list.length
      ? (db
          .prepare(`SELECT * FROM ${table} WHERE slug IN (${list.map(() => '?').join(',')}) ORDER BY slug`)
          .all(...list) as T[])
      : [];
  const apps = pick<App>('apps', slugs('app'));
  const services = pick<Service>('services', slugs('service'));
  const projects = pick<Project>('projects', slugs('project'));

  const out: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const has = new Set<string>();
  const edge = (from: string, to: string, kind: EdgeKind, label: string) => {
    if (!has.has(from) || !has.has(to) || from === to) return;
    const same = edges.find((e) => e.from === from && e.to === to && e.kind === kind);
    if (same) {
      if (label && !same.label.split(', ').includes(label)) same.label = [same.label, label].filter(Boolean).join(', ');
      return;
    }
    edges.push({ id: `${kind}:${from}>${to}`, from, to, kind, label });
  };
  const base = (
    id: string,
    type: NodeType,
    r: { slug: string; name: string; status: string; server_id: number | null },
    l: Live,
  ) => {
    has.add(id);
    return {
      id,
      type,
      slug: r.slug,
      name: r.name,
      status: r.status,
      server: r.server_id ?? null,
      serverName: nodes.serverName(r.server_id),
      ...liveOf(l),
    };
  };

  const building = queueState().current?.appId;
  for (const a of apps) {
    const site = liveSite(a);
    const d = db
      .prepare(
        'SELECT id, status, trigger, created_at, finished_at, commit_sha, commit_message FROM deployments WHERE app_id = ? ORDER BY id DESC LIMIT 1',
      )
      .get(a.id) as
      | {
          id: number;
          status: string;
          trigger: string;
          created_at: string;
          finished_at: string | null;
          commit_sha: string;
          commit_message: string;
        }
      | undefined;
    const n = base(
      `app:${a.slug}`,
      'app',
      { ...a, status: building === a.id ? 'building' : a.status },
      live[`app:${a.slug}`],
    );
    out.push({
      ...n,
      // A static site is served by the proxy: nothing runs, no memory.
      memBytes: site.static ? 0 : n.memBytes,
      domain: a.domain,
      framework: liveFramework(a),
      buildType: a.build_type,
      static: site.static,
      memoryLimit: a.memory,
      lastDeploy: d
        ? {
            id: d.id,
            status: d.status,
            trigger: d.trigger,
            createdAt: d.created_at,
            finishedAt: d.finished_at,
            commit: d.commit_sha.slice(0, 7),
            message: d.commit_message.split('\n')[0].slice(0, 120),
          }
        : null,
    });
  }
  for (const s of services) {
    const t = tpls.find((x) => x.id === s.template);
    out.push({
      ...base(`service:${s.slug}`, 'service', s, live[`svc:${s.slug}`]),
      domain: s.domain,
      template: s.template,
      templateName: t?.name ?? s.template,
      category: t?.category ?? 'app',
      volumes: (t?.volumes ?? []).map((v) => ({ name: `${s.slug}-${v.name}`, path: v.path, container: v.service })),
    });
  }
  for (const p of projects) {
    const c = componentsOf(p);
    out.push({
      ...base(`project:${p.slug}`, 'project', p, live[p.slug]),
      domain: p.domain,
      components: Object.entries(c)
        .filter(([, on]) => on)
        .map(([k]) => k),
      // The project's own folders (see the agent): the database, and Storage files.
      volumes: [
        { name: `${p.slug}-db`, path: 'volumes/db/data' },
        ...(c.storage ? [{ name: `${p.slug}-storage`, path: 'volumes/storage' }] : []),
      ],
    });
  }

  // Workers and cron jobs of the member apps; workers' live state from their server.
  const jobs = apps.length
    ? (db
        .prepare(`SELECT * FROM app_jobs WHERE app_id IN (${apps.map(() => '?').join(',')}) ORDER BY name`)
        .all(...apps.map((a) => a.id)) as Job[])
    : [];
  const workerState = new Map<string, string>();
  if (opts.live !== false)
    await Promise.all(
      apps
        .filter((a) => jobs.some((j) => j.app_id === a.id && j.kind === 'worker'))
        .map(async (a) => {
          const r = await agent<{ workers: { name: string; state: string }[] }>(
            'GET',
            `/apps/${a.slug}/workers`,
            undefined,
            8000,
          ).catch(() => null);
          for (const w of r?.workers ?? []) workerState.set(`${a.slug}:${w.name}`, w.state);
        }),
    );
  for (const j of jobs) {
    const a = apps.find((x) => x.id === j.app_id)!;
    const st = workerState.get(`${a.slug}:${j.name}`);
    const status = !j.enabled
      ? 'disabled'
      : j.kind === 'worker'
        ? st === 'running'
          ? 'running'
          : st === 'restarting' || st === 'exited' || st === 'dead'
            ? 'error'
            : a.status === 'stopped'
              ? 'stopped'
              : (st ?? 'unknown')
        : j.last_status === 'running'
          ? 'running'
          : j.last_status && j.last_status !== 'ok' // error, timeout, exit <code>
            ? 'error'
            : 'scheduled';
    out.push({
      // Workers' memory is not in the agents' stats (only the app's containers are).
      ...base(
        `job:${a.slug}:${j.name}`,
        j.kind,
        { slug: j.name, name: j.name, status, server_id: a.server_id },
        undefined,
      ),
      app: a.slug,
      jobId: j.id,
      command: j.command,
      schedule: j.schedule,
      tz: j.tz,
      enabled: j.enabled === 1,
      memoryLimit: j.memory,
      lastRun: j.last_run,
      lastStatus: j.last_status,
    });
  }

  // Edges.
  for (const a of apps) {
    for (const s of linkedServices(a)) edge(`app:${a.slug}`, `service:${s}`, 'service', 'uses');
    if (a.supabase_project) edge(`app:${a.slug}`, `project:${a.supabase_project}`, 'supabase', 'Supabase');
  }
  if (apps.length) {
    const routes = db
      .prepare(
        `SELECT app_id, owner_app_id, domain, path_prefix FROM app_routes WHERE app_id IN (${apps.map(() => '?').join(',')}) ORDER BY path_prefix`,
      )
      .all(...apps.map((a) => a.id)) as {
      app_id: number;
      owner_app_id: number | null;
      domain: string;
      path_prefix: string;
    }[];
    for (const r of routes) {
      const app = apps.find((a) => a.id === r.app_id)!;
      const owner = apps.find((a) => a.domain === r.domain) ?? apps.find((a) => a.id === r.owner_app_id);
      if (owner) edge(`app:${owner.slug}`, `app:${app.slug}`, 'route', r.path_prefix);
    }
  }
  for (const j of jobs) {
    const a = apps.find((x) => x.id === j.app_id)!;
    edge(`job:${a.slug}:${j.name}`, `app:${a.slug}`, 'job', '');
  }

  const all = parseLayout(row.layout);
  const layout = Object.fromEntries(Object.entries(all).filter(([id]) => has.has(id)));
  return { group, nodes: out, edges, layout };
}

const LIMIT = 100_000;

/**
 * Saves card positions ({id: [x, y]}), merged into the stored ones; null
 * clears them. Either way only the nodes this user can see are touched.
 */
export async function saveLayout(user: User, ref: unknown, input: { positions?: unknown }): Promise<Positions> {
  const row = G.groupForUser(user, ref);
  const { nodes: list } = await groupGraph(user, row.slug, { live: false });
  const visible = new Set(list.map((n) => n.id));
  const stored = parseLayout(row.layout);
  if (input.positions === null) {
    for (const id of visible) delete stored[id];
  } else {
    const p = input.positions;
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new HttpError(400, 'GROUP_POSITIONS_INVALID');
    const entries = Object.entries(p as Record<string, unknown>);
    if (entries.length > 500) throw new HttpError(400, 'GROUP_POSITIONS_TOO_MANY', { max: 500 });
    for (const [id, v] of entries) {
      if (!visible.has(id)) continue;
      if (
        !Array.isArray(v) ||
        v.length !== 2 ||
        !v.every((x) => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= LIMIT)
      )
        throw new HttpError(400, 'GROUP_POSITION_INVALID', { id: id.slice(0, 80) });
      stored[id] = [Math.round(v[0]), Math.round(v[1])];
    }
  }
  // Drop positions of nodes that are gone (deleted resources, jobs).
  const known = new Set(Object.keys(stored).filter((id) => visible.has(id) || stillExists(id)));
  const kept = Object.fromEntries(Object.entries(stored).filter(([id]) => known.has(id)));
  db.prepare('UPDATE groups SET layout = ? WHERE id = ?').run(JSON.stringify(kept), row.id);
  return Object.fromEntries(Object.entries(kept).filter(([id]) => visible.has(id)));
}

function stillExists(id: string) {
  const [type, a, b] = id.split(':');
  if (type === 'app') return !!db.prepare('SELECT 1 FROM apps WHERE slug = ?').get(a);
  if (type === 'service') return !!db.prepare('SELECT 1 FROM services WHERE slug = ?').get(a);
  if (type === 'project') return !!db.prepare('SELECT 1 FROM projects WHERE slug = ?').get(a);
  if (type === 'job')
    return !!db
      .prepare('SELECT 1 FROM app_jobs j JOIN apps x ON x.id = j.app_id WHERE x.slug = ? AND j.name = ?')
      .get(a, b);
  return false;
}

/** The graph for an AI: what each resource is and how they depend on each other. */
export function describeGraph(g: Graph) {
  return {
    slug: g.group.slug,
    name: g.group.name,
    nodes: g.nodes.map((n) => ({
      id: n.id,
      type: n.type,
      name: n.name,
      status: n.status,
      memoryMB: n.memBytes != null ? Math.round(n.memBytes / 1024 ** 2) : undefined,
      server: n.serverName ?? undefined,
      domain: n.domain ?? undefined,
      framework: n.framework ?? undefined,
      template: n.template,
      components: n.components,
      volumes: n.volumes?.map((v) => v.name),
      app: n.app,
      command: n.command,
      schedule: n.type === 'cron' ? n.schedule : undefined,
    })),
    edges: g.edges.map((e) => ({ from: e.from, to: e.to, kind: e.kind, label: e.label })),
    note: "Edges go from the consumer to what it uses: app -> service (linked), app -> project (Supabase), app -> app (path route on the first app's domain, label = path prefix), worker/cron -> app (runs from its image).",
  };
}
