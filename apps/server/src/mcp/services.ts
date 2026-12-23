// service_* tools (one-click templates: services the apps use behind the
// scenes, such as Postgres, MongoDB and Redis, and ready-made web apps, such
// as Umami, Plausible and Uptime Kuma, which the panel lists under
// Apps) and hangar_* tools (Hangar itself: servers, DNS, URLs, the
// restore drill).

import * as nodes from '../servers/nodes.ts';
import { BlockedUrlError, guardedFetch } from '../../../agent/src/lib/net-guard.ts';
import * as S from '../services/services.ts';
import { HttpError } from '../lib/errors.ts';
import { isAdmin } from '../users/scope.ts';
import { listProjects } from '../supabase/projects.ts';
import { listApps } from '../apps/apps.ts';
import { config } from '../lib/config.ts';
import { checkDns } from '../domains/dns.ts';
import { backupStatus } from '../backups/backups.ts';
import * as uptime from '../monitoring/uptime.ts';
import { groupRef, listGroups } from '../groups/groups.ts';
import { quotaView, fmtMb } from '../users/quotas.ts';
import * as maint from '../system/maintenance.ts';
import { type Tool, confirmArg, failoverArgs, failoverTool, need, serviceArg, str, waitFor } from './tool.ts';

async function serviceInfo(s: S.Service) {
  const t = (await S.templates()).find((x) => x.id === s.template);
  return {
    slug: s.slug,
    server: (await import('../servers/nodes.ts')).serverName(s.server_id) ?? 'main',
    name: s.name,
    group: groupRef(s),
    type: s.template,
    // "app": a ready-made web app (the panel shows it with the apps); otherwise a service apps link to.
    category: t?.category ?? 'app',
    status: s.status,
    status_message: s.status_message || undefined,
    url: t?.web ? (s.domain ? `https://${s.domain}` : null) : null,
    public_port: s.public === 1,
    linked_apps: S.linkedApps(s.slug),
    env_when_linked: t?.connection ? [...t.connection.env, `${s.slug.toUpperCase().replace(/-/g, '_')}_URL`] : [],
  };
}

// A quota as an AI reads it: limits, usage, and what the limits mean.
export function quotaForAi(v: Awaited<ReturnType<typeof quotaView>>) {
  const q = v.quota!;
  const u = v.usage;
  const of = (used: number, max: number | null) => (max === null ? `${used} (no limit)` : `${used} of ${max}`);
  return {
    supabase_projects: of(u.projects, q.projects),
    apps: of(u.apps, q.apps),
    services: of(u.services, q.services),
    memory:
      q.memoryMb === null
        ? `${fmtMb(u.memoryMb)} (no limit)`
        : `${fmtMb(u.memoryMb)} of ${fmtMb(q.memoryMb)} (running resources: app memory limits and workers, service sizes, Supabase estimates)`,
    cpu_per_resource: q.cpuMax ?? q.cpuTotal ?? 'no limit',
    cpu_total: q.cpuTotal === null ? 'no limit' : `${u.cpuTotal} of ${q.cpuTotal} cores`,
    disk_soft_limit:
      q.diskGb === null
        ? 'none'
        : `${u.diskBytes === null ? 'not measured yet' : `${(u.diskBytes / 1e9).toFixed(1)} GB`} of ${q.diskGb} GB (over it: no new resources or deploys)`,
    servers: v.servers ? v.servers.map((s) => s.name) : 'all',
    domains: q.domains ? { allowed: q.domains, default_address: v.defaultDomain } : 'any',
    note: 'Creating or growing past a limit fails with "Kotan dolu: …". Ask the admin for more instead of retrying.',
  };
}

export function serviceTools(): Tool[] {
  return [
    {
      name: 'service_list_types',
      title: 'Service types',
      description:
        'The one-click templates Hangar can create with service_create (on any of its servers). Two kinds, by category: services the apps use behind the scenes (category "database" today: Postgres, MariaDB (MySQL), MongoDB, Redis; more kinds such as queues or caches may come; linkable: apps link them with app_update services), and ready-made web apps (category "app": WordPress, Umami, Plausible analytics, Uptime Kuma; they get their own address and the panel lists them under Apps, next to the user\'s own apps). app_create is only for the user\'s own code.',
      input: { type: 'object', properties: {} },
      read: true,
      run: async () =>
        (await S.templates()).map((t) => ({
          type: t.id,
          name: t.name,
          category: t.category,
          description: t.description,
          linkable: !!t.connection,
          ...(t.sizes
            ? {
                sizes: t.sizes.map((p) => ({ size: p.id, ram_limit_mb: p.mb, suits: p.hint })),
                default_size: t.defaultSize,
                ...(t.modes
                  ? { modes: t.modes.map((m) => ({ mode: m.id, what: m.hint })), default_mode: t.defaultMode }
                  : {}),
              }
            : { default_memory: t.memory }),
        })),
    },
    {
      name: 'service_list',
      title: 'List services',
      description:
        'Everything made from a one-click template, with state, server, address and which apps use it. category "app" = a ready-made web app (Umami…; shown as an app in the panel), other categories = services apps link to (databases…).',
      input: { type: 'object', properties: {} },
      read: true,
      limited: 'service',
      run: async (_a, ctx) => Promise.all(S.listServices(ctx.user).map(serviceInfo)),
    },
    {
      name: 'service_get',
      title: 'Get service',
      description:
        "A service's state and its connection details (URLs, user, password) for use outside Hangar. Apps on the service's server should link the service instead (app_update services).",
      input: { type: 'object', properties: { service: serviceArg }, required: ['service'] },
      limited: 'service',
      run: async (a, ctx) => {
        const s = S.serviceForUser(ctx.user, need(a, 'service'));
        const size = await S.sizeOf(s).catch(() => null);
        return {
          ...(await serviceInfo(s)),
          ...(size
            ? {
                size: size.size ?? `none (made before sizes; memory limit ${size.memory})`,
                ...(size.mode ? { mode: size.mode } : {}),
              }
            : {}),
          connection: s.status === 'running' ? await S.connection(s).catch(() => null) : null,
        };
      },
    },
    {
      name: 'service_create',
      title: 'Create service',
      description:
        'Creates a service or a ready-made web app from a template (type from service_list_types). Services (databases…) are reachable only from their own server (link them to apps with app_update services: the app gets DATABASE_URL / REDIS_URL / MONGODB_URI). Ready-made web apps (wordpress, umami, plausible, uptime-kuma) get an address and show up under Apps in the panel. Waits up to 60 s.',
      input: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            description: 'postgres, mariadb, mongodb, redis, wordpress, umami, plausible, uptime-kuma',
          },
          slug: { type: 'string', description: '3-32 lowercase letters, digits, dashes.' },
          name: { type: 'string' },
          domain: { type: 'string', description: 'Ready-made web apps only. Default <slug>.<default domain>.' },
          size: {
            type: 'string',
            enum: ['small', 'medium', 'large', 'unlimited'],
            description:
              'RAM, not storage (disk and data size are never limited). Each size sets the container memory limit and the settings inside (buffers, caches, connections). small/medium/large: postgres and mariadb 256/512/1024 MB; mongodb 512/1024/2048; redis 128/256/1024; wordpress 768/1408/2816; umami 576/768/1536; plausible 1280/2048/3584; uptime-kuma 256/384/768. unlimited: no limit (large settings inside). Default small; change later with service_update.',
          },
          mode: {
            type: 'string',
            enum: ['data', 'cache'],
            description:
              'Redis only. data (default): never drops keys, refuses writes when full, AOF on: for queues (BullMQ), sessions, counters. cache: drops least-recently-used keys when full, no AOF: only for data that can be rebuilt.',
          },
          server: {
            type: 'string',
            description:
              'Optional: which server it runs on (see hangar_status servers). Default: the main server. Apps that use it must be on the same server.',
          },
          cpus: {
            type: 'number',
            description:
              "Optional CPU limit in cores for each of its containers (e.g. 0.5, 1). Default: none, or the per-resource maximum of the user's quota (hangar_status quota).",
          },
        },
        required: ['type', 'slug'],
      },
      run: async (a, ctx) => {
        const s = await S.createService(ctx.user, {
          template: a.type,
          slug: a.slug,
          name: a.name,
          domain: a.domain,
          size: a.size,
          mode: a.mode,
          server: a.server,
          cpus: a.cpus,
        });
        await waitFor(() => S.getService(s.slug)?.status !== 'creating', 60_000);
        const now = S.getService(s.slug)!;
        return {
          ...(await serviceInfo(now)),
          ...(now.status === 'creating' ? { next: 'Still starting; call service_get in a little while.' } : {}),
        };
      },
    },
    {
      name: 'service_manage',
      title: 'Start, stop or restart service',
      description: 'Starts, stops or restarts a service.',
      input: {
        type: 'object',
        properties: { service: serviceArg, action: { type: 'string', enum: ['start', 'stop', 'restart'] } },
        required: ['service', 'action'],
      },
      limited: 'service',
      run: async (a, ctx) => {
        const s = S.serviceForUser(ctx.user, need(a, 'service'));
        await S.serviceAction(ctx.user, s, need(a, 'action'));
        await S.waitForService(s.slug);
        return serviceInfo(S.getService(s.slug)!);
      },
    },
    {
      name: 'service_failover',
      title: 'Failover of a service',
      description:
        'Failover (optional) for WordPress, Umami, Uptime Kuma, PostgreSQL, MariaDB and Redis: the service has a ready copy on a second server, which starts it by itself within about two and a half minutes when the first one is lost; never on both at once. Its database is copied live, its files every few seconds, and every app that uses it moves along. While it is on, the size, address and version stay as they are, and Hangar does not start or stop it by hand. The two servers are paired in the panel (Settings → Servers). Actions: status (where it runs, whether the copy is ready, what would move along, what is in the way), protect {way_back?} (also changes way_back; restarts the service once), unprotect, switch (moves it to the other server now, also the way back; visitors wait a few seconds, nothing is lost). Admin only.',
      input: {
        type: 'object',
        properties: { service: serviceArg, ...failoverArgs },
        required: ['service', 'action'],
      },
      admin: true,
      readOnlyOk: true,
      run: async (a, ctx) =>
        failoverTool({ kind: 'service', x: S.serviceForUser(ctx.user, need(a, 'service')) }, a, ctx),
    },
    {
      name: 'service_update',
      title: 'Update service',
      description:
        "Renames a service, changes a ready-made web app's address, changes its size (and Redis mode; the containers restart with the new limits, data is kept; see service_create for the sizes), or opens/closes a database port to the internet (admins; closed by default, open only if the user asks).",
      input: {
        type: 'object',
        properties: {
          service: serviceArg,
          name: { type: 'string' },
          domain: { type: 'string' },
          size: { type: 'string', enum: ['small', 'medium', 'large', 'unlimited'] },
          mode: {
            type: 'string',
            enum: ['data', 'cache'],
            description: 'Redis only (with size; default: keep the current mode).',
          },
          cpus: {
            type: ['number', 'null'],
            description: 'CPU limit in cores for each container (e.g. 0.5, 1); null = none. The containers restart.',
          },
          public_port: { type: 'boolean' },
        },
        required: ['service'],
      },
      limited: 'service',
      run: async (a, ctx) => {
        let s = S.serviceForUser(ctx.user, need(a, 'service'));
        if (a.name !== undefined || a.domain !== undefined)
          s = await S.updateService(ctx.user, s, { name: a.name, domain: a.domain });
        if (a.size !== undefined || a.mode !== undefined || a.cpus !== undefined) {
          const cur = a.size === undefined ? await S.sizeOf(s) : null;
          if (cur && !cur.size) throw new HttpError(400, 'MCP_SERVICE_SIZE_REQUIRED');
          await S.setSize(ctx.user, s, {
            size: a.size ?? cur!.size,
            mode: a.mode,
            ...(a.cpus !== undefined ? { cpus: a.cpus } : {}),
          });
          await S.waitForService(s.slug);
          s = S.getService(s.slug)!;
        }
        if (a.public_port !== undefined) {
          if (ctx.user.role !== 'admin') throw new HttpError(403, 'MCP_SERVICE_PORTS_ADMIN_ONLY');
          await S.setPublic(ctx.user, s, a.public_port === true);
        }
        return serviceInfo(S.getService(s.slug)!);
      },
    },
    {
      name: 'service_delete',
      title: 'Delete service',
      description:
        'Deletes a service and its data (a final backup first if backups are set up). Refused while apps are linked to it. Ask the user first.',
      input: {
        type: 'object',
        properties: { service: serviceArg, confirm: confirmArg('service') },
        required: ['service', 'confirm'],
      },
      destructive: true,
      run: async (a, ctx) => {
        const s = S.serviceForUser(ctx.user, need(a, 'service'));
        await S.deleteService(ctx.user, s, a.confirm);
        await S.waitForService(s.slug);
        return { deleted: !S.getService(s.slug) };
      },
    },
    {
      name: 'service_backup',
      title: 'Back up service',
      description:
        'Takes an encrypted backup of a service now, or lists its backups. Restoring needs the private key (panel).',
      input: {
        type: 'object',
        properties: { service: serviceArg, action: { type: 'string', enum: ['run', 'list'] } },
        required: ['service', 'action'],
      },
      readOnlyOk: true,
      limited: 'service',
      run: async (a, ctx) => {
        const s = S.serviceForUser(ctx.user, need(a, 'service'));
        if (need(a, 'action') === 'list') return S.serviceBackupHistory(s.slug, 20);
        if (ctx.readOnly) throw new HttpError(403, 'TOKEN_READ_ONLY');
        return S.backupService(s.slug, 'manual', ctx.user.id);
      },
    },
  ];
}

export function hangarTools(): Tool[] {
  return [
    {
      name: 'hangar_failover',
      title: 'Failover of the panel',
      description:
        'Failover (optional) for Hangar itself: the panel, its API and this MCP server have a ready copy on a second server, which starts them by itself within about two and a half minutes when the main server is lost, at the same address; never on both at once. The registry is copied every few seconds. Apps, services and projects have their own (app_failover, service_failover, supabase_failover). The two servers are paired in the panel (Settings → Servers). While the panel runs on the other server, Hangar cannot be updated and no server can be added. Actions: status, protect {way_back?} (also changes way_back), unprotect, switch (moves it to the other server now, also the way back: this connection drops and works again after a few seconds). Admin only.',
      input: { type: 'object', properties: { ...failoverArgs }, required: ['action'] },
      admin: true,
      readOnlyOk: true,
      run: async (a, ctx) => failoverTool((await import('../servers/failover.ts')).panel(), a, ctx),
    },
    {
      name: 'hangar_status',
      title: 'Hangar overview',
      description:
        'What is on this Hangar (one or more servers): Supabase projects, apps, services (each with its server), the servers and their load, the default domain for new addresses, whether backups are set up. Start here.',
      input: { type: 'object', properties: {} },
      read: true,
      limited: 'any',
      run: async (_a, ctx) => {
        const q = await quotaView(ctx.user.id);
        // Load of every connected server (admins only), keyed by server id (0 = main).
        const loads = new Map(
          (isAdmin(ctx.user) ? await nodes.onEveryServer('GET', '/system/host', undefined, 8_000) : []).map((x) => [
            x.server ?? 0,
            x.r,
          ]),
        );
        const limited = !!ctx.user.scope;
        const projects = listProjects(ctx.user);
        const apps = listApps(ctx.user);
        const services = S.listServices(ctx.user);
        // A limited token sees only the servers its things are on.
        const on = new Set([...projects, ...apps, ...services].map((x) => x.server_id ?? 0));
        const seen = (id: number) => !limited || on.has(id);
        const mainServer = nodes.mainName() || 'main';
        const hv = maint.hangarInfo();
        return {
          panel: config.panelUrl,
          // Hangar's own version; admins also see the update channel and a pending update (from the last daily check).
          hangar: {
            version: hv.version,
            commit: hv.commit,
            ...(ctx.user.role === 'admin'
              ? {
                  update_channel: hv.channel === 'stable' ? 'stable (release tags)' : 'main (newest commit)',
                  update_available: hv.available
                    ? {
                        version: hv.available.version,
                        commit: hv.available.commit.slice(0, 7),
                        release: hv.available.tag,
                      }
                    : null,
                  checked_at: hv.checkedAt,
                }
              : {}),
          },
          default_domain: config.domainSuffix || null,
          new_address_example: config.domainSuffix
            ? `<name>.${config.domainSuffix}`
            : 'a domain whose DNS points at the server that serves it',
          backups: (await backupStatus()).configured ? 'on' : 'not set up',
          // What this user may still create (quotas.ts); admins and users without a quota: unlimited.
          ...(limited
            ? {
                limited_token:
                  'This token reaches only what is listed here. It cannot create, delete, copy or move projects, apps and services.',
              }
            : { quota: ctx.user.role === 'admin' || q.unlimited ? 'unlimited' : quotaForAi(q) }),
          supabase_projects: projects.map((p) => ({
            slug: p.slug,
            status: p.status,
            domain: p.domain,
            server: nodes.serverName(p.server_id) ?? mainServer,
            group: groupRef(p)?.slug ?? null,
          })),
          apps: apps.map((x) => ({
            slug: x.slug,
            status: x.status,
            domain: x.domain,
            supabase_project: x.supabase_project,
            server: nodes.serverName(x.server_id) ?? mainServer,
            group: groupRef(x)?.slug ?? null,
          })),
          services: services.map((s) => ({
            slug: s.slug,
            type: s.template,
            status: s.status,
            server: nodes.serverName(s.server_id) ?? mainServer,
            group: groupRef(s)?.slug ?? null,
          })),
          // Products made of several resources (hangar_groups); a resource's "group" is one of these slugs.
          groups: limited
            ? []
            : listGroups(ctx.user).map((g) => ({ slug: g.slug, name: g.name, members: g.members.length })),
          // More servers joined to this Hangar (optional): pass "server" to app_create / service_create.
          servers: [
            ...(seen(0)
              ? [
                  {
                    name: mainServer,
                    online: true,
                    note: 'the server the panel runs on (default for new things)',
                    load: loads.get(0) ?? null,
                  },
                ]
              : []),
            ...nodes
              .listServers()
              .filter((s) => seen(s.id))
              .map((s) => ({
                name: s.name,
                online: s.online,
                arch: s.info.arch ?? null,
                cpus: s.info.cpus ?? null,
                memory_gb: s.info.memTotal ? Math.round(s.info.memTotal / 1e8) / 10 : null,
                load: loads.get(s.id) ?? null,
              })),
          ],
        };
      },
    },
    {
      name: 'hangar_check_domain',
      title: 'Check a domain',
      description:
        'Whether an address already points at the server that will serve it (DNS, directly or through Cloudflare), and if not, the exact DNS record to add. Also tells if Hangar will add it itself via Cloudflare.',
      input: {
        type: 'object',
        properties: {
          domain: { type: 'string' },
          server: { type: 'string', description: 'Optional: the server that will serve it (default the main one).' },
        },
        required: ['domain'],
      },
      read: true,
      limited: 'any',
      run: async (a, ctx) => {
        // A limited token learns nothing about servers its things are not on.
        if (ctx.user.scope && str(a.server)) {
          const mine = [...listProjects(ctx.user), ...listApps(ctx.user), ...S.listServices(ctx.user)];
          const names = new Set(mine.map((x) => nodes.serverName(x.server_id) ?? (nodes.mainName() || 'main')));
          if (!names.has(str(a.server).toLowerCase()))
            throw new HttpError(400, 'SERVER_UNKNOWN', { server: str(a.server), servers: [...names].join(', ') });
        }
        return checkDns(need(a, 'domain'), a.server);
      },
    },
    {
      name: 'hangar_check_url',
      title: 'Open a URL from the main server',
      description:
        'Fetches a URL from the main Hangar server (the one the panel runs on), over the internet as a visitor would, and returns status, time, headers and the start of the body. Use it to check that a deployed app or API really works, on any server. Only public addresses (not this server, private networks or cloud metadata). POST needs a token that is not read-only.',
      input: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          method: { type: 'string', enum: ['GET', 'HEAD', 'POST'] },
          body: { type: 'string' },
        },
        required: ['url'],
      },
      read: true,
      limited: 'any',
      run: async (a, ctx) => {
        const url = need(a, 'url');
        const method = (str(a.method) || 'GET').toUpperCase();
        if (!['GET', 'HEAD', 'POST'].includes(method)) throw new HttpError(400, 'MCP_CHECK_URL_METHOD_INVALID');
        // A read-only token only reads: no POST (with a body) to other sites from this server.
        if (method === 'POST' && ctx.readOnly) throw new HttpError(403, 'MCP_CHECK_URL_POST_READ_ONLY');
        if (method !== 'POST' && a.body !== undefined && a.body !== '')
          throw new HttpError(400, 'MCP_CHECK_URL_BODY_WITHOUT_POST');
        const t = Date.now();
        try {
          // Every hop (up to 5 redirects) is checked again and connects to the checked address.
          const {
            res,
            url: finalUrl,
            truncated,
          } = await guardedFetch(url, {
            method,
            body: method === 'POST' ? String(a.body ?? '') : undefined,
            headers: { 'user-agent': 'Hangar-Check/1' },
            timeoutMs: 20_000,
            maxRedirects: 5,
            maxBytes: 1_000_000,
          });
          const text = await res.text();
          return {
            status: res.status,
            ms: Date.now() - t,
            final_url: finalUrl,
            content_type: res.headers.get('content-type'),
            body_start: text.slice(0, 3000),
            body_length: text.length,
            ...(truncated ? { body_truncated: true } : {}),
          };
        } catch (e) {
          if (e instanceof BlockedUrlError) throw new HttpError(400, 'MCP_CHECK_URL_BLOCKED', { detail: e.message });
          return {
            error: ((e as Error & { cause?: { code?: string } }).cause?.code ?? (e as Error).message).slice(0, 200),
            ms: Date.now() - t,
          };
        }
      },
    },
    {
      name: 'hangar_uptime',
      title: 'Uptime monitors',
      description:
        'Lists, adds or removes uptime monitors (checked every minute from every server; notifications after two failures). New monitors are private; public: true puts one on the public status page /status.',
      input: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'add', 'remove'] },
          url: { type: 'string' },
          name: { type: 'string' },
          id: { type: 'integer' },
          public: { type: 'boolean' },
        },
        required: ['action'],
      },
      admin: true,
      run: async (a, ctx) => {
        const act = need(a, 'action');
        if (act === 'add') uptime.createMonitor(ctx.user, { url: a.url, name: a.name, public: a.public });
        if (act === 'remove') uptime.deleteMonitor(ctx.user, Number(a.id));
        return uptime.listMonitors().map((m) => ({
          id: m.id,
          name: m.name,
          url: m.url,
          state: m.state,
          last_ms: m.last_ms,
          last_error: m.last_error || undefined,
          public: !!m.public,
        }));
      },
    },
    {
      name: 'hangar_notifications',
      title: 'Notification channels (admin)',
      description:
        'Admin only. Where Hangar sends alerts: channels (telegram, email, discord, slack, ntfy, webhook), each with the event categories it receives, its on/off state and the last delivery (last_ok_at, last_error). Actions: list (channels and the event categories), test {channel: id or name} (sends a test message to that channel; without channel: to every enabled channel). Channels are added and edited in the panel (Settings → Notifications); secrets are never returned.',
      input: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'test'] },
          channel: { type: ['integer', 'string'], description: 'Channel id or name (for test).' },
        },
        required: ['action'],
      },
      admin: true,
      readOnlyOk: true,
      run: async (a, ctx) => {
        const N = await import('../monitoring/notify.ts');
        const act = need(a, 'action');
        const view = () => {
          const s = N.publicSettings();
          return {
            channels: s.channels.map((c) => ({
              id: c.id,
              type: c.type,
              name: c.name,
              enabled: c.enabled,
              target: c.target,
              events: c.events,
              last_ok_at: c.lastOkAt,
              last_error: c.lastError ?? undefined,
            })),
            events: s.events.map((e) => ({ key: e.key, label: e.label, group: e.group })),
          };
        };
        if (act === 'list') return view();
        if (act !== 'test') throw new HttpError(400, 'UNKNOWN_ACTION');
        if (ctx.readOnly) throw new HttpError(403, 'TOKEN_READ_ONLY');
        const all = N.channels();
        const want = a.channel === undefined || a.channel === null || a.channel === '' ? null : String(a.channel);
        const list =
          want === null
            ? all.filter((c) => c.enabled)
            : all.filter((c) => String(c.id) === want || c.name.toLowerCase() === want.toLowerCase());
        if (!list.length)
          throw new HttpError(404, want === null ? 'NOTIFY_NO_ENABLED_CHANNEL' : 'NOTIFY_CHANNEL_NOT_FOUND');
        const results = [];
        for (const c of list) {
          try {
            await N.testChannel(ctx.user, c.id);
            results.push({ id: c.id, name: c.name, ok: true });
          } catch (e) {
            results.push({ id: c.id, name: c.name, ok: false, error: (e as Error).message });
          }
        }
        return { results };
      },
    },
    {
      name: 'hangar_restore_drill',
      title: 'Restore drill (admin)',
      description: `Admin only. The restore drill opens the newest backup of everything (the Hangar registry, every Supabase project, every service, the persistent folders of apps) in throwaway containers on the server it belongs to, compares it with the live data, checks that every app can be deployed again from the registry backup, removes everything and estimates the total recovery time per server. Nothing live is touched. Actions: report (default: the last report, a running drill's progress, the history; report_id for an older report), start (only with the backup key the admin keeps on the server for the weekly verification; without it the user starts the drill in the panel, Settings → Backups, and pastes the key there: never ask for the private key), cancel. A drill can take long: poll report. Runbook: ${config.runbookUrl}`,
      input: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['report', 'start', 'cancel'] },
          report_id: { type: 'string', description: 'An older report (id from history), for action report.' },
        },
      },
      admin: true,
      readOnlyOk: true,
      run: async (a, ctx) => {
        const D = await import('../backups/drill.ts');
        const act = str(a.action) || 'report';
        if (act === 'report') {
          if (!str(a.report_id)) return D.drillView();
          const r = D.drillReport(str(a.report_id));
          if (!r) throw new HttpError(404, 'DRILL_REPORT_NOT_FOUND');
          return { report: r };
        }
        if (ctx.readOnly) throw new HttpError(403, 'TOKEN_READ_ONLY');
        if (act === 'cancel') return D.cancelDrill(ctx.user);
        if (act !== 'start') throw new HttpError(400, 'UNKNOWN_ACTION');
        const { storedIdentity } = await import('../backups/verify.ts');
        if (storedIdentity() === null) throw new HttpError(400, 'MCP_DRILL_KEY_NOT_STORED');
        return D.startDrill(ctx.user, {}, 'mcp');
      },
    },
    {
      name: 'hangar_user_quota',
      title: 'User quotas (admin)',
      description:
        'Admin only. Quotas of members sharing this Hangar: how many Supabase projects, apps and services they may have, total memory of their running resources (MB), CPU per resource and in total (cores), a soft disk limit (GB; over it no new resources or deploys, not a hard limit), allowed servers and domain suffixes. Actions: list (every member with quota and usage), get {user}, set {user, quota} (quota: {preset: small|medium|large, projects, apps, services, memoryMb, cpuMax, cpuTotal, diskGb, servers: ["main", "<server>"] or null = all, domains: ["*.friends.example.com"] or null = any, defaultDomain: true = <slug>.<default domain> allowed}; null fields = unlimited; quota null = no quota), defaults (get), set_defaults {quota} (for new members). Ask the user before changing a quota.',
      input: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'set', 'defaults', 'set_defaults'] },
          user: { type: 'string', description: 'E-mail of the member.' },
          quota: {
            type: ['object', 'null'],
            description: 'See the description; omitted fields of a preset come from the preset.',
          },
        },
        required: ['action'],
      },
      admin: true,
      readOnlyOk: true,
      run: async (a, ctx) => {
        const Q = await import('../users/quotas.ts');
        const { db } = await import('../lib/db.ts');
        const act = need(a, 'action');
        const member = () => {
          const u = db.prepare('SELECT id, email, role FROM users WHERE email = ?').get(need(a, 'user')) as
            { id: number; email: string; role: string } | undefined;
          if (!u) throw new HttpError(404, 'USER_NOT_FOUND');
          return u;
        };
        const view = async (u: { id: number; email: string; role: string }) => {
          if (u.role === 'admin') return { email: u.email, role: 'admin', quota: 'unlimited (admin)' };
          const v = await Q.quotaView(u.id);
          return {
            email: u.email,
            role: 'member',
            quota: v.unlimited ? 'unlimited (no quota)' : { limits: v.quota, usage: quotaForAi(v) },
          };
        };
        if (act === 'list')
          return {
            members: await Promise.all(
              (
                db.prepare('SELECT id, email, role FROM users ORDER BY id').all() as {
                  id: number;
                  email: string;
                  role: string;
                }[]
              ).map(view),
            ),
          };
        if (act === 'get') return view(member());
        if (act === 'defaults') return { defaults: Q.quotaDefaults() ?? 'none: new members are unlimited' };
        if (ctx.readOnly) throw new HttpError(403, 'TOKEN_READ_ONLY');
        if (act === 'set') {
          const u = member();
          Q.setQuota(ctx.user, u.id, a.quota ?? null);
          return view(u);
        }
        if (act === 'set_defaults')
          return { defaults: Q.setQuotaDefaults(ctx.user, a.quota ?? null) ?? 'none: new members are unlimited' };
        throw new HttpError(400, 'UNKNOWN_ACTION');
      },
    },
    {
      name: 'hangar_moved_originals',
      title: 'Originals kept by moves',
      description:
        'A move to another server never deletes the original: it stays on the old server, stopped ("Original kept on <server> (stopped)"), until an admin removes it or starts it again. Lists those originals (role "original"), and moved copies kept after "start the original again" (role "copy"), each with why it cannot be removed (removeBlockers) or started again (startBlockers) right now. Admin only.',
      input: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['app', 'service', 'project'] },
          slug: { type: 'string', description: 'Only this resource.' },
        },
      },
      read: true,
      admin: true,
      run: async (a) => {
        const kind = ['app', 'service', 'project'].includes(str(a.kind))
          ? (str(a.kind) as 'app' | 'service' | 'project')
          : undefined;
        return { kept: (await import('../servers/move.ts')).keptCopies({ kind, slug: str(a.slug) || undefined }) };
      },
    },
    {
      name: 'hangar_moved_original_manage',
      title: 'Remove or restart a kept original',
      description:
        'For a copy hangar_moved_originals lists (move_id). action "remove" deletes it on its server (refused while anything still depends on it; this cannot be undone); give the role and server_id (serverId) the list shows for that copy: if the move keeps a different copy by then (after "start_again"), it is refused. action "start_again" (an original only), when a move turned out wrong: the moved copy stops and is kept, Hangar points at the original again and starts it; anything written to the moved copy since the move stays only in that copy. Ask the user first. Admin only.',
      input: {
        type: 'object',
        properties: {
          move_id: { type: 'string', description: 'The id from hangar_moved_originals.' },
          action: { type: 'string', enum: ['remove', 'start_again'] },
          role: {
            type: 'string',
            enum: ['original', 'copy'],
            description: 'For "remove": the role hangar_moved_originals lists for the copy to remove.',
          },
          server_id: {
            type: ['integer', 'null'],
            description: 'For "remove": the serverId hangar_moved_originals lists for it (null: the main server).',
          },
          confirm: confirmArg('resource'),
        },
        required: ['move_id', 'action', 'confirm'],
      },
      admin: true,
      destructive: true,
      run: async (a, ctx) => {
        const m = await import('../servers/move.ts');
        const id = need(a, 'move_id');
        if (a.action === 'remove')
          return m.removeKept(ctx.user, id, str(a.confirm), { role: a.role, server: a.server_id });
        if (a.action === 'start_again') return m.startOriginal(ctx.user, id, str(a.confirm));
        throw new HttpError(400, 'UNKNOWN_ACTION');
      },
    },
  ];
}
