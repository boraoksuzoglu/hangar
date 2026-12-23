// Keeps the copies on the other server like the originals.

import { audit, db, kvSet, type Project } from '../../lib/db.ts';
import { config } from '../../lib/config.ts';
import { SERVER_VARS } from '../../lib/config-vars.ts';
import { HttpError } from '../../lib/errors.ts';
import * as nodes from '../nodes.ts';
import { getApp, linkedServices, buildRequest, supabaseEnv, type App, type Deployment } from '../../apps/apps.ts';
import { getService, serviceEnvFor, type Service } from '../../services/services.ts';
import { secretFiles, secretFilesHash } from '../../apps/secret-files.ts';
import { getProject } from '../../supabase/projects.ts';
import { serverIps } from '../../domains/dns.ts';
import { inRehearsal } from '../../backups/rehearsal.ts';
import { log } from '../../../../agent/src/lib/log.ts';
import {
  type Pair,
  type Group,
  type Server,
  other,
  partsOf,
  sha,
  here,
  seenOf,
  groupOfApp,
  same,
  groupOfMember,
  pairs,
  online,
  groupsOf,
  placeOf,
  inGuard,
  isPanel,
  projectsOf,
  servicesOf,
  membersOf,
  label,
  ask,
  panelOf,
  panelDomains,
} from './model.ts';
import { busy } from './protect.ts';
import { proxyChanged, settleProxy, domainsOf, serviceDomains, projectDomains, certsOn, proxyOn } from './addresses.ts';

/** `rehearsed`: whether the copy with this hash could really be started (the agent's failover/rehearse.ts). */
type Copy = {
  hash?: string;
  error?: string;
  tried?: number;
  at?: string;
  rehearsed?: { of: string; at: string; error: string | null };
};

const CERTS_MS = 3600_000;

const RETRY_MS = 2 * 60_000;

const REHEARSE_MS = 7 * 86400_000;
const REHEARSE_AGAIN_MS = 3600_000; // after a failure

// ---------------- the ready copy ----------------

export const liveOf = (a: App) =>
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
          await (await import('../move.ts')).copySource(a.slug, from, to);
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

export const copyOf = (g: Group) => JSON.parse(g.copy) as Copy;

const saveCopy = (g: Group, c: Copy) =>
  db.prepare('UPDATE failover_groups SET copy = ? WHERE id = ?').run(JSON.stringify(c), g.id);

export async function keepCopies() {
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
      if (!todo.length) continue;
      if (before.hash === hash && !before.error && !there.missing.length) {
        await rehearse(g, before, hash, to);
        continue;
      }
      if (before.hash === hash && Date.now() - (before.tried ?? 0) < RETRY_MS) continue;
      try {
        for (const t of todo) await t.make();
        saveCopy(g, { hash, tried: Date.now(), at: new Date().toISOString(), rehearsed: before.rehearsed });
        proxyChanged(); // the version that would start there is another one now
      } catch (e) {
        const error = (e as Error).message;
        if (before.error !== error) log.error('failover', `copy on ${label(to)}: ${error}`);
        saveCopy(g, { hash, tried: Date.now(), error, at: before.at, rehearsed: before.rehearsed });
      }
      await ask(to);
    }
    await keepCerts(p).catch((e) => log.error('failover', `certificates: ${(e as Error).message}`));
    await settleProxy();
  }
}

/** Is the copy good for anything? Tried after every change of it, and once a week. */
async function rehearse(g: Group, copy: Copy, hash: string, to: Server) {
  const last = copy.rehearsed;
  const wait = last?.error ? REHEARSE_AGAIN_MS : REHEARSE_MS;
  if (last?.of === hash && Date.now() - Date.parse(last.at) < wait) return;
  const apps = [
    ...projectsOf(g).map((x) => `sb.${x.slug}`),
    ...servicesOf(g)
      .filter((x) => partsOf(x).web)
      .map((x) => `svc.${x.slug}`),
    ...membersOf(g).map((a) => a.slug),
  ];
  try {
    const { error } = apps.length
      ? await nodes.agentOn<{ error: string | null }>(to, 'POST', '/failover/rehearse', { apps }, 10 * 60_000)
      : { error: null };
    if (error) log.error('failover', `the copy on ${label(to)} cannot be started: ${error}`);
    saveCopy(g, { ...copy, rehearsed: { of: hash, at: new Date().toISOString(), error } });
  } catch (e) {
    // Unclear (its agent is older, or was restarted): says nothing about the copy.
    log.debug('failover', `rehearsal on ${label(to)}: ${(e as Error).message}`);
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
      proxyChanged();
    }
  }
}

// ---------------- following ----------------

/**
 * A server that was lost right after a deploy: the other one went on with the
 * version before. That is the live one now; the newer one can be deployed again.
 */
export function runsVersion(a: App, id: number | null | undefined) {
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
