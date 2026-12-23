// Backups, restores, verification, drills and point-in-time recovery.

import { Hono } from 'hono';
import { audit, db } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import * as svc from '../services/services.ts';
import * as verify from '../backups/verify.ts';
import * as drill from '../backups/drill.ts';
import * as pitr from '../backups/pitr.ts';
import { projectForUser } from '../supabase/projects.ts';
import { agent } from '../lib/agent.ts';
import * as nodes from '../servers/nodes.ts';
import {
  backupHistory,
  backupProject,
  refuseDuringMove,
  backupSettings,
  backupSources,
  bucketBackups,
  backupStatus,
  backupsConfigured,
  freqOf,
  lastBackups,
  lastSlot,
  restoreFromBackup,
  runNightly,
  scheduleRunning,
  setBackupSettings,
} from '../backups/backups.ts';
import { log } from '../../../agent/src/lib/log.ts';
import { endRehearsal } from '../backups/rehearsal.ts';
import { adminOnly, fresh, body, projectView, type Env } from './shared.ts';
import { pushBackupTarget } from '../main.ts';

export const backupsRoutes = new Hono<Env>();

// ---- users (admin) ----

// Audit log: newest first, paged by id. `kind` is an action prefix such as
// "login" or "app"; `q` searches the action, target, detail and e-mail.
// Rehearsal mode (rehearsal.ts): an admin ends it when this copy takes over.
backupsRoutes.post('/rehearsal/end', adminOnly, async (c) => c.json(await endRehearsal(c.get('user'))));

backupsRoutes.get('/projects/:slug/pitr', async (c) =>
  c.json(await pitr.pitrStatus(projectForUser(c.get('user'), c.req.param('slug')))),
);

backupsRoutes.put('/projects/:slug/pitr', async (c) => {
  fresh(c);
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json(await pitr.setPitr(c.get('user'), p, (await body(c)).enabled === true));
});

backupsRoutes.post('/projects/:slug/pitr/restore', async (c) => {
  fresh(c);
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json({ project: projectView(await pitr.pitrRestore(c.get('user'), p, await body(c))) }, 202);
});

// ---- backups ----

backupsRoutes.get('/backups/status', async (c) => c.json(await backupStatus()));

backupsRoutes.get('/backups/sources', async (c) => c.json({ sources: await backupSources(c.get('user')) }));

backupsRoutes.get('/backups/source/:slug', async (c) => {
  const slug = c.req.param('slug') ?? '';
  const src = (await backupSources(c.get('user'))).find((s) => s.slug === slug);
  if (!src) throw new HttpError(404, 'BACKUP_NOT_FOUND');
  // Only in the bucket (admins): its backups as the bucket lists them.
  if (src.bucket) return c.json({ backups: await bucketBackups(slug) });
  return c.json({ backups: backupHistory(slug).filter((b) => b.status === 'ok') });
});

backupsRoutes.get('/projects/:slug/backups', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  return c.json({ status: await backupStatus(), backups: backupHistory(p.slug) });
});

backupsRoutes.post('/projects/:slug/backups', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  // Refused here, not only in the background: a move runs on it.
  refuseDuringMove(p.slug);
  if (!(await backupStatus()).configured) throw new HttpError(400, 'BACKUPS_NOT_CONFIGURED');
  backupProject(p.slug, 'manual', c.get('user').id).catch((e) => log.error('core', `backup ${p.slug}: ${e.message}`));
  return c.json({ ok: true }, 202);
});

backupsRoutes.post('/restore', async (c) => {
  fresh(c);
  const p = await restoreFromBackup(c.get('user'), await body(c));
  return c.json({ project: projectView(p) }, 202);
});

// ---- backup verification (admin) ----
backupsRoutes.get('/backup-verify', adminOnly, (c) => c.json(verify.verifyView()));

backupsRoutes.post('/backup-verify/run', adminOnly, async (c) => {
  fresh(c);
  const b = await body(c);
  return c.json(
    await verify.startVerification(c.get('user'), b.identity, typeof b.only === 'string' ? b.only : undefined),
    202,
  );
});

backupsRoutes.put('/backup-verify/settings', adminOnly, async (c) => {
  fresh(c);
  return c.json(verify.setVerifySettings(c.get('user'), await body(c)));
});

// ---- restore drill (admin): throwaway restores of every newest backup ----
backupsRoutes.get('/restore-drill', adminOnly, (c) => c.json(drill.drillView()));

backupsRoutes.get('/restore-drill/reports/:id', adminOnly, (c) => {
  const r = drill.drillReport(c.req.param('id') ?? '');
  if (!r) throw new HttpError(404, 'REPORT_NOT_FOUND');
  return c.json({ report: r });
});

backupsRoutes.post('/restore-drill/run', adminOnly, async (c) => {
  fresh(c);
  const b = await body(c);
  return c.json(await drill.startDrill(c.get('user'), { identity: b.identity }), 202);
});

backupsRoutes.post('/restore-drill/cancel', adminOnly, async (c) => c.json(await drill.cancelDrill(c.get('user'))));

backupsRoutes.put('/restore-drill/settings', adminOnly, async (c) => {
  fresh(c);
  return c.json(drill.setDrillSettings(c.get('user'), await body(c)));
});

// Backup settings (admin): where to, when, and what.
backupsRoutes.get('/backup-settings', adminOnly, async (c) => {
  const s = backupSettings();
  const target = await agent('GET', '/backup/target').catch(() => null);
  const last = lastBackups();
  const lastAny = (key: string) =>
    db
      .prepare(
        'SELECT status, started_at, finished_at, message FROM backups WHERE project_slug = ? ORDER BY id DESC LIMIT 1',
      )
      .get(key) as { status: string; started_at: string; finished_at: string | null; message: string } | undefined;
  const projects = (
    db.prepare('SELECT slug, name, status FROM projects ORDER BY name').all() as {
      slug: string;
      name: string;
      status: string;
    }[]
  ).map((p) => ({
    key: `project:${p.slug}`,
    kind: 'project',
    slug: p.slug,
    name: p.name,
    status: p.status,
    override: s.items[`project:${p.slug}`] ?? null,
    frequency: freqOf(s, `project:${p.slug}`),
    lastOk: last[p.slug]?.finished_at ?? null,
    last: lastAny(p.slug) ?? null,
  }));
  const tpls = await svc.templates().catch(() => [] as svc.Template[]);
  const services = (
    db.prepare('SELECT slug, name, status, template FROM services ORDER BY name').all() as {
      slug: string;
      name: string;
      status: string;
      template: string;
    }[]
  ).map((x) => ({
    key: `service:${x.slug}`,
    kind: 'service',
    slug: x.slug,
    name: x.name,
    template: x.template,
    // "app": a ready-made web app (the panel shows it as an app).
    category: tpls.find((t) => t.id === x.template)?.category ?? 'app',
    status: x.status,
    override: s.items[`service:${x.slug}`] ?? null,
    frequency: freqOf(s, `service:${x.slug}`),
    lastOk: last[`svc:${x.slug}`]?.finished_at ?? null,
    last: lastAny(`svc:${x.slug}`) ?? null,
  }));
  const apps = (
    db.prepare(`SELECT slug, name, status FROM apps WHERE folders != '[]' ORDER BY name`).all() as {
      slug: string;
      name: string;
      status: string;
    }[]
  ).map((x) => ({
    key: `app:${x.slug}`,
    kind: 'app',
    slug: x.slug,
    name: x.name,
    status: x.status,
    override: s.items[`app:${x.slug}`] ?? null,
    frequency: freqOf(s, `app:${x.slug}`),
    lastOk: last[`app:${x.slug}`]?.finished_at ?? null,
    last: lastAny(`app:${x.slug}`) ?? null,
  }));
  const next = (['daily', '12h', '6h'] as const).map((f) => {
    const l = lastSlot(s.time, f)!;
    const every = f === 'daily' ? 24 : f === '12h' ? 12 : 6;
    return [f, new Date(l.getTime() + every * 3600_000).toISOString()];
  });
  return c.json({
    settings: s,
    target,
    items: [...projects, ...services, ...apps],
    hangar: lastAny('_hangar') ?? null,
    next: Object.fromEntries(next),
    running: scheduleRunning(),
  });
});

backupsRoutes.put('/backup-settings', adminOnly, async (c) =>
  c.json({ settings: setBackupSettings(c.get('user'), await body(c)) }),
);

backupsRoutes.put('/backup-target', adminOnly, async (c) => {
  fresh(c);
  nodes.notAway();
  const r = await agent('PUT', '/backup/target', await body(c), 120_000);
  audit(c.get('user').id, 'backup.target', '', String((r as { bucket?: string }).bucket ?? ''));
  pushBackupTarget().catch((e) => log.error('core', `backup settings to servers: ${e.message}`));
  return c.json(r);
});

// Every server sends its own backups, so each one must reach the storage: the
// main server's answer decides (as before), joined ones are listed per server.
backupsRoutes.post('/backup-target/test', adminOnly, async (c) => {
  const b = await body(c);
  const main = await nodes.agentOn<{ ok: boolean; entries: number }>(null, 'POST', '/backup/target/test', b, 120_000);
  const others = await Promise.all(
    nodes.listServers().map(async (s) => {
      if (!s.online) return { name: s.name, ok: false, error: 'not connected' };
      return nodes.agentOn<{ entries: number }>(s.id, 'POST', '/backup/target/test', b, 120_000).then(
        (r) => ({ name: s.name, ok: true, entries: r.entries }),
        (e: Error) => ({ name: s.name, ok: false, error: e.message }),
      );
    }),
  );
  return c.json({ ...main, servers: [{ name: nodes.mainLabel(), ok: true, entries: main.entries }, ...others] });
});

backupsRoutes.post('/backups/run-nightly', adminOnly, async (c) => {
  // Without storage every item would fail on its own; say it once instead.
  if (!(await backupsConfigured())) throw new HttpError(409, 'BACKUPS_NOT_CONFIGURED');
  runNightly().catch((e) => log.error('nightly', `${e.message}`));
  return c.json({ ok: true }, 202);
});
