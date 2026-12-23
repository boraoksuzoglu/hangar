// Settings of a Supabase project: Auth, e-mails, Storage, schema, logs, savings.

import { Hono } from 'hono';
import { audit } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import * as smtp from '../supabase/smtp.ts';
import * as stats from '../monitoring/stats.ts';
import {
  projectForUser,
  publicUrl,
  readMailTemplates,
  readSettings,
  writeMailTemplates,
  writeSettings,
} from '../supabase/projects.ts';
import { agent } from '../lib/agent.ts';
import * as nodes from '../servers/nodes.ts';
import { backupProject } from '../backups/backups.ts';
import { body, fresh, adminOnly, type Env } from './shared.ts';

export const projectSettingsRoutes = new Hono<Env>();

projectSettingsRoutes.get('/projects/:slug/stats', (c) =>
  c.json(stats.projectStats(projectForUser(c.get('user'), c.req.param('slug') ?? ''), c.req.query('range') ?? '24h')),
);

// Staging -> live schema changes (pg-delta). The target is backed up first.
projectSettingsRoutes.post('/projects/:slug/schema-diff', async (c) => {
  const target = projectForUser(c.get('user'), c.req.param('slug') ?? '');
  const b = await body(c);
  const source = projectForUser(c.get('user'), typeof b.source === 'string' ? b.source : '');
  if ((source.server_id ?? null) !== (target.server_id ?? null)) throw new HttpError(400, 'PROJECTS_DIFFERENT_SERVERS');
  const plan = await agent<{ id: string }>(
    'POST',
    `/projects/${target.slug}/schema-diff`,
    { source: source.slug },
    15 * 60_000,
  );
  nodes.rememberPlan(plan.id, target.server_id);
  return c.json(plan);
});

projectSettingsRoutes.post('/projects/:slug/schema-diff/:id/apply', async (c) => {
  fresh(c);
  const user = c.get('user');
  const target = projectForUser(user, c.req.param('slug') ?? '');
  const b = await body(c);
  if (b.confirm !== target.slug) throw new HttpError(400, 'CONFIRM_SLUG_MISMATCH');
  let backup = null;
  if ((await agent<{ configured: boolean }>('GET', '/backup/status')).configured) {
    const r = await backupProject(target.slug, 'manual', user.id);
    if (r.status !== 'ok') throw new HttpError(500, 'PRE_CHANGE_BACKUP_FAILED', { detail: String(r.message ?? '') });
    backup = r.prefix;
  }
  const r = await agent(
    'POST',
    `/schema-diff/${encodeURIComponent(c.req.param('id') ?? '')}/apply`,
    { allowDataLoss: b.allowDataLoss === true },
    60 * 60_000,
  );
  audit(
    user.id,
    'project.schema_apply',
    target.slug,
    `${String(b.source ?? '')}${backup ? ` (backup ${backup})` : ''}`,
  );
  return c.json({ ...(r as object), backup });
});

// ---- where the Storage files are: the server's disk or a bucket (admin) ----
projectSettingsRoutes.get('/projects/:slug/files', adminOnly, async (c) =>
  c.json(
    await (
      await import('../supabase/storage-files.ts')
    ).filesView(projectForUser(c.get('user'), c.req.param('slug') ?? '')),
  ),
);

projectSettingsRoutes.delete('/projects/:slug/files/disk', adminOnly, async (c) => {
  fresh(c);
  const p = projectForUser(c.get('user'), c.req.param('slug') ?? '');
  return c.json(await (await import('../supabase/storage-files.ts')).dropLocalFiles(c.get('user'), p));
});

// ---- savings suggestions (unused components; never applied by themselves) ----
projectSettingsRoutes.get('/projects/:slug/savings', async (c) =>
  c.json({
    savings: (await import('../supabase/savings.ts')).savingsFor(
      projectForUser(c.get('user'), c.req.param('slug') ?? ''),
    ),
  }),
);

projectSettingsRoutes.post('/projects/:slug/savings/dismiss', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug') ?? '');
  (await import('../supabase/savings.ts')).dismissSaving(c.get('user'), p.slug, (await body(c)).component);
  return c.json({ ok: true });
});

projectSettingsRoutes.get('/savings', adminOnly, async (c) =>
  c.json((await import('../supabase/savings.ts')).allSavings()),
);

projectSettingsRoutes.get('/projects/:slug/settings', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json({ settings: await readSettings(p), callbackUrl: `${publicUrl(p)}/auth/v1/callback` });
});

projectSettingsRoutes.patch('/projects/:slug/settings', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json({ settings: await writeSettings(c.get('user'), p, await body(c)) });
});

projectSettingsRoutes.get('/projects/:slug/mail-templates', async (c) =>
  c.json(await readMailTemplates(projectForUser(c.get('user'), c.req.param('slug')))),
);

projectSettingsRoutes.put('/projects/:slug/mail-templates', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json(await writeMailTemplates(c.get('user'), p, (await body(c)).templates));
});

projectSettingsRoutes.get('/projects/:slug/logs/:service', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  const r = await agent<{ text: string }>(
    'GET',
    `/projects/${p.slug}/logs/${encodeURIComponent(c.req.param('service'))}?lines=${Number(c.req.query('lines') ?? 300)}`,
  );
  return c.json(r);
});

projectSettingsRoutes.post('/projects/:slug/smtp/apply', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  await smtp.applyToProject(c.get('user'), p);
  return c.json({ ok: true });
});
