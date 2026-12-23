// Parts of an app: its code, jobs, folders, secret files, path routes.

import { Hono } from 'hono';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../lib/config.ts';
import { audit } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import * as stats from '../monitoring/stats.ts';
import * as jobs from '../apps/jobs.ts';
import * as secretFiles from '../apps/secret-files.ts';
import * as appFolders from '../apps/folders.ts';
import * as appRoutes from '../apps/path-routes.ts';
import { agent } from '../lib/agent.ts';
import * as nodes from '../servers/nodes.ts';
import { appForUser, enqueueDeploy } from '../apps/apps.ts';
import { backupStatus } from '../backups/backups.ts';
import { appOf, body, fresh, type Env } from './shared.ts';

export const appSettingsRoutes = new Hono<Env>();

// ---- upload apps: their source on Hangar ----
appSettingsRoutes.get('/apps/:slug/source', async (c) =>
  c.json(await agent('GET', `/apps/${appOf(c).slug}/source?prefix=${encodeURIComponent(c.req.query('prefix') ?? '')}`)),
);

appSettingsRoutes.put('/apps/:slug/source', async (c) => {
  const a = appOf(c);
  if (a.repo_url) throw new HttpError(409, 'APP_SOURCE_FROM_GIT');
  const b = await body(c);
  const r = await agent<{ count: number }>(
    'PUT',
    `/apps/${a.slug}/source`,
    { files: b.files, delete: b.delete, replaceAll: b.replaceAll === true },
    10 * 60_000,
  );
  audit(c.get('user').id, 'app.source', a.slug, `${Array.isArray(b.files) ? b.files.length : 0} files`);
  const d = b.deploy === true ? enqueueDeploy(a, 'manual', c.get('user').id) : null;
  return c.json({ ...r, deployment_id: d?.id ?? null });
});

appSettingsRoutes.get('/apps/:slug/source/archive', async (c) => {
  const a = appOf(c);
  const r = await agent<{ file: string }>('POST', `/apps/${a.slug}/source/archive`, {}, 10 * 60_000);
  const file = path.join(config.dataDir, r.file);
  // On another server the archive was written there.
  const data = !nodes.isHere(a.server_id)
    ? Buffer.from(
        (await nodes.agentOn<{ data: string }>(a.server_id, 'POST', '/files/take', { name: r.file }, 10 * 60_000)).data,
        'base64',
      )
    : fs.readFileSync(file);
  fs.rmSync(file, { force: true });
  return new Response(data, {
    headers: {
      'content-type': 'application/gzip',
      'content-disposition': `attachment; filename="${a.slug}-source.tar.gz"`,
    },
  });
});

appSettingsRoutes.get('/apps/:slug/jobs', async (c) => {
  const a = appOf(c);
  const list = jobs
    .listJobs(a)
    .map((j) => ({ ...j, next: j.kind === 'cron' && j.enabled ? jobs.nextRuns(j.schedule, j.tz, 3) : [] }));
  const workers = list.some((j) => j.kind === 'worker')
    ? (await jobs.workerStatus(a).catch(() => ({ workers: [] }))).workers
    : [];
  return c.json({ jobs: list, workers });
});

appSettingsRoutes.post('/apps/:slug/jobs', async (c) =>
  c.json({ job: await jobs.createJob(c.get('user'), appOf(c), await body(c)) }, 201),
);

appSettingsRoutes.patch('/apps/:slug/jobs/:id', async (c) =>
  c.json({ job: await jobs.updateJob(c.get('user'), appOf(c), Number(c.req.param('id')), await body(c)) }),
);

appSettingsRoutes.delete('/apps/:slug/jobs/:id', async (c) => {
  await jobs.deleteJob(c.get('user'), appOf(c), Number(c.req.param('id')));
  return c.json({ ok: true });
});

appSettingsRoutes.post('/apps/:slug/jobs/:id/run', async (c) =>
  c.json(await jobs.runJobNow(c.get('user'), appOf(c), Number(c.req.param('id')))),
);

appSettingsRoutes.get('/apps/:slug/workers/:name/logs', async (c) =>
  c.json(await jobs.workerLogs(appOf(c), c.req.param('name') ?? '', Number(c.req.query('lines') ?? 300))),
);

appSettingsRoutes.get('/cron/preview', (c) => {
  const expr = c.req.query('expr') ?? '';
  const tz = c.req.query('tz') ?? 'UTC';
  return c.json({ valid: !!jobs.parseCron(expr), next: jobs.parseCron(expr) ? jobs.nextRuns(expr, tz, 3) : [] });
});

appSettingsRoutes.get('/apps/:slug/stats', (c) =>
  c.json(stats.appStats(appForUser(c.get('user'), c.req.param('slug') ?? '').slug, c.req.query('range') ?? '24h')),
);

// ---- persistent folders: their data and its backups ----
appSettingsRoutes.get('/apps/:slug/folders', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const [folders, status] = await Promise.all([appFolders.listFolders(a), backupStatus()]);
  return c.json({
    folders,
    configured: status.configured,
    history: appFolders.folderBackupHistory(a),
    restore: appFolders.lastRestore(a.slug),
  });
});

appSettingsRoutes.delete('/apps/:slug/folders', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  const b = await body(c);
  await appFolders.deleteFolder(c.get('user'), a, b.path, b.confirm);
  return c.json({ ok: true });
});

appSettingsRoutes.post('/apps/:slug/folders/backups', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  if (!(await appFolders.foldersWithData(a)).some((f) => f.used)) throw new HttpError(409, 'APP_FOLDERS_NONE');
  const done = await appFolders.soon(appFolders.backupFolders(a, 'manual', c.get('user').id));
  // Still running: its row says so.
  return c.json({ backup: done ?? appFolders.folderBackupHistory(a, 1)[0] ?? null }, done ? 200 : 202);
});

appSettingsRoutes.post('/apps/:slug/folders/restore', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  const done = await appFolders.soon(appFolders.restoreFolders(c.get('user'), a, await body(c)));
  return c.json(done ?? { running: true }, done ? 200 : 202);
});

// ---- secret files (write-only: never the content) ----
appSettingsRoutes.get('/apps/:slug/files', (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  return c.json({
    files: secretFiles.listSecretFiles(a),
    pending: secretFiles.secretFilesPending(a),
    max: secretFiles.MAX_SECRET_FILES,
    maxBytes: secretFiles.MAX_SECRET_FILE_BYTES,
  });
});

appSettingsRoutes.put('/apps/:slug/files', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const b = await body(c);
  return c.json(
    secretFiles.setSecretFile(c.get('user'), a, { path: b.path, content: b.content, encoding: b.encoding }),
  );
});

appSettingsRoutes.delete('/apps/:slug/files', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  return c.json(secretFiles.deleteSecretFile(c.get('user'), a, c.req.query('path') ?? (await body(c)).path));
});

// ---- path routes: this app serves prefixes of other apps' domains ----
appSettingsRoutes.get('/apps/:slug/routes', (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  return c.json({ routes: appRoutes.routesView(a), incoming: appRoutes.incomingRoutes(a), max: appRoutes.MAX_ROUTES });
});

appSettingsRoutes.put('/apps/:slug/routes', async (c) => {
  const a = appForUser(c.get('user'), c.req.param('slug'));
  const routes = await appRoutes.setRoutes(c.get('user'), a, (await body(c)).routes);
  return c.json({ routes, incoming: appRoutes.incomingRoutes(appForUser(c.get('user'), a.slug)) });
});
