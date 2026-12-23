// Moving projects between supabase.com and Hangar.

import { Hono } from 'hono';
import * as mig from '../supabase/migrate.ts';
import { adminOnly, fresh, body, type Env } from './shared.ts';

export const migrateRoutes = new Hono<Env>();

// ---- moving projects between supabase.com and Hangar (admin) ----
migrateRoutes.get('/migrate', adminOnly, async (c) => {
  let projects: mig.CloudProject[] = [];
  let error: string | null = null;
  if (mig.hasToken()) projects = await mig.cloudProjects().catch((e) => ((error = (e as Error).message), []));
  return c.json({ hasToken: mig.hasToken(), projects, error, jobs: mig.listJobs() });
});

migrateRoutes.put('/migrate/token', adminOnly, async (c) => {
  fresh(c);
  return c.json(await mig.saveToken(c.get('user'), (await body(c)).token));
});

migrateRoutes.delete('/migrate/token', adminOnly, (c) => {
  fresh(c);
  mig.removeToken(c.get('user'));
  return c.json({ ok: true });
});

migrateRoutes.post('/migrate/import', adminOnly, async (c) => {
  fresh(c);
  return c.json({ job: await mig.startImport(c.get('user'), await body(c)) }, 202);
});

migrateRoutes.post('/migrate/export', adminOnly, async (c) => {
  fresh(c);
  return c.json({ job: await mig.startExport(c.get('user'), await body(c)) }, 202);
});

migrateRoutes.get('/migrate/jobs/:id', adminOnly, (c) => c.json({ job: mig.getJob(c.req.param('id') ?? '') }));
