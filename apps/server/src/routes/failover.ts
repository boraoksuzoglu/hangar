// Failover: pairs of servers and what they protect.

import { Hono } from 'hono';
import { type Context } from 'hono';
import * as svc from '../services/services.ts';
import * as failover from '../servers/failover.ts';
import { projectForUser } from '../supabase/projects.ts';
import { adminOnly, fresh, body, type Env, appOf } from './shared.ts';

export const failoverRoutes = new Hono<Env>();

// ---- failover (optional): two servers that stand in for each other (failover.ts) ----
failoverRoutes.get('/failover', adminOnly, (c) => c.json(failover.overview()));

failoverRoutes.get('/failover/servers', adminOnly, async (c) => c.json(await failover.candidates()));

failoverRoutes.post('/failover/pairs', adminOnly, async (c) => {
  fresh(c);
  return c.json(await failover.pair(c.get('user'), await body(c)));
});

failoverRoutes.put('/failover/pairs/:id/keys', adminOnly, async (c) => {
  fresh(c);
  return c.json(await failover.renewKeys(c.get('user'), Number(c.req.param('id')), await body(c)));
});

failoverRoutes.delete('/failover/pairs/:id', adminOnly, async (c) => {
  fresh(c);
  await failover.unpair(c.get('user'), Number(c.req.param('id')));
  return c.json({ ok: true });
});

failoverRoutes.get('/failover/panel', adminOnly, async (c) =>
  c.json(await failover.failoverCard(c.get('user'), failover.panel())),
);

failoverRoutes.put('/failover/panel', adminOnly, async (c) =>
  c.json(await failover.protect(c.get('user'), failover.panel(), await body(c))),
);

failoverRoutes.delete('/failover/panel', adminOnly, async (c) => {
  await failover.unprotect(c.get('user'), failover.panel());
  return c.json({ ok: true });
});

failoverRoutes.post('/failover/panel/switch', adminOnly, async (c) =>
  c.json(await failover.switchOver(c.get('user'), failover.panel())),
);

const protectedApp = (c: Context<Env>): failover.Protectable => ({ kind: 'app', x: appOf(c) });

const protectedService = (c: Context<Env>): failover.Protectable => ({
  kind: 'service',
  x: svc.serviceForUser(c.get('user'), c.req.param('slug') ?? ''),
});

const protectedProject = (c: Context<Env>): failover.Protectable => ({
  kind: 'project',
  x: projectForUser(c.get('user'), c.req.param('slug') ?? ''),
});

failoverRoutes.get('/apps/:slug/failover', async (c) =>
  c.json(await failover.failoverCard(c.get('user'), protectedApp(c))),
);

failoverRoutes.put('/apps/:slug/failover', adminOnly, async (c) =>
  c.json(await failover.protect(c.get('user'), protectedApp(c), await body(c))),
);

failoverRoutes.delete('/apps/:slug/failover', adminOnly, async (c) => {
  await failover.unprotect(c.get('user'), protectedApp(c));
  return c.json({ ok: true });
});

failoverRoutes.post('/apps/:slug/failover/switch', adminOnly, async (c) =>
  c.json(await failover.switchOver(c.get('user'), protectedApp(c))),
);

failoverRoutes.get('/services/:slug/failover', async (c) =>
  c.json(await failover.failoverCard(c.get('user'), protectedService(c))),
);

failoverRoutes.put('/services/:slug/failover', adminOnly, async (c) =>
  c.json(await failover.protect(c.get('user'), protectedService(c), await body(c))),
);

failoverRoutes.delete('/services/:slug/failover', adminOnly, async (c) => {
  await failover.unprotect(c.get('user'), protectedService(c));
  return c.json({ ok: true });
});

failoverRoutes.post('/services/:slug/failover/switch', adminOnly, async (c) =>
  c.json(await failover.switchOver(c.get('user'), protectedService(c))),
);

failoverRoutes.get('/projects/:slug/failover', async (c) =>
  c.json(await failover.failoverCard(c.get('user'), protectedProject(c))),
);

failoverRoutes.put('/projects/:slug/failover', adminOnly, async (c) =>
  c.json(await failover.protect(c.get('user'), protectedProject(c), await body(c))),
);

failoverRoutes.delete('/projects/:slug/failover', adminOnly, async (c) => {
  await failover.unprotect(c.get('user'), protectedProject(c));
  return c.json({ ok: true });
});

failoverRoutes.post('/projects/:slug/failover/switch', adminOnly, async (c) =>
  c.json(await failover.switchOver(c.get('user'), protectedProject(c))),
);
