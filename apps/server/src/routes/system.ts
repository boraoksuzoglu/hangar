// Hangar itself: version, updates, clean-up, the overview.

import { Hono } from 'hono';
import { db } from '../lib/db.ts';
import * as maint from '../system/maintenance.ts';
import { runningChangelog, runningVersion } from '../system/releases.ts';
import * as appUpd from '../apps/base-images.ts';
import { agent } from '../lib/agent.ts';
import * as nodes from '../servers/nodes.ts';
import { currentProblems, history, type Host } from '../monitoring/monitor.ts';
import { listApps, queueState } from '../apps/apps.ts';
import { adminOnly, sameCommit, body, fresh, serviceKinds, type Env } from './shared.ts';

export const systemRoutes = new Hono<Env>();

// ---- base images of apps: weekly check ----
systemRoutes.get('/app-updates', (c) => {
  const st = appUpd.appUpdates();
  const mine = new Set(listApps(c.get('user')).map((a) => a.slug));
  return c.json({
    checkedAt: st.checkedAt,
    apps: Object.fromEntries(Object.entries(st.apps).filter(([slug]) => mine.has(slug))),
  });
});

systemRoutes.post('/app-updates/check', adminOnly, async (c) => c.json(await appUpd.checkAppUpdates()));

systemRoutes.get('/system', adminOnly, async (c) => {
  const [version, disk] = await Promise.all([maint.version().catch(() => null), maint.diskUsage().catch(() => null)]);
  // Every joined server: its version (it follows the main one), disk and last clean-up.
  const servers = await Promise.all(
    nodes.listServers().map(async (s) => ({
      id: s.id,
      name: s.name,
      online: s.online,
      commit: s.info.commit ?? null,
      version: s.info.version ?? null,
      upToDate: sameCommit(s.info.commit, version),
      disk: s.online ? await maint.diskUsage(s.id).catch(() => null) : null,
      cleanup: maint.lastCleanup(s.id),
      logs: maint.lastLogCleanup(s.id),
    })),
  );
  return c.json({
    version,
    hangar: maint.hangarInfo(),
    update: maint.lastCheck(),
    disk,
    cleanup: maint.lastCleanup(),
    logDays: maint.logDays(),
    logs: maint.lastLogCleanup(),
    mainName: nodes.mainName() || null, // null: not named (the panel says "Main server")
    servers,
  });
});

systemRoutes.post('/system/update-check', adminOnly, async (c) => c.json(await maint.checkForUpdates()));

systemRoutes.put('/system/update-channel', adminOnly, async (c) =>
  c.json(maint.setUpdateChannel(c.get('user'), (await body(c)).channel)),
);

systemRoutes.put('/system/log-retention', adminOnly, async (c) =>
  c.json(await maint.setLogDays(c.get('user'), (await body(c)).days)),
);

// CHANGELOG.md of the running version (the panel renders it).
systemRoutes.get('/system/changelog', adminOnly, (c) =>
  c.json({ version: runningVersion(), text: runningChangelog() }),
);

systemRoutes.post('/system/update', adminOnly, async (c) => {
  fresh(c);
  return c.json(await maint.startUpdate(c.get('user')), 202);
});

systemRoutes.get('/system/update-log', adminOnly, async (c) =>
  c.json(await maint.updateLog(Number(c.req.query('server') ?? 0) || null)),
);

// One server (?server=<id>, 0 = main) or all of them.
systemRoutes.post('/system/cleanup', adminOnly, async (c) => {
  const q = c.req.query('server');
  return c.json(await maint.runCleanup(c.get('user').id, q === undefined ? undefined : Number(q) || null));
});

// ---- overview + notifications (admin) ----

systemRoutes.get('/overview', adminOnly, async (c) => {
  const hours = Math.min(Math.max(Number(c.req.query('hours') ?? 24), 1), 168);
  const sys = await agent<{
    host: Host;
    groups: { type: string; name: string; memBytes: number; cpu: number; containers: number }[];
  }>('GET', '/system', undefined, 60_000);
  const projectNames = Object.fromEntries(
    (db.prepare('SELECT slug, name FROM projects').all() as { slug: string; name: string }[]).map((p) => [
      p.slug,
      p.name,
    ]),
  );
  const appNames = Object.fromEntries(
    (db.prepare('SELECT slug, name FROM apps').all() as { slug: string; name: string }[]).map((a) => [a.slug, a.name]),
  );
  const serviceNames = Object.fromEntries(
    (db.prepare('SELECT slug, name FROM services').all() as { slug: string; name: string }[]).map((a) => [
      a.slug,
      a.name,
    ]),
  );
  const kinds = await serviceKinds();
  const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  const lastNightly = db
    .prepare(`SELECT status, finished_at, message FROM backups WHERE trigger = 'nightly' ORDER BY id DESC LIMIT 1`)
    .get() as { status: string; finished_at: string; message: string } | undefined;
  // Joined servers (optional): the same picture per server.
  const label = (g: { type: string; name: string }) =>
    g.type === 'supabase'
      ? (projectNames[g.name] ?? g.name)
      : g.type === 'app'
        ? (appNames[g.name] ?? g.name)
        : g.type === 'service'
          ? (serviceNames[g.name] ?? g.name)
          : g.name;
  // A service's group also carries its template category ("app": a ready-made web app).
  const extra = (g: { type: string; name: string }) =>
    g.type === 'service' && kinds.has(g.name) ? { category: kinds.get(g.name)!.category } : {};
  const servers = await Promise.all(
    nodes.listServers().map(async (s) => {
      const r = s.online
        ? await nodes.agentOn<typeof sys>(s.id, 'GET', '/system', undefined, 30_000).catch(() => null)
        : null;
      return {
        id: s.id,
        name: s.name,
        online: s.online,
        arch: s.info.arch ?? null,
        lastSeen: s.lastSeen,
        host: r?.host ?? null,
        groups: (r?.groups ?? []).map((g) => ({ ...g, label: label(g), ...extra(g) })),
        history: history(hours, 144, s.id),
      };
    }),
  );
  return c.json({
    mainName: nodes.mainName() || null, // null: not named (the panel says "Main server")
    servers,
    host: sys.host,
    groups: sys.groups.map((g) => ({ ...g, label: label(g), ...extra(g) })),
    history: history(hours, 144),
    counts: {
      projects: count('SELECT count(*) AS n FROM projects'),
      projectsRunning: count(`SELECT count(*) AS n FROM projects WHERE status = 'running'`),
      apps: count('SELECT count(*) AS n FROM apps'),
      appsLive: count(`SELECT count(*) AS n FROM apps WHERE status = 'live'`),
      services: count('SELECT count(*) AS n FROM services'),
      servicesRunning: count(`SELECT count(*) AS n FROM services WHERE status = 'running'`),
      users: count('SELECT count(*) AS n FROM users'),
    },
    lastNightlyBackup: lastNightly ?? null,
    deploys: queueState(),
    problems: currentProblems(),
  });
});
