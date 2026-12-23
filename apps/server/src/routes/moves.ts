// Moving projects, apps and services between servers.

import { Hono } from 'hono';
import { HttpError } from '../lib/errors.ts';
import * as svc from '../services/services.ts';
import { projectForUser } from '../supabase/projects.ts';
import { appForUser } from '../apps/apps.ts';
import { adminOnly, fresh, body, type Env } from './shared.ts';

export const movesRoutes = new Hono<Env>();

movesRoutes.post('/projects/:slug/files/move', adminOnly, async (c) => {
  fresh(c);
  const p = projectForUser(c.get('user'), c.req.param('slug') ?? '');
  return c.json(await (await import('../supabase/storage-files.ts')).moveFiles(c.get('user'), p, await body(c)), 202);
});

// ---- moving to another server (admin) ----
movesRoutes.post('/projects/:slug/move', adminOnly, async (c) => {
  fresh(c);
  return c.json(
    await (
      await import('../servers/move.ts')
    ).moveProject(c.get('user'), projectForUser(c.get('user'), c.req.param('slug') ?? ''), await body(c)),
    202,
  );
});

movesRoutes.post('/apps/:slug/move', adminOnly, async (c) => {
  fresh(c);
  return c.json(
    await (
      await import('../servers/move.ts')
    ).moveApp(c.get('user'), appForUser(c.get('user'), c.req.param('slug') ?? ''), await body(c)),
    202,
  );
});

movesRoutes.post('/services/:slug/move', adminOnly, async (c) => {
  fresh(c);
  const s = svc.getService(c.req.param('slug') ?? '');
  if (!s) throw new HttpError(404, 'SERVICE_NOT_FOUND');
  return c.json(await (await import('../servers/move.ts')).moveService(c.get('user'), s, await body(c)), 202);
});

// What moves keep: the original on the old server (stopped) until an admin
// removes it, or the moved copy after "start the original again".
movesRoutes.get('/moves/kept', adminOnly, async (c) => {
  const kind = c.req.query('kind');
  return c.json({
    kept: (await import('../servers/move.ts')).keptCopies({
      kind: kind === 'app' || kind === 'service' || kind === 'project' ? kind : undefined,
      slug: c.req.query('slug') || undefined,
    }),
  });
});

movesRoutes.delete('/moves/:id/kept', adminOnly, async (c) => {
  fresh(c);
  const b = await body(c);
  // role + server: the copy the admin confirmed (keptCopies' role and serverId).
  return c.json(
    await (
      await import('../servers/move.ts')
    ).removeKept(c.get('user'), c.req.param('id') ?? '', b.confirm, { role: b.role, server: b.server }),
  );
});

movesRoutes.post('/moves/:id/start-original', adminOnly, async (c) => {
  fresh(c);
  const b = await body(c);
  return c.json(
    await (await import('../servers/move.ts')).startOriginal(c.get('user'), c.req.param('id') ?? '', b.confirm),
  );
});
