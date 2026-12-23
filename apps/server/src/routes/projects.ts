// Supabase projects: create, change, delete, keys, components, limits, upgrades, Studio.

import { Hono } from 'hono';
import { audit, db } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import { startUpgrade, upgradePlan, upgradesAvailable } from '../supabase/upgrades.ts';
import * as quota from '../users/quotas.ts';
import {
  createProject,
  deleteProject,
  listProjects,
  liveStatus,
  projectAction,
  setComponents,
  projectForUser,
  cloneProject,
  projectKeys,
  proxyStatus,
  publicUrl,
  extraDomains,
  setLimits,
} from '../supabase/projects.ts';
import { ensureStudio, issueTicket } from '../supabase/studio.ts';
import { agent } from '../lib/agent.ts';
import { lastBackups } from '../backups/backups.ts';
import { projectView, body, adminOnly, fresh, type Env } from './shared.ts';

export const projectsRoutes = new Hono<Env>();

projectsRoutes.get('/projects', async (c) => {
  const [live, upgrades] = await Promise.all([liveStatus(), upgradesAvailable()]);
  const last = lastBackups();
  return c.json({
    projects: listProjects(c.get('user')).map((p) => ({
      ...projectView(p, live[p.slug]),
      lastBackupAt: last[p.slug]?.finished_at ?? null,
      upgradeAvailable: upgrades[p.slug] ? !upgrades[p.slug].upToDate && !upgrades[p.slug].blocked : false,
    })),
  });
});

projectsRoutes.post('/projects', async (c) => {
  const p = await createProject(c.get('user'), await body(c));
  return c.json({ project: projectView(p) }, 201);
});

projectsRoutes.get('/projects/:slug', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  const [live, st, proxy, upgrades] = await Promise.all([
    liveStatus(),
    agent<{ services: { service: string; state: string; health: string; status: string }[] }>(
      'GET',
      `/projects/${p.slug}`,
    ).catch(() => ({ services: [] })),
    proxyStatus().catch(() => ({}) as Record<string, { state: string; message: string; at: string }>),
    upgradesAvailable(),
  ]);
  const owner = p.owner_id
    ? (db.prepare('SELECT email FROM users WHERE id = ?').get(p.owner_id) as { email: string } | undefined)
    : undefined;
  return c.json({
    project: {
      ...projectView({ ...p, owner_email: owner?.email ?? null }, live[p.slug]),
      upgradeAvailable: upgrades[p.slug] ? !upgrades[p.slug].upToDate && !upgrades[p.slug].blocked : false,
    },
    services: st.services.map((s) => ({
      ...s,
      memBytes: (live[p.slug]?.services as any)?.[s.service]?.memBytes ?? null,
    })),
    domainStatus: p.domain ? (proxy[p.domain] ?? null) : null,
  });
});

// Resource limits: everyone with access sees them, admins change them.
projectsRoutes.get('/projects/:slug/limits', async (c) =>
  c.json(await agent('GET', `/projects/${projectForUser(c.get('user'), c.req.param('slug')).slug}/limits`)),
);

projectsRoutes.put('/projects/:slug/limits', adminOnly, async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug') ?? '');
  if (p.status !== 'running') throw new HttpError(409, 'PROJECT_NOT_RUNNING');
  const b = await body(c);
  return c.json(await setLimits(c.get('user'), p, { memory: b.memory, cpus: b.cpus }));
});

projectsRoutes.post('/projects/:slug/clone', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json({ project: projectView(await cloneProject(c.get('user'), p, await body(c))) }, 202);
});

projectsRoutes.get('/projects/:slug/upgrade', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  const { backupStatus } = await import('../backups/backups.ts');
  const [plan, backups] = await Promise.all([upgradePlan(p), backupStatus()]);
  return c.json({ ...plan, backupConfigured: backups.configured });
});

projectsRoutes.post('/projects/:slug/upgrade', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  const b = await body(c);
  return c.json(
    { project: projectView(await startUpgrade(c.get('user'), p, { skipBackup: b.skipBackup === true })) },
    202,
  );
});

projectsRoutes.post('/projects/:slug/actions/:act', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  await projectAction(c.get('user'), p, c.req.param('act'));
  return c.json({ ok: true });
});

// ---- optional parts of a project (Realtime) ----
projectsRoutes.get('/projects/:slug/features', async (c) =>
  c.json(await agent('GET', `/projects/${projectForUser(c.get('user'), c.req.param('slug') ?? '').slug}/features`)),
);

projectsRoutes.put('/projects/:slug/features', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug') ?? '');
  return c.json(await setComponents(c.get('user'), p, await body(c)));
});

projectsRoutes.delete('/projects/:slug', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  await deleteProject(c.get('user'), p, (await body(c)).confirm);
  return c.json({ ok: true });
});

projectsRoutes.get('/projects/:slug/keys', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  const k = await projectKeys(p, false);
  return c.json({ url: publicUrl(p), publishable: k.SUPABASE_PUBLISHABLE_KEY, anon: k.ANON_KEY });
});

projectsRoutes.post('/projects/:slug/keys/reveal', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  const k = await projectKeys(p, true);
  audit(c.get('user').id, 'keys.reveal', p.slug);
  return c.json({ secret: k.SUPABASE_SECRET_KEY, serviceRole: k.SERVICE_ROLE_KEY });
});

projectsRoutes.post('/projects/:slug/studio', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  if (!p.domain) throw new HttpError(400, 'STUDIO_DOMAIN_REQUIRED');
  if (p.status !== 'running') throw new HttpError(409, 'PROJECT_NOT_RUNNING');
  await ensureStudio(p);
  audit(c.get('user').id, 'studio.open', p.slug);
  return c.json({ url: issueTicket(c.get('user'), p) });
});

projectsRoutes.patch('/projects/:slug/owner', adminOnly, async (c) => {
  fresh(c);
  const p = projectForUser(c.get('user'), c.req.param('slug') ?? '');
  const b = await body(c);
  const target = db.prepare('SELECT id FROM users WHERE email = ?').get(String(b.email ?? '')) as
    { id: number } | undefined;
  if (!target) throw new HttpError(404, 'USER_NOT_FOUND');
  // The new owner's quota: one more project, its memory, server and domain.
  if (target.id !== p.owner_id)
    await quota.enforce(c.get('user'), target.id, {
      kind: 'project',
      slug: p.slug,
      isNew: true,
      server: p.server_id ?? null,
      memMb: p.status === 'stopped' ? 0 : await quota.projectEstimateMb(p.components),
      cpus: p.cpus ?? undefined,
      domains: [p.domain, ...extraDomains(p)],
    });
  db.prepare('UPDATE projects SET owner_id = ? WHERE id = ?').run(target.id, p.id);
  audit(c.get('user').id, 'project.owner', p.slug, String(b.email));
  return c.json({ ok: true });
});
