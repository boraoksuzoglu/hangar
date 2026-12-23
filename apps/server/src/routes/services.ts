// One-click services.

import { Hono } from 'hono';
import { config } from '../lib/config.ts';
import { audit } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import * as svc from '../services/services.ts';
import * as groups from '../groups/groups.ts';
import { liveStatus, proxyStatus, statusTone } from '../supabase/projects.ts';
import { agent } from '../lib/agent.ts';
import * as nodes from '../servers/nodes.ts';
import { backupStatus, lastBackups } from '../backups/backups.ts';
import { body, fresh, type Env } from './shared.ts';

export const servicesRoutes = new Hono<Env>();

// ---- one-click services ----

async function serviceView(s: svc.Service & { owner_email?: string | null }, live?: { memBytes: number }) {
  const t = (await svc.templates()).find((x) => x.id === s.template);
  return {
    server: s.server_id ?? null,
    serverName: nodes.serverName(s.server_id),
    group: groups.groupRef(s),
    slug: s.slug,
    name: s.name,
    template: s.template,
    templateName: t?.name ?? s.template,
    category: t?.category ?? 'app',
    domain: s.domain,
    url: svc.serviceUrl(s, t),
    port: s.port,
    public: s.public === 1,
    status: s.status,
    statusMessage: s.status_message,
    statusTone: statusTone(s.status_message),
    busy: svc.serviceBusy(s.slug),
    ownerEmail: s.owner_email ?? null,
    createdAt: s.created_at,
    memBytes: live?.memBytes ?? null,
    env: t?.connection?.env ?? [],
    firstRun: t?.firstRun ?? null,
    cpus: s.cpus ?? null,
  };
}

servicesRoutes.get('/service-templates', async (c) => c.json({ templates: await svc.templates() }));

servicesRoutes.get('/services', async (c) => {
  const live = await liveStatus();
  const last = lastBackups();
  const list = svc.listServices(c.get('user'));
  return c.json({
    services: await Promise.all(
      list.map(async (s) => ({
        ...(await serviceView(s, live[`svc:${s.slug}`])),
        lastBackupAt: last[`svc:${s.slug}`]?.finished_at ?? null,
      })),
    ),
  });
});

servicesRoutes.post('/services', async (c) => {
  const s = await svc.createService(c.get('user'), await body(c));
  return c.json({ service: await serviceView(s) }, 201);
});

// A joined server is reached on its own address (the panel's name points at the main one).
const publicIpOf = (id: number) => {
  const ip = nodes.serverIps(id);
  return ip.v4 ?? (ip.v6 ? `[${ip.v6}]` : 'SUNUCU-IP');
};

servicesRoutes.get('/services/:slug', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  const [live, st, proxy] = await Promise.all([
    liveStatus(),
    agent<{
      containers: { service: string; state: string; health: string; status: string }[];
      size?: string | null;
      mode?: string | null;
      memory?: string | null;
    }>('GET', `/services/${s.slug}`).catch(
      () => ({ containers: [] }) as { containers: []; size?: null; mode?: null; memory?: null },
    ),
    proxyStatus().catch(() => ({}) as Record<string, { state: string; message: string; at: string }>),
  ]);
  const services = (live[`svc:${s.slug}`]?.services ?? {}) as Record<string, { memBytes: number }>;
  return c.json({
    service: await serviceView(s, live[`svc:${s.slug}`]),
    containers: st.containers.map((x) => ({ ...x, memBytes: services[x.service]?.memBytes ?? null })),
    // Size preset (null: made before sizes, its own settings) and the main container's limit.
    size: { size: st.size ?? null, mode: st.mode ?? null, memory: st.memory ?? null },
    domainStatus: s.domain ? (proxy[s.domain] ?? null) : null,
    linkedApps: svc.linkedApps(s.slug),
    publicHost: s.server_id ? publicIpOf(s.server_id) : config.panelHost,
    // The server's name for the texts; null = there is only the main one.
    serverLabel: s.server_id ? nodes.serverName(s.server_id) : nodes.listServers().length ? nodes.mainLabel() : null,
  });
});

servicesRoutes.patch('/services/:slug', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  return c.json({ service: await serviceView(await svc.updateService(c.get('user'), s, await body(c))) });
});

servicesRoutes.post('/services/:slug/actions/:act', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  await svc.serviceAction(c.get('user'), s, c.req.param('act'));
  return c.json({ ok: true });
});

servicesRoutes.delete('/services/:slug', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  const b = await body(c);
  // skipBackup: delete without a last backup (the panel offers it after a delete stopped on a failed backup).
  await svc.deleteService(c.get('user'), s, b.confirm, { skipBackup: b.skipBackup === true });
  return c.json({ ok: true });
});

// Passwords and connection strings.
servicesRoutes.get('/services/:slug/connection', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  audit(c.get('user').id, 'service.reveal', s.slug);
  return c.json(await svc.connection(s));
});

servicesRoutes.put('/services/:slug/size', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  return c.json({ service: await serviceView(await svc.setSize(c.get('user'), s, await body(c))) }, 202);
});

servicesRoutes.put('/services/:slug/public', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  return c.json({ service: await serviceView(await svc.setPublic(c.get('user'), s, (await body(c)).public === true)) });
});

servicesRoutes.get('/services/:slug/logs/:container', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  return c.json(
    await agent(
      'GET',
      `/services/${s.slug}/logs/${encodeURIComponent(c.req.param('container'))}?lines=${Number(c.req.query('lines') ?? 300)}`,
    ),
  );
});

servicesRoutes.get('/services/:slug/backups', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  const status = await backupStatus();
  return c.json({ configured: status.configured, history: svc.serviceBackupHistory(s.slug) });
});

servicesRoutes.post('/services/:slug/backups', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  if (s.status !== 'running') throw new HttpError(409, 'SERVICE_BACKUP_NOT_RUNNING');
  return c.json({ backup: await svc.backupService(s.slug, 'manual', c.get('user').id) });
});

servicesRoutes.post('/services/:slug/restore', async (c) => {
  const s = svc.serviceForUser(c.get('user'), c.req.param('slug'));
  fresh(c);
  await svc.restoreService(c.get('user'), s, await body(c));
  return c.json({ ok: true }, 202);
});
