// Addresses, DNS and the domains of projects.

import { Hono } from 'hono';
import { config } from '../lib/config.ts';
import * as dns from '../domains/dns.ts';
import * as addresses from '../domains/domains.ts';
import {
  projectForUser,
  proxyStatus,
  syncProxy,
  addDomain,
  extraDomains,
  removeDomain,
  setPrimaryDomain,
} from '../supabase/projects.ts';
import * as nodes from '../servers/nodes.ts';
import { log } from '../../../agent/src/lib/log.ts';
import { body, adminOnly, fresh, type Env } from './shared.ts';

export const domainsRoutes = new Hono<Env>();

// ---- domains ----

domainsRoutes.get('/projects/:slug/domains', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  const st = await proxyStatus().catch(() => ({}) as Record<string, { state: string; message: string; at: string }>);
  const all = [p.domain, ...extraDomains(p)].filter((d): d is string => !!d);
  return c.json({
    primary: p.domain,
    domains: all.map((d) => ({ domain: d, primary: d === p.domain, status: st[d] ?? null, dns: dns.dnsStatus(d) })),
  });
});

domainsRoutes.post('/projects/:slug/domains', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  await addDomain(c.get('user'), p, (await body(c)).domain);
  return c.json({ ok: true }, 201);
});

domainsRoutes.delete('/projects/:slug/domains/:domain', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  await removeDomain(c.get('user'), p, c.req.param('domain') ?? '');
  return c.json({ ok: true });
});

domainsRoutes.put('/projects/:slug/domains/primary', async (c) => {
  const p = projectForUser(c.get('user'), c.req.param('slug'));
  const b = await body(c);
  await setPrimaryDomain(c.get('user'), p, b.domain, b.keepOld !== false);
  return c.json({ ok: true });
});

// ---- addresses: every domain and path in one list (domains.ts) ----

domainsRoutes.get('/domains', async (c) => {
  const user = c.get('user');
  const proxy = await proxyStatus().catch(() => ({}) as Record<string, { state: string; message: string; at: string }>);
  const resource = c.req.query('resource') || undefined;
  const hosts = await addresses.listAddresses(user, { resource, proxy, dnsCheck: !resource });
  if (resource) return c.json({ hosts });
  const servers = [
    { id: 0, name: nodes.mainLabel(), dns: '' },
    ...nodes.listServers().map((s) => ({ id: s.id, name: s.name, dns: s.name })),
  ];
  return c.json({
    hosts,
    catchAll: await addresses.catchAllList(user),
    targets: await addresses.targets(user),
    servers,
    proxyMode: config.proxyMode,
    cloudflare: dns.cloudflareView().configured,
  });
});

domainsRoutes.post('/domains', async (c) => c.json(await addresses.addAddress(c.get('user'), await body(c)), 201));

domainsRoutes.patch('/domains', async (c) => c.json(await addresses.updateAddress(c.get('user'), await body(c))));

domainsRoutes.delete('/domains', async (c) =>
  c.json(await addresses.removeAddress(c.get('user'), c.req.query('address') ?? (await body(c)).address)),
);

// ---- DNS: checks for everyone, Cloudflare settings for admins ----
domainsRoutes.get('/dns/check', async (c) =>
  c.json(await dns.checkDns(c.req.query('domain'), c.req.query('server') || undefined)),
);

domainsRoutes.get('/dns', adminOnly, async (c) => c.json(await dns.dnsOverview()));

domainsRoutes.put('/dns/cloudflare', adminOnly, async (c) => {
  fresh(c);
  const r = await dns.saveCloudflare(c.get('user'), await body(c));
  syncProxy().catch((e) => log.error('core', `proxy sync failed: ${e.message}`));
  return c.json(r);
});

domainsRoutes.delete('/dns/cloudflare', adminOnly, (c) => {
  fresh(c);
  dns.removeCloudflare(c.get('user'));
  return c.json({ ok: true });
});
