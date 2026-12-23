// Turning failover on and off for something.

import { randomBytes } from 'node:crypto';
import { audit, db, type Project, type User } from '../../lib/db.ts';
import { config } from '../../lib/config.ts';
import { HttpError, type ErrorCode, type ErrorParams } from '../../lib/errors.ts';
import * as nodes from '../nodes.ts';
import { getApp, linkedServices, type App } from '../../apps/apps.ts';
import { getService, linkedApps, serviceBusy, type Service } from '../../services/services.ts';
import { componentsOf, getProject, jobRunning } from '../../supabase/projects.ts';
import { adoptRecords } from '../../domains/dns.ts';
import {
  type Protectable,
  panel,
  same,
  type Pair,
  SERVICES,
  seenOf,
  partsOf,
  type Group,
  groupFor,
  pairOf,
  label,
  ask,
  other,
  working,
  push,
  pairById,
  placeOf,
  membersOf,
  servicesOf,
  projectsOf,
  panelOf,
} from './model.ts';
import { failoverView } from './view.ts';
import { liveOf } from './copies.ts';
import { addCleanup, cleanUp } from './cleanup.ts';
import { copies, tick } from './follow.ts';
import { addressesOf, proxyChanged, settleProxy } from './addresses.ts';

/** As it is now: a switch may have moved it since it was read. */
const again = (t: Protectable): Protectable =>
  t.kind === 'app'
    ? { kind: 'app', x: getApp(t.x.slug)! }
    : t.kind === 'service'
      ? { kind: 'service', x: getService(t.x.slug)! }
      : t.kind === 'project'
        ? { kind: 'project', x: getProject(t.x.slug)! }
        : panel();

// ---------------- protecting an app ----------------

/** An answer that comes from Auth itself, not only from the gateway in front of it. */
export const projectHealth = (x: Project) => (componentsOf(x).auth ? '/auth/v1/.well-known/jwks.json' : '/');

type Together = { apps: App[]; services: Service[]; projects: Project[] };

/** What has to move at once: the app, the services and the project it uses, and every other app that uses those. */
export function together(t: Protectable): Together {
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

export const everything = (t: Together) => [...t.projects, ...t.services, ...t.apps];

type Obstacle = { code: ErrorCode; params?: ErrorParams };

/** Why this app or project cannot be protected (yet). */
export function obstacle(t: Protectable, p: Pair): Obstacle | null {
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

export const busy = new Set<string>();

export async function alone<T>(key: string, fn: () => Promise<T>): Promise<T> {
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
    proxyChanged();
    await push(p, own);
    await cleanUp(own);
    await push(p, other(p, own)).catch(() => undefined); // told again when it is back
    audit(user.id, 'failover.unprotect', [...core, ...projects, ...services, ...apps].map((x) => x.slug).join(', '));
    for (const d of domains) await adoptRecords(d).catch(() => undefined);
    void tick.runNow();
    await settleProxy();
  });
}
