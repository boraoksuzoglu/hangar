// Joined servers.

import { Hono } from 'hono';
import { config } from '../lib/config.ts';
import { audit } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import * as maint from '../system/maintenance.ts';
import { runningVersion } from '../system/releases.ts';
import * as quota from '../users/quotas.ts';
import * as nodes from '../servers/nodes.ts';
import { adminOnly, body, sameCommit, fresh, type Env } from './shared.ts';

export const serversRoutes = new Hono<Env>();

// ---- Hangar itself: version, updates, disk clean-up (admin) ----

// ---- servers (optional: more servers joined to this panel) ----
// Where a new app or service can go (any signed-in user): names only.
// A member with a quota sees only the servers it allows.
serversRoutes.get('/servers/choices', (c) => {
  const allowed = quota.allowedServers(c.get('user').id);
  return c.json({
    main: nodes.mainLabel(),
    mainNamed: !!nodes.mainName(),
    mainAllowed: !allowed || allowed.includes(0),
    servers: nodes
      .listServers()
      .filter((s) => !allowed || allowed.includes(s.id))
      .map((s) => ({ name: s.name, online: s.online, arch: s.info.arch ?? null })),
  });
});

serversRoutes.patch('/servers/:id', adminOnly, async (c) => {
  const r = nodes.renameServer(c.get('user'), Number(c.req.param('id')), await body(c));
  // Joined servers sign their alerts with their name and name the main one.
  (await import('../servers/watch.ts')).pushAlertSettings().catch(() => {});
  return c.json(r);
});

serversRoutes.get('/servers', adminOnly, async (c) => {
  const host = (id: number | null) => nodes.agentOn(id, 'GET', '/system/host', undefined, 8_000).catch(() => null);
  const [mainHost, mainVersion] = await Promise.all([host(null), maint.version().catch(() => null)]);
  const list = nodes.listServers();
  const hosts = await Promise.all(list.map((s) => (s.online ? host(s.id) : Promise.resolve(null))));
  return c.json({
    main: {
      name: nodes.mainLabel(),
      named: !!nodes.mainName(),
      host: mainHost,
      commit: mainVersion?.commit ?? null,
      version: runningVersion(),
      proxyMode: config.proxyMode,
    },
    servers: list.map((s, i) => ({
      ...s,
      host: hosts[i],
      upToDate: sameCommit(s.info.commit, mainVersion),
    })),
  });
});

serversRoutes.post('/servers', adminOnly, async (c) => {
  nodes.notAway(); // it gets its code from the main server
  fresh(c);
  return c.json(nodes.addServer(c.get('user'), await body(c)));
});

serversRoutes.delete('/servers/:id', adminOnly, async (c) => {
  fresh(c);
  nodes.removeServer(c.get('user'), Number(c.req.param('id')));
  return c.json({ ok: true });
});

// A lost joined server: a new join command for the same server, then
// everything that lived there back from the backups (key pasted, not kept).
serversRoutes.post('/servers/:id/rejoin', adminOnly, async (c) => {
  fresh(c);
  return c.json(nodes.rejoinServer(c.get('user'), Number(c.req.param('id'))));
});

serversRoutes.post('/servers/:id/rebuild', adminOnly, async (c) => {
  fresh(c);
  const { startRebuild } = await import('../backups/dr.ts');
  return c.json(await startRebuild(c.get('user'), Number(c.req.param('id')), (await body(c)).identity), 202);
});

serversRoutes.get('/servers/:id/rebuild', adminOnly, async (c) => {
  const { rebuildView } = await import('../backups/dr.ts');
  return c.json({ rebuild: rebuildView(Number(c.req.param('id'))) });
});

serversRoutes.post('/servers/:id/update', adminOnly, async (c) => {
  const id = Number(c.req.param('id'));
  if (!nodes.serverExists(id)) throw new HttpError(404, 'SERVER_NOT_FOUND');
  const r = await nodes.agentOn(id, 'POST', '/hangar/node-update', {}, 120_000);
  audit(c.get('user').id, 'server.update', String(id));
  return c.json(r);
});
