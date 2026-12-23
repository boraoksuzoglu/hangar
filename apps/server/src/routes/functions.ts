// Edge Functions of a Supabase project.

import { Hono } from 'hono';
import * as fns from '../supabase/functions.ts';
import { projectForUser } from '../supabase/projects.ts';
import { fresh, body, type Env } from './shared.ts';

export const functionsRoutes = new Hono<Env>();

// ---- Edge Functions ----
functionsRoutes.get('/projects/:slug/functions', async (c) =>
  c.json(await fns.functionsStatus(projectForUser(c.get('user'), c.req.param('slug')))),
);

functionsRoutes.get('/projects/:slug/functions-logs', async (c) =>
  c.json(
    await fns.functionLogs(projectForUser(c.get('user'), c.req.param('slug')), Number(c.req.query('lines') ?? 300)),
  ),
);

functionsRoutes.put('/projects/:slug/functions-secrets', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  return c.json(await fns.setSecrets(c.get('user'), p, await body(c)));
});

functionsRoutes.put('/projects/:slug/functions-verify-jwt', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json(await fns.setVerifyJwt(c.get('user'), p, (await body(c)).verifyJwt === true));
});

functionsRoutes.get('/projects/:slug/functions/:name', async (c) =>
  c.json(await fns.getFunction(projectForUser(c.get('user'), c.req.param('slug')), c.req.param('name'))),
);

functionsRoutes.put('/projects/:slug/functions/:name', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json(await fns.deployFunction(c.get('user'), p, c.req.param('name'), await body(c)));
});

functionsRoutes.delete('/projects/:slug/functions/:name', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  return c.json(await fns.deleteFunction(c.get('user'), p, c.req.param('name')));
});

functionsRoutes.post('/projects/:slug/functions/:name/invoke', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json(await fns.invokeFunction(p, c.req.param('name'), await body(c)));
});
