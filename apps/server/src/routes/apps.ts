// Apps: create, change, deploy, logs, variables.

import { Hono } from 'hono';
import { db } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import * as svc from '../services/services.ts';
import * as secretFiles from '../apps/secret-files.ts';
import * as appFolders from '../apps/folders.ts';
import { runningMove } from '../servers/move-journal.ts';
import { effectiveWatchPaths, watchPathsOf } from '../apps/watch-paths.ts';
import { checksOf, requiredChecksOf } from '../apps/checks.ts';
import * as groups from '../groups/groups.ts';
import { getProject, liveStatus, proxyStatus } from '../supabase/projects.ts';
import { agent } from '../lib/agent.ts';
import * as nodes from '../servers/nodes.ts';
import {
  supabaseEnvNames,
  appAction,
  appForUser,
  appUrl,
  appLocalAddresses,
  createApp,
  deleteApp,
  deployments,
  enqueueDeploy,
  listApps,
  linkedServices,
  liveContainer,
  liveFramework,
  liveSite,
  queueState,
  readEnv,
  redirectDomains,
  updateApp,
  writeEnv,
  type App,
} from '../apps/apps.ts';
import { body, fresh, type Env } from './shared.ts';

export const appsRoutes = new Hono<Env>();

// ---- apps ----

function appView(a: App & { owner_email?: string | null }, live?: { memBytes: number }) {
  const q = queueState();
  const site = liveSite(a);
  const local = appLocalAddresses(a);
  const move = runningMove(db, 'app', a.slug);
  return {
    server: a.server_id ?? null,
    serverName: nodes.serverName(a.server_id),
    group: groups.groupRef(a),
    slug: a.slug,
    name: a.name,
    repoUrl: a.repo_url,
    branch: a.branch,
    rootDir: a.root_dir,
    outputDir: a.output_dir,
    buildType: a.build_type,
    containerPort: a.container_port,
    memory: a.memory,
    healthPath: a.health_path,
    domain: a.domain,
    url: appUrl(a),
    // Where it listens on its server (proxy mode none: your proxy forwards here). Deploys
    // alternate between the two localAddresses; localAddress is the live one.
    localAddress: local.live,
    localAddresses: local.both,
    status: a.status,
    liveDeploymentId: a.live_deployment_id,
    supabaseProject: a.supabase_project,
    supabaseSecret: a.supabase_secret === 1,
    autoDeploy: a.auto_deploy === 1,
    githubRepo: a.github_repo,
    services: linkedServices(a),
    framework: liveFramework(a),
    ownerEmail: a.owner_email ?? null,
    createdAt: a.created_at,
    // A static site served by the proxy: nothing runs, no memory.
    memBytes: site.static ? 0 : (live?.memBytes ?? null),
    building: q.current?.appId === a.id,
    static: site.static,
    site: site.site,
    cleanUrls: a.clean_urls === 1,
    spa: a.spa,
    redirectDomains: redirectDomains(a),
    watchPaths: watchPathsOf(a),
    effectiveWatchPaths: effectiveWatchPaths(a),
    proxyTimeout: a.proxy_timeout_s ?? null,
    deployStrategy: a.deploy_strategy,
    releaseCommand: a.release_command,
    folders: appFolders.foldersOf(a),
    // A move to another server under way (`stopped`: down meanwhile, for its persistent folders).
    moving: move ? { to: move.toName, stopped: move.sourceStopped } : null,
    deployAfterChecks: a.deploy_after_checks === 1,
    requiredChecks: requiredChecksOf(a),
    secretFilesPending: secretFiles.secretFilesPending(a),
    catchAll: a.catch_all === 1,
    cpus: a.cpus ?? null,
  };
}

appsRoutes.get('/apps', async (c) => {
  const live = await liveStatus();
  return c.json({ apps: listApps(c.get('user')).map((a) => appView(a, live[`app:${a.slug}`])) });
});

appsRoutes.post('/apps', async (c) => {
  const a = await createApp(c.get('user'), await body(c));
  return c.json({ app: appView(a) }, 201);
});

appsRoutes.get('/apps/:slug', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const [live, proxy] = await Promise.all([
    liveStatus(),
    proxyStatus().catch(() => ({}) as Record<string, { state: string; message: string; at: string }>),
  ]);
  const redirectStatus = Object.fromEntries(redirectDomains(a).map((d) => [d, proxy[d] ?? null]));
  // A push waiting for (or skipped by) its GitHub checks carries their state.
  const list = deployments(a).map((d) => ({ ...d, checks: checksOf(d) }));
  // The catch-all as the proxy applied it (e.g. refused: the host nginx has its own default_server).
  const catchAllStatus = a.catch_all === 1 ? (proxy[`@catch-all:${a.slug}`] ?? null) : null;
  return c.json({
    app: appView(a, live[`app:${a.slug}`]),
    deployments: list,
    domainStatus: a.domain ? (proxy[a.domain] ?? null) : null,
    redirectStatus,
    catchAllStatus,
    queue: queueState(),
  });
});

appsRoutes.patch('/apps/:slug', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  return c.json({ app: appView(await updateApp(c.get('user'), a, await body(c))) });
});

appsRoutes.delete('/apps/:slug', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  const b = await body(c);
  await deleteApp(c.get('user'), a, b.confirm, { skipBackup: b.skipBackup === true });
  return c.json({ ok: true });
});

appsRoutes.post('/apps/:slug/deploy', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  return c.json({ deployment: enqueueDeploy(a, 'manual', c.get('user').id) }, 202);
});

appsRoutes.post('/apps/:slug/rollback/:id', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const id = Number(c.req.param('id'));
  const d = deployments(a, 200).find((x) => x.id === id);
  if (!d?.image || !['live', 'superseded'].includes(d.status)) throw new HttpError(400, 'DEPLOYMENT_NOT_ROLLBACKABLE');
  return c.json({ deployment: enqueueDeploy(a, 'rollback', c.get('user').id, id) }, 202);
});

appsRoutes.get('/apps/:slug/deployments/:id/log', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const id = Number(c.req.param('id'));
  if (!deployments(a, 500).some((d) => d.id === id)) throw new HttpError(404, 'DEPLOYMENT_NOT_FOUND');
  return c.json(await agent('GET', `/apps/${a.slug}/builds/${id}/log?offset=${Number(c.req.query('offset') ?? 0)}`));
});

appsRoutes.get('/apps/:slug/logs', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const container = await liveContainer(a);
  if (!container) return c.json({ text: '' });
  return c.json(
    await agent('GET', `/apps/${a.slug}/containers/${container}/logs?lines=${Number(c.req.query('lines') ?? 300)}`),
  );
});

appsRoutes.get('/apps/:slug/env', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  // Names only (never values) of what the links add, per link.
  const p = a.supabase_project ? getProject(a.supabase_project) : undefined;
  const sources = [
    ...(a.supabase_project
      ? [
          {
            kind: 'supabase' as const,
            slug: a.supabase_project,
            name: p?.name ?? a.supabase_project,
            names: supabaseEnvNames(a.supabase_secret === 1),
          },
        ]
      : []),
    ...(await svc.serviceEnvSources(linkedServices(a))).map((x) => ({ kind: 'service' as const, ...x })),
  ];
  return c.json({ values: await readEnv(a), generated: [...new Set(sources.flatMap((x) => x.names))], sources });
});

appsRoutes.put('/apps/:slug/env', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const b = await body(c);
  await writeEnv(c.get('user'), a, b.values);
  if (b.redeploy === true) enqueueDeploy(a, 'env', c.get('user').id);
  return c.json({ ok: true });
});

appsRoutes.post('/apps/:slug/actions/:act', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const act = c.req.param('act');
  if (act !== 'stop' && act !== 'start' && act !== 'restart') throw new HttpError(400, 'UNKNOWN_ACTION');
  await appAction(c.get('user'), a, act);
  return c.json({ ok: true });
});
