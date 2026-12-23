// Project registry operations on top of the agent.

import { agent } from '../lib/agent.ts';
import { config } from '../lib/config.ts';
import { portsInRows, pruneReservations, releasePort, reservePort } from '../servers/port-reservations.ts';
import { HttpError } from '../lib/errors.ts';
import { audit, db, type Project, type User } from '../lib/db.ts';
import * as quota from '../users/quotas.ts';
import { mayAccess } from '../users/scope.ts';
import { log } from '../../../agent/src/lib/log.ts';
import { DOMAIN_RE, SLUG_RE } from '../../../agent/src/lib/patterns.ts';
import { getProject, jobs, busy, publicUrl, setStatus } from './project.ts';
import { domainTaken } from './project-domains.ts';
import { syncProxy } from '../domains/proxy-sites.ts';
export { getProject, publicUrl, PRIMARY_DOMAIN_TEXT, setStatus } from './project.ts';
export {
  type ProxySite,
  type ProxySync,
  syncProxy,
  heldDomains,
  confirmWithdrawn,
  type ProxyState,
  proxyStatus,
} from '../domains/proxy-sites.ts';
export {
  SETTINGS_KEYS,
  WRITE_ONLY,
  smtpAccountChanged,
  settingValues,
  readSettings,
  splitList,
  writeSettings,
  type MailTemplate,
  readMailTemplates,
  writeMailTemplates,
} from './settings.ts';
export {
  domainTaken,
  checkDomain,
  extraDomains,
  addDomain,
  removeDomain,
  setPrimaryDomain,
} from './project-domains.ts';
export { SLUG_RE };
export { HttpError } from '../lib/errors.ts';

const RESERVED_SLUGS = new Set(['new', 'api', 'admin', 'settings', 'users', 'setup', 'login']);

export function canAccess(user: User, p: Project) {
  return mayAccess(user, 'project', p);
}

export function projectForUser(user: User, slug: string): Project {
  const p = getProject(slug);
  if (!p || !canAccess(user, p)) throw new HttpError(404, 'PROJECT_NOT_FOUND');
  return p;
}

export function projectByDomain(host: string): Project | undefined {
  const domain = host.toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  return db
    .prepare(
      `SELECT * FROM projects WHERE domain = ?1
       OR id = (SELECT project_id FROM project_domains WHERE domain = ?1)`,
    )
    .get(domain) as Project | undefined;
}

export function listProjects(user: User): (Project & { owner_email: string | null })[] {
  const sql = `SELECT p.*, u.email AS owner_email FROM projects p LEFT JOIN users u ON u.id = p.owner_id`;
  const all = db.prepare(`${sql} ORDER BY p.created_at`).all() as (Project & { owner_email: string | null })[];
  return all.filter((p) => canAccess(user, p));
}

/** Where the project's API gateway listens on its server: what a proxy of your own forwards to. */
export const localAddress = (p: Pick<Project, 'gw_port'>) => `127.0.0.1:${p.gw_port}`;

/**
 * How the panel shows a status text. The texts are English sentences, stored
 * once (i18n.ts); the panel gets this tone instead of matching their words:
 * 'warn' when a running resource reports a warning or a failed job (a move
 * or an upgrade that failed and left it as it was, a move that finished
 * with something left to sort out, a service started with warnings), else
 * 'info'.
 */
export const statusTone = (message: string | null | undefined): 'warn' | 'info' =>
  message && /^Warning: |^Moved .*, but |\bfailed\b|\bincomplete\b/i.test(message) ? 'warn' : 'info';

// A port is reserved in the registry before the agent is asked whether it
// is free (port-reservations.ts): concurrent creations, also from a CLI
// process, never get the same one.
export async function allocatePort(alsoTaken: number[] = [], server: number | null = null): Promise<number> {
  pruneReservations(db);
  const used = new Set([...portsInRows(db), ...alsoTaken]);
  for (let port = config.portMin; port <= config.portMax; port++) {
    if (used.has(port) || !reservePort(db, port)) continue;
    let free = false;
    try {
      ({ free } = await (
        await import('../servers/nodes.ts')
      ).agentOn<{ free: boolean }>(server, 'GET', `/ports/${port}`));
    } finally {
      if (!free) releasePort(db, port);
    }
    if (free) return port;
  }
  throw new HttpError(409, 'PORTS_EXHAUSTED');
}

export function validateNew(input: { name?: unknown; slug?: unknown; domain?: unknown }) {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const slug = typeof input.slug === 'string' ? input.slug.trim().toLowerCase() : '';
  let domain = typeof input.domain === 'string' ? input.domain.trim().toLowerCase().replace(/\.$/, '') : '';
  if (!name || name.length > 60) throw new HttpError(400, 'PROJECT_NAME_LENGTH');
  if (!SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) throw new HttpError(400, 'SLUG_INVALID');
  if (!domain && config.domainSuffix) domain = `${slug}.${config.domainSuffix}`;
  if (domain && !domain.includes('.') && config.domainSuffix) domain = `${domain}.${config.domainSuffix}`;
  if (config.proxyMode !== 'none' && !domain) throw new HttpError(400, 'DOMAIN_REQUIRED');
  if (domain && !DOMAIN_RE.test(domain)) throw new HttpError(400, 'DOMAIN_INVALID');
  if (domain === config.panelHost) throw new HttpError(400, 'DOMAIN_USED_BY_PANEL');
  if (domain && config.domainBlocklist.has(domain)) throw new HttpError(400, 'DOMAIN_HAS_OTHER_DNS_RECORD');
  if (slugTaken(slug)) throw new HttpError(409, 'SLUG_TAKEN');
  if (domain && domainTaken(domain)) throw new HttpError(409, 'PROJECT_DOMAIN_TAKEN');
  return { name, slug, domain: domain || null };
}

export function trackJob(slug: string, job: Promise<void>) {
  const safe = job.catch((e) => log.error('projects', `job ${slug}: ${(e as Error).message}`));
  jobs.set(slug, safe);
  safe.finally(() => {
    if (jobs.get(slug) === safe) jobs.delete(slug);
  });
}

// ---- components ----
export const COMPONENTS = ['auth', 'rest', 'storage', 'imgproxy', 'realtime'] as const;

export type Components = Record<(typeof COMPONENTS)[number], boolean>;

export const DEFAULT_COMPONENTS: Components = {
  auth: true,
  rest: true,
  storage: true,
  imgproxy: false,
  realtime: false,
};

const LEGACY_COMPONENTS: Components = { auth: true, rest: true, storage: true, imgproxy: false, realtime: true };

/** What a project runs (as last set through Hangar). */
export function componentsOf(p: Pick<Project, 'components'>): Components {
  if (!p.components) return { ...LEGACY_COMPONENTS };
  try {
    return { ...DEFAULT_COMPONENTS, ...(JSON.parse(p.components) as Partial<Components>) };
  } catch {
    return { ...LEGACY_COMPONENTS };
  }
}

/** A choice from input: known names, booleans only; imgproxy needs storage. */
export function parseComponents(input: unknown, base: Components = DEFAULT_COMPONENTS): Components {
  const out = { ...base };
  // Some AI clients send an object argument as JSON text.
  if (typeof input === 'string' && input.trim().startsWith('{')) {
    try {
      input = JSON.parse(input);
    } catch {
      throw new HttpError(400, 'PROJECT_COMPONENTS_INVALID');
    }
  }
  if (input && typeof input === 'object')
    for (const k of COMPONENTS) {
      const v = (input as Record<string, unknown>)[k];
      if (v !== undefined && typeof v !== 'boolean')
        throw new HttpError(400, 'PROJECT_COMPONENT_NOT_BOOLEAN', { component: k });
      if (typeof v === 'boolean') out[k] = v;
    }
  if (!out.storage) out.imgproxy = false;
  return out;
}

export async function setComponents(user: User, p: Project, input: unknown) {
  // Recreating its containers starts them: not while it moves.
  if (busy(p.slug)) throw new HttpError(409, 'PROJECT_BUSY');
  const want = parseComponents(input, componentsOf(p));
  // More components, more memory (the owner's quota).
  if (p.status !== 'stopped')
    await quota.enforce(user, p.owner_id, {
      kind: 'project',
      slug: p.slug,
      memMb: await quota.projectEstimateMb(JSON.stringify(want)),
    });
  const r = await agent<Components & { functions: boolean }>('PUT', `/projects/${p.slug}/features`, want, 10 * 60_000);
  const now: Components = Object.fromEntries(COMPONENTS.map((k) => [k, !!r[k]])) as Components;
  db.prepare('UPDATE projects SET components = ? WHERE id = ?').run(JSON.stringify(now), p.id);
  audit(user.id, 'project.components', p.slug, COMPONENTS.filter((k) => now[k]).join(',') || 'database only');
  return { ...r, ...now };
}

export async function createProject(
  user: User,
  input: {
    name?: unknown;
    slug?: unknown;
    domain?: unknown;
    server?: unknown;
    realtime?: unknown;
    components?: unknown;
    cpus?: unknown;
  },
) {
  const v = validateNew(input);
  const server = quota.serverFor(user.id, input.server);
  const components = parseComponents(input.components, { ...DEFAULT_COMPONENTS, realtime: input.realtime === true });
  const { cpus } = await quota.enforce(user, user.id, {
    kind: 'project',
    slug: v.slug,
    isNew: true,
    server,
    memMb: await quota.projectEstimateMb(JSON.stringify(components)),
    cpus: input.cpus === undefined ? undefined : quota.parseCpus(input.cpus),
    domains: [v.domain],
    disk: true,
  });
  const port = await allocatePort([], server);
  const res = db
    .prepare(
      `INSERT INTO projects (slug, name, domain, gw_port, owner_id, status, server_id, components, cpus) VALUES (?, ?, ?, ?, ?, 'creating', ?, ?, ?)`,
    )
    .run(v.slug, v.name, v.domain, port, user.id, server, JSON.stringify(components), cpus ?? null);
  const id = Number(res.lastInsertRowid);
  audit(user.id, 'project.create', v.slug, v.domain ?? '');
  const job = (async () => {
    try {
      // The CPU cap only when set (older agents do not know it).
      await agent('POST', `/projects/${v.slug}`, {
        gwPort: port,
        publicUrl: publicUrl({ domain: v.domain, gw_port: port }),
        components,
        ...(cpus ? { cpus: String(cpus) } : {}),
      });
      setStatus(id, 'running');
      import('../monitoring/uptime.ts').then((u) => u.autoWatch(`project:${v.slug}`)).catch(() => {});
      // Shared SMTP (Ayarlar → E-posta), when it is set to apply to new projects.
      const { applyToNewProject } = await import('./smtp.ts');
      await applyToNewProject(user, getProject(v.slug)!);
      await syncProxy().catch((e) => log.error('projects', `proxy sync failed: ${e.message}`));
    } catch (e) {
      setStatus(id, 'error', (e as Error).message);
    }
  })();
  jobs.set(v.slug, job);
  job.finally(() => jobs.delete(v.slug));
  return getProject(v.slug)!;
}

// A copy of a project on this server (data, files, functions, settings;
// new keys).
export async function cloneProject(
  user: User,
  src: Project,
  input: { name?: unknown; slug?: unknown; domain?: unknown },
) {
  if (busy(src.slug)) throw new HttpError(409, 'PROJECT_CLONE_SOURCE_BUSY');
  if (!['running', 'stopped'].includes(src.status)) throw new HttpError(409, 'PROJECT_CLONE_SOURCE_STATE');
  const v = validateNew(input);
  // The copy is made next to the original, on the same server.
  const { cpus } = await quota.enforce(user, user.id, {
    kind: 'project',
    slug: v.slug,
    isNew: true,
    server: src.server_id ?? null,
    memMb: await quota.projectEstimateMb(src.components),
    domains: [v.domain],
    disk: true,
  });
  const port = await allocatePort([], src.server_id ?? null);
  const id = Number(
    db
      .prepare(
        `INSERT INTO projects (slug, name, domain, gw_port, owner_id, status, status_message, server_id, components, cpus) VALUES (?, ?, ?, ?, ?, 'creating', ?, ?, ?, ?)`,
      )
      .run(
        v.slug,
        v.name,
        v.domain,
        port,
        user.id,
        `Copying ${src.name}…`,
        src.server_id ?? null,
        src.components,
        cpus ?? null,
      ).lastInsertRowid,
  );
  audit(user.id, 'project.clone', v.slug, src.slug);
  trackJob(
    v.slug,
    (async () => {
      try {
        const r = await agent<{ report: string[] }>(
          'POST',
          `/projects/${src.slug}/clone`,
          {
            target: v.slug,
            gwPort: port,
            publicUrl: publicUrl({ domain: v.domain, gw_port: port }),
            ...(cpus ? { cpus: String(cpus) } : {}),
          },
          6 * 3600_000,
        );
        setStatus(id, 'running', `Copied from ${src.name}: ${r.report.join('; ')}`);
        import('../monitoring/uptime.ts').then((u) => u.autoWatch(`project:${v.slug}`)).catch(() => {});
        await syncProxy().catch((e) => log.error('projects', `proxy sync failed: ${e.message}`));
      } catch (e) {
        setStatus(id, 'error', `Copy failed: ${(e as Error).message}`);
      }
    })(),
  );
  return getProject(v.slug)!;
}

// Memory per service and a CPU cap (admins). A member's project keeps its
// CPU cap within the owner's quota.
export async function setLimits(user: User, p: Project, input: { memory?: unknown; cpus?: unknown }) {
  if (busy(p.slug)) throw new HttpError(409, 'PROJECT_BUSY');
  const cpus = input.cpus === undefined ? undefined : quota.parseCpus(input.cpus);
  if (cpus !== undefined) await quota.enforce(user, p.owner_id, { kind: 'project', slug: p.slug, cpus });
  const r = await agent(
    'PUT',
    `/projects/${p.slug}/limits`,
    { memory: input.memory, ...(cpus !== undefined ? { cpus: cpus === null ? '' : String(cpus) } : {}) },
    15 * 60_000,
  );
  if (cpus !== undefined) db.prepare('UPDATE projects SET cpus = ? WHERE id = ?').run(cpus, p.id);
  audit(user.id, 'project.limits', p.slug, JSON.stringify({ memory: input.memory, cpus: input.cpus }).slice(0, 300));
  return r;
}

export async function projectAction(user: User, p: Project, act: string) {
  if (!['start', 'stop', 'restart'].includes(act)) throw new HttpError(400, 'UNKNOWN_ACTION');
  if (busy(p.slug)) throw new HttpError(409, 'PROJECT_BUSY');
  // Only the guards stop its database and start it again.
  (await import('../servers/failover.ts')).projectNotProtected(p);
  // Starting a stopped project takes memory again (the owner's quota).
  if (act === 'start' && p.status === 'stopped')
    await quota.enforce(user, p.owner_id, {
      kind: 'project',
      slug: p.slug,
      memMb: await quota.projectEstimateMb(p.components),
      cpus: p.cpus ?? undefined,
    });
  audit(user.id, `project.${act}`, p.slug);
  setStatus(p.id, act === 'stop' ? 'stopping' : 'starting');
  const job = (async () => {
    try {
      await agent('POST', `/projects/${p.slug}/actions/${act}`);
      setStatus(p.id, act === 'stop' ? 'stopped' : 'running');
      // Started by hand: a recovery that was held is accepted as it is.
      if (act !== 'stop' && p.recovery_hold) {
        db.prepare('UPDATE projects SET recovery_hold = 0 WHERE id = ?').run(p.id);
        await syncProxy().catch((e) => log.error('projects', `proxy sync failed: ${e.message}`));
      }
    } catch (e) {
      setStatus(p.id, 'error', (e as Error).message);
    }
  })();
  jobs.set(p.slug, job);
  job.finally(() => jobs.delete(p.slug));
}

export async function deleteProject(user: User, p: Project, confirm: unknown, options: { skipBackup?: boolean } = {}) {
  if (confirm !== p.slug) throw new HttpError(400, 'CONFIRM_SLUG_MISMATCH');
  if (busy(p.slug)) throw new HttpError(409, 'PROJECT_BUSY');
  (await import('../servers/failover.ts')).projectNotProtected(p);
  audit(user.id, 'project.delete', p.slug, options.skipBackup ? 'without a last backup' : '');
  setStatus(p.id, 'deleting');
  const job = (async () => {
    try {
      const { projects } = await (
        await import('../servers/nodes.ts')
      ).agentOn<{ projects: string[] }>(p.server_id ?? null, 'GET', '/projects');
      // Last backup first (if backups are set up); no backup, no delete.
      if (projects.includes(p.slug) && !options.skipBackup) {
        const { backupProject, backupsConfigured } = await import('../backups/backups.ts');
        if (await backupsConfigured()) {
          const b = await backupProject(p.slug, 'before-delete', user.id);
          if (b.status !== 'ok')
            throw new Error(`The last backup failed, so the project was not deleted: ${b.message}`);
        }
      }
      // Without a last backup (asked for), WAL still waiting for
      // point-in-time recovery is not waited for either.
      if (projects.includes(p.slug))
        await agent('DELETE', `/projects/${p.slug}`, { confirm: p.slug, discardWal: !!options.skipBackup });
      db.prepare('DELETE FROM projects WHERE id = ?').run(p.id);
      // Its uptime monitors go with it (they would only report it down).
      db.prepare('DELETE FROM monitors WHERE target = ?').run(`project:${p.slug}`);
      await syncProxy().catch((e) => log.error('projects', `proxy sync failed: ${e.message}`));
    } catch (e) {
      setStatus(p.id, 'error', (e as Error).message);
    }
  })();
  jobs.set(p.slug, job);
  job.finally(() => jobs.delete(p.slug));
}

export function jobRunning(slug: string) {
  return busy(slug);
}

export async function waitForJob(slug: string) {
  await jobs.get(slug);
}

export function isBusy(slug: string) {
  return busy(slug);
}

const PUBLIC_KEYS = ['SUPABASE_PUBLISHABLE_KEY', 'ANON_KEY'];

const SECRET_KEYS = ['SUPABASE_SECRET_KEY', 'SERVICE_ROLE_KEY'];

export async function projectKeys(p: Project, includeSecret: boolean) {
  const keys = includeSecret ? [...PUBLIC_KEYS, ...SECRET_KEYS] : PUBLIC_KEYS;
  return agent<Record<string, string>>('POST', `/projects/${p.slug}/values`, { keys });
}

// Running state of every project, for the list page.
export async function liveStatus(): Promise<
  Record<string, { memBytes: number; cpu: number; services: Record<string, { memBytes: number }> }>
> {
  // Apps and services on joined servers report from there (keys are unique).
  const all = await (
    await import('../servers/nodes.ts')
  ).onEveryServer<Record<string, { memBytes: number; cpu: number; services: Record<string, { memBytes: number }> }>>(
    'GET',
    '/stats',
  );
  return Object.assign({}, ...all.map((x) => x.r));
}

// ---------------- domains ----------------

// Projects, apps and services share one namespace of short names. "ready" is
// kept free: the panel opens ready-made apps under /apps/ready/<slug>.
export function slugTaken(slug: string) {
  return (
    slug === 'ready' ||
    !!(
      db.prepare('SELECT 1 FROM projects WHERE slug = ?').get(slug) ??
      db.prepare('SELECT 1 FROM apps WHERE slug = ?').get(slug) ??
      db.prepare('SELECT 1 FROM services WHERE slug = ?').get(slug)
    )
  );
}
