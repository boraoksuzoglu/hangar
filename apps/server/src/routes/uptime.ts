// Uptime monitors.

import { Hono } from 'hono';
import * as uptime from '../monitoring/uptime.ts';
import { adminOnly, body, type Env } from './shared.ts';

export const uptimeRoutes = new Hono<Env>();

// ---- uptime monitors (admin) ----
uptimeRoutes.get('/uptime', adminOnly, (c) =>
  c.json({ monitors: uptime.monitorsView(), suggestions: uptime.suggestions(), auto: uptime.autoWatchOn() }),
);

uptimeRoutes.put('/uptime/auto', adminOnly, async (c) => {
  uptime.setAutoWatch(c.get('user'), (await body(c)).enabled === true);
  return c.json({ auto: uptime.autoWatchOn() });
});

uptimeRoutes.post('/uptime', adminOnly, async (c) =>
  c.json({ monitor: uptime.createMonitor(c.get('user'), await body(c)) }, 201),
);

uptimeRoutes.patch('/uptime/:id', adminOnly, async (c) =>
  c.json({ monitor: uptime.updateMonitor(c.get('user'), Number(c.req.param('id')), await body(c)) }),
);

uptimeRoutes.delete('/uptime/:id', adminOnly, (c) => {
  uptime.deleteMonitor(c.get('user'), Number(c.req.param('id')));
  return c.json({ ok: true });
});
