// Sharing a server: per-member quotas.
//
// An admin sets a quota per member (Ayarlar → Kullanıcılar) and defaults that
// new members get. A member without a quota row is unlimited (as before
// quotas existed); admins are never limited.
//
// The quota belongs to the resource's OWNER: whoever changes a member's
// resource (the member, an admin, an AI token, a push deploy) stays inside
// that member's quota. Admins' own resources are never counted.
//
// What is limited: the number of Supabase projects, apps and services; total
// memory of the running resources (app memory limits + workers, service size
// presets, a Supabase project's estimate from its components); CPU per
// resource (cores; it becomes the default for new resources) and optionally
// in total; servers new resources may go to (and be moved to); domain names
// (suffix patterns and/or the default <slug>.<HANGAR_DOMAIN_SUFFIX> address);
// and a SOFT disk limit: Docker volumes have no portable hard quota, so disk
// use is measured every few minutes (agent /disk/usage) and only new
// creations and deploys are refused while a member is over it.

import { audit, db, kvGet, kvSet, type User } from './db.ts';
import { config } from './config.ts';
import { HttpError, QuotaError, type ErrorCode, type ErrorParams } from './errors.ts';
import { notify } from './notify.ts';
import * as nodes from './nodes.ts';

export type Quota = {
  projects: number | null; // null = unlimited
  apps: number | null;
  services: number | null;
  memoryMb: number | null; // total of the running resources
  cpuMax: number | null; // cores per resource (also the default for new ones)
  cpuTotal: number | null; // cores in total (running resources)
  diskGb: number | null; // soft: refuses new creations and deploys when over
  servers: number[] | null; // null = every server; 0 = the main one
  domains: string[] | null; // null = any; "*.friends.example.com" or "x.example.com"
  defaultDomain: boolean; // <slug>.<HANGAR_DOMAIN_SUFFIX> allowed (with a domain list)
  preset: 'small' | 'medium' | 'large' | 'custom';
};

type PresetId = 'small' | 'medium' | 'large';
type Sized = Pick<Quota, 'projects' | 'apps' | 'services' | 'memoryMb' | 'cpuMax' | 'cpuTotal' | 'diskGb'>;

// Fair starting points for a member (the admin can change any field). No CPU
// total: limits are caps, not reservations, and the counts above at the
// per-resource cap would not fit any small total.
export const PRESETS: Record<PresetId, Sized & { label: string }> = {
  small: { label: 'Küçük', projects: 1, apps: 2, services: 2, memoryMb: 1024, cpuMax: 1, cpuTotal: null, diskGb: 10 },
  medium: { label: 'Orta', projects: 2, apps: 5, services: 5, memoryMb: 4096, cpuMax: 2, cpuTotal: null, diskGb: 40 },
  large: {
    label: 'Büyük',
    projects: 5,
    apps: 10,
    services: 10,
    memoryMb: 8192,
    cpuMax: 4,
    cpuTotal: null,
    diskGb: 100,
  },
};

export const UNLIMITED: Quota = {
  projects: null,
  apps: null,
  services: null,
  memoryMb: null,
  cpuMax: null,
  cpuTotal: null,
  diskGb: null,
  servers: null,
  domains: null,
  defaultDomain: true,
  preset: 'custom',
};

export { QuotaError } from './errors.ts';

// ---------------- parsing ----------------

const DOMAIN_RE = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function count(v: unknown, code: ErrorCode, max: number): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > max) throw new HttpError(400, code, { max });
  return n;
}

/** CPU cores: 0.1-64, at most two decimals. null/'' = no limit. */
export function parseCpus(v: unknown, code: ErrorCode = 'CPUS_INVALID'): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).trim().replace(',', '.'));
  if (!Number.isFinite(n) || n < 0.1 || n > 64 || Math.round(n * 100) !== n * 100) throw new HttpError(400, code);
  return n;
}

function serverIds(v: unknown): number[] | null {
  if (v === null || v === undefined || v === 'all') return null;
  let list = v;
  if (typeof v === 'string') list = v.trim().startsWith('[') ? JSON.parse(v) : v.split(/[\s,]+/).filter(Boolean);
  if (!Array.isArray(list)) throw new HttpError(400, 'QUOTA_SERVERS_NOT_LIST');
  const out: number[] = [];
  const all = nodes.listServers();
  for (const x of list) {
    let id: number | undefined;
    if (
      x === 0 ||
      x === '0' ||
      x === 'main' ||
      x === 'ana' ||
      (typeof x === 'string' && nodes.mainName() && x.trim().toLowerCase() === nodes.mainName())
    )
      id = 0;
    else if (typeof x === 'number') id = all.find((s) => s.id === x)?.id;
    else if (typeof x === 'string') id = all.find((s) => s.name === x.trim().toLowerCase())?.id;
    if (id === undefined) throw new HttpError(400, 'QUOTA_SERVER_UNKNOWN', { server: String(x) });
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function domainPatterns(v: unknown): string[] | null {
  if (v === null || v === undefined) return null;
  let list = v;
  if (typeof v === 'string') list = v.trim().startsWith('[') ? JSON.parse(v) : v.split(/[\s,]+/).filter(Boolean);
  if (!Array.isArray(list)) throw new HttpError(400, 'QUOTA_DOMAINS_NOT_LIST');
  const out: string[] = [];
  for (const x of list) {
    const p = String(x).trim().toLowerCase().replace(/\.$/, '');
    if (!p) continue;
    const base = p.startsWith('*.') ? p.slice(2) : p;
    if (!DOMAIN_RE.test(base)) throw new HttpError(400, 'QUOTA_DOMAIN_PATTERN_INVALID', { pattern: p });
    if (!out.includes(p)) out.push(p);
  }
  if (out.length > 50) throw new HttpError(400, 'QUOTA_DOMAIN_PATTERNS_TOO_MANY', { max: 50 });
  return out;
}

/** A quota from input. `preset` fills the sized fields first; given fields win. */
export function parseQuota(input: unknown): Quota {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'QUOTA_INVALID');
  const i = input as Record<string, unknown>;
  const preset = typeof i.preset === 'string' && i.preset in PRESETS ? (i.preset as PresetId) : null;
  const base: Partial<Sized> = preset ? PRESETS[preset] : {};
  const pick = (k: keyof Sized) => (k in i ? i[k] : base[k]);
  const q: Quota = {
    projects: count(pick('projects'), 'QUOTA_PROJECTS_INVALID', 1000),
    apps: count(pick('apps'), 'QUOTA_APPS_INVALID', 1000),
    services: count(pick('services'), 'QUOTA_SERVICES_INVALID', 1000),
    memoryMb: count(pick('memoryMb'), 'QUOTA_MEMORY_INVALID', 4_194_304),
    cpuMax: parseCpus(pick('cpuMax'), 'QUOTA_CPU_MAX_INVALID'),
    cpuTotal: parseCpus(pick('cpuTotal'), 'QUOTA_CPU_TOTAL_INVALID'),
    diskGb: count(pick('diskGb'), 'QUOTA_DISK_INVALID', 1_000_000),
    servers: serverIds(i.servers),
    domains: domainPatterns(i.domains),
    defaultDomain: i.defaultDomain !== false,
    preset: 'custom',
  };
  if (q.memoryMb !== null && q.memoryMb < 64) throw new HttpError(400, 'QUOTA_MEMORY_TOO_LOW', { min: 64 });
  if (q.cpuMax !== null && q.cpuTotal !== null && q.cpuMax > q.cpuTotal)
    throw new HttpError(400, 'QUOTA_CPU_MAX_ABOVE_TOTAL');
  q.preset = presetOf(q);
  return q;
}

function presetOf(q: Quota): Quota['preset'] {
  for (const [id, p] of Object.entries(PRESETS) as [PresetId, Sized][])
    if (
      (['projects', 'apps', 'services', 'memoryMb', 'cpuMax', 'cpuTotal', 'diskGb'] as const).every(
        (k) => q[k] === p[k],
      )
    )
      return id;
  return 'custom';
}

// ---------------- storage ----------------

const isAdmin = (userId: number) =>
  (db.prepare('SELECT role FROM users WHERE id = ?').get(userId) as { role: string } | undefined)?.role === 'admin';

/** The member's quota; null = unlimited (admins, members without one, no owner). */
export function quotaOf(userId: number | null | undefined): Quota | null {
  if (!userId || isAdmin(userId)) return null;
  const row = db.prepare('SELECT quota FROM user_quotas WHERE user_id = ?').get(userId) as
    { quota: string } | undefined;
  if (!row) return null;
  try {
    return { ...UNLIMITED, ...(JSON.parse(row.quota) as Partial<Quota>) };
  } catch {
    return null;
  }
}

const userEmail = (id: number) =>
  (db.prepare('SELECT email FROM users WHERE id = ?').get(id) as { email: string } | undefined)?.email ?? `#${id}`;

function describe(q: Quota | null) {
  if (!q) return 'sınırsız';
  const parts = [
    q.preset !== 'custom' ? PRESETS[q.preset].label : 'özel',
    `proje ${q.projects ?? '∞'}`,
    `uygulama ${q.apps ?? '∞'}`,
    `servis ${q.services ?? '∞'}`,
    `bellek ${q.memoryMb === null ? '∞' : fmtMb(q.memoryMb)}`,
    `CPU ${q.cpuMax ?? '∞'}/${q.cpuTotal ?? '∞'}`,
    `disk ${q.diskGb ?? '∞'} GB`,
    `sunucular ${q.servers ? q.servers.map(serverLabel).join(',') || '-' : 'hepsi'}`,
    `alan adları ${q.domains ? [...q.domains, ...(q.defaultDomain ? ['<varsayılan>'] : [])].join(',') || '-' : 'hepsi'}`,
  ];
  return parts.join(' · ');
}

/** Admin: set (or with null clear = unlimited) a member's quota. Audited. */
export function setQuota(actor: User, userId: number, input: unknown) {
  const u = db.prepare('SELECT id, email, role FROM users WHERE id = ?').get(userId) as User | undefined;
  if (!u) throw new HttpError(404, 'USER_NOT_FOUND');
  if (u.role === 'admin') throw new HttpError(400, 'QUOTA_ADMIN_HAS_NONE');
  const q = input === null ? null : parseQuota(input);
  if (q)
    db.prepare(
      `INSERT INTO user_quotas (user_id, quota, updated_by) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET quota = excluded.quota, updated_by = excluded.updated_by, updated_at = datetime('now')`,
    ).run(userId, JSON.stringify(q), actor.id);
  else db.prepare('DELETE FROM user_quotas WHERE user_id = ?').run(userId);
  audit(actor.id, 'quota.set', u.email, describe(q));
  return q;
}

/** Defaults for new members (null = new members are unlimited). */
export function quotaDefaults(): Quota | null {
  const raw = kvGet('quota_defaults');
  if (!raw) return null;
  try {
    return { ...UNLIMITED, ...(JSON.parse(raw) as Partial<Quota>) };
  } catch {
    return null;
  }
}

export function setQuotaDefaults(actor: User, input: unknown) {
  const q = input === null ? null : parseQuota(input);
  kvSet('quota_defaults', q ? JSON.stringify(q) : '');
  audit(actor.id, 'quota.defaults', '', describe(q));
  return q;
}

/** A new member (invite accepted, or an admin made a member) gets the defaults. */
export function applyDefaults(userId: number) {
  const d = quotaDefaults();
  if (!d || isAdmin(userId)) return;
  db.prepare('INSERT OR IGNORE INTO user_quotas (user_id, quota) VALUES (?, ?)').run(userId, JSON.stringify(d));
}

// ---------------- usage ----------------

const memMb = (mem: string | null | undefined) => {
  const m = /^(\d+)([mg])$/.exec(
    String(mem ?? '')
      .trim()
      .toLowerCase(),
  );
  return m ? Number(m[1]) * (m[2] === 'g' ? 1024 : 1) : 0;
};

export const fmtMb = (mb: number) =>
  mb >= 1024 ? `${(Math.round((mb / 1024) * 10) / 10).toLocaleString('tr-TR')} GB` : `${Math.round(mb)} MB`;
const fmtCpu = (c: number) => `${Math.round(c * 100) / 100}`.replace('.', ',');

// A Supabase project's memory, estimated from its components (measured idle,
// same numbers as the panel's component picker).
const PROJECT_BASE_MB = 140;
const COMPONENT_MB: Record<string, number> = { auth: 15, rest: 130, storage: 85, imgproxy: 60, realtime: 245 };
export async function projectEstimateMb(componentsJson: string | null) {
  const { componentsOf } = await import('./projects.ts');
  const c = componentsOf({ components: componentsJson });
  return (
    PROJECT_BASE_MB +
    Object.entries(COMPONENT_MB).reduce(
      (a, [k, mb]) => a + ((c as Record<string, boolean>)[k] && (k !== 'imgproxy' || c.storage) ? mb : 0),
      0,
    )
  );
}

// A service's memory: its size preset's total (unlimited counts as large;
// before sizes were stored: the template's default size).
export async function serviceMb(template: string, size: string | null) {
  const { templates } = await import('./services.ts');
  const t = (await templates().catch(() => [])).find((x) => x.id === template);
  if (!t) return 256;
  if (!t.sizes?.length) return memMb(t.memory) || 256;
  const pick = (id: string | null | undefined) => t.sizes!.find((p) => p.id === id);
  const p = size === 'unlimited' ? pick('large') : (pick(size) ?? pick(t.defaultSize) ?? t.sizes[0]);
  return p?.mb || memMb(t.memory) || 256;
}

type Kind = 'project' | 'app' | 'service';
type Item = { kind: Kind; slug: string; running: boolean; memMb: number; cpus: number | null; server: number };

const STOPPED = new Set(['stopped', 'deleting']);

async function items(ownerId: number): Promise<Item[]> {
  const out: Item[] = [];
  for (const p of db
    .prepare('SELECT slug, status, components, cpus, server_id FROM projects WHERE owner_id = ?')
    .all(ownerId) as {
    slug: string;
    status: string;
    components: string | null;
    cpus: number | null;
    server_id: number | null;
  }[]) {
    const running = !STOPPED.has(p.status);
    out.push({
      kind: 'project',
      slug: p.slug,
      running,
      memMb: running ? await projectEstimateMb(p.components) : 0,
      cpus: p.cpus,
      server: p.server_id ?? 0,
    });
  }
  for (const a of db
    .prepare('SELECT id, slug, status, memory, cpus, server_id, live_deployment_id FROM apps WHERE owner_id = ?')
    .all(ownerId) as {
    id: number;
    slug: string;
    status: string;
    memory: string;
    cpus: number | null;
    server_id: number | null;
    live_deployment_id: number | null;
  }[]) {
    out.push({ kind: 'app', slug: a.slug, ...appState(a), cpus: a.cpus, server: a.server_id ?? 0 });
  }
  for (const s of db
    .prepare('SELECT slug, status, template, size, cpus, server_id FROM services WHERE owner_id = ?')
    .all(ownerId) as {
    slug: string;
    status: string;
    template: string;
    size: string | null;
    cpus: number | null;
    server_id: number | null;
  }[]) {
    const running = !STOPPED.has(s.status);
    out.push({
      kind: 'service',
      slug: s.slug,
      running,
      memMb: running ? await serviceMb(s.template, s.size) : 0,
      cpus: s.cpus,
      server: s.server_id ?? 0,
    });
  }
  return out;
}

const isStatic = (liveId: number | null) =>
  !!liveId &&
  (db.prepare('SELECT static FROM deployments WHERE id = ?').get(liveId) as { static: number } | undefined)?.static ===
    1;
const workersMb = (appId: number, exceptJob = 0) =>
  (
    db
      .prepare(`SELECT memory FROM app_jobs WHERE app_id = ? AND kind = 'worker' AND enabled = 1 AND id != ?`)
      .all(appId, exceptJob) as { memory: string }[]
  ).reduce((a, w) => a + memMb(w.memory), 0);

type AppRow = { id: number; status: string; memory: string; live_deployment_id: number | null };

// An app runs unless stopped; a static site served by the proxy takes no memory.
function appState(a: AppRow, memory = a.memory, worker?: { id: number; mb: number }) {
  if (a.status === 'stopped' || isStatic(a.live_deployment_id)) return { running: a.status !== 'stopped', memMb: 0 };
  return { running: true, memMb: memMb(memory) + workersMb(a.id, worker?.id ?? 0) + (worker?.mb ?? 0) };
}

export type Usage = {
  projects: number;
  apps: number;
  services: number;
  memoryMb: number;
  cpuTotal: number;
  diskBytes: number | null;
  diskAt: string | null;
};

const ceilingOf = (q: Quota | null) => q?.cpuMax ?? q?.cpuTotal ?? null;
// CPU a running resource takes: its limit; one without a limit counts as the
// member's ceiling (it is not held to anything).
const cpuOf = (it: Pick<Item, 'running' | 'cpus'>, q: Quota | null) =>
  it.running ? (it.cpus ?? ceilingOf(q) ?? 0) : 0;

export async function usageOf(
  ownerId: number,
  q: Quota | null = quotaOf(ownerId),
  except?: { kind: Kind; slug: string },
): Promise<Usage> {
  const list = (await items(ownerId)).filter((x) => !(except && x.kind === except.kind && x.slug === except.slug));
  const d = diskOf(ownerId);
  return {
    projects: list.filter((x) => x.kind === 'project').length,
    apps: list.filter((x) => x.kind === 'app').length,
    services: list.filter((x) => x.kind === 'service').length,
    memoryMb: list.reduce((a, x) => a + x.memMb, 0),
    cpuTotal: Math.round(list.reduce((a, x) => a + cpuOf(x, q), 0) * 100) / 100,
    diskBytes: d.bytes,
    diskAt: d.at,
  };
}

/** For the panel and MCP: limits, usage and what is left. */
export async function quotaView(userId: number) {
  const q = quotaOf(userId);
  const usage = await usageOf(userId, q);
  return {
    unlimited: !q,
    quota: q,
    usage,
    servers: q?.servers ? q.servers.map((id) => ({ id, name: serverLabel(id) })) : null,
    cpuDefault: ceilingOf(q),
    defaultDomain: q && q.defaultDomain && config.domainSuffix ? `<kısa ad>.${config.domainSuffix}` : null,
    softDisk: q?.diskGb != null,
  };
}

// ---------------- disk (soft) ----------------

let disk: { at: number; bytes: Record<string, number> } | null = null;
let diskRun: Promise<void> | null = null;

/** Per-resource disk use from every server (agent /disk/usage), cached. */
export function refreshDisk(): Promise<void> {
  diskRun ??= (async () => {
    try {
      const all = await nodes.onEveryServer<{ bytes: Record<string, number> }>(
        'GET',
        '/disk/usage',
        undefined,
        180_000,
      );
      const bytes: Record<string, number> = {};
      for (const x of all)
        for (const [k, v] of Object.entries(x.r?.bytes ?? {}))
          if (typeof v === 'number') bytes[k] = (bytes[k] ?? 0) + v;
      disk = { at: Date.now(), bytes };
    } catch (e) {
      console.error(`disk usage: ${(e as Error).message}`);
    } finally {
      diskRun = null;
    }
  })();
  return diskRun;
}

const DISK_STALE = 10 * 60_000;
const anyDiskQuota = () =>
  (db.prepare('SELECT quota FROM user_quotas').all() as { quota: string }[]).some((r) => /"diskGb":\d/.test(r.quota));

/** Refreshes when stale (at most `waitMs` waited). */
export async function freshDisk(waitMs = 20_000) {
  if (disk && Date.now() - disk.at < DISK_STALE) return;
  await Promise.race([refreshDisk(), new Promise((r) => setTimeout(r, waitMs))]);
}

function diskOf(ownerId: number): { bytes: number | null; at: string | null } {
  if (!disk) return { bytes: null, at: null };
  const keys = [
    ...(db.prepare('SELECT slug FROM projects WHERE owner_id = ?').all(ownerId) as { slug: string }[]).map(
      (r) => `project:${r.slug}`,
    ),
    ...(db.prepare('SELECT slug FROM apps WHERE owner_id = ?').all(ownerId) as { slug: string }[]).map(
      (r) => `app:${r.slug}`,
    ),
    ...(db.prepare('SELECT slug FROM services WHERE owner_id = ?').all(ownerId) as { slug: string }[]).map(
      (r) => `service:${r.slug}`,
    ),
  ];
  return { bytes: keys.reduce((a, k) => a + (disk!.bytes[k] ?? 0), 0), at: new Date(disk.at).toISOString() };
}

/** Measured every 10 minutes while any member has a disk quota. */
export function startDiskWatch() {
  const tick = () => {
    if (anyDiskQuota()) void refreshDisk();
  };
  setTimeout(tick, 30_000).unref();
  setInterval(tick, DISK_STALE).unref();
}

// ---------------- servers ----------------

export const serverLabel = (id: number) => (id === 0 ? nodes.mainLabel() : (nodes.serverName(id) ?? `#${id}`));

/** May this member's resources be on that server? */
export const serverAllowed = (q: Quota | null, server: number | null) => !q?.servers || q.servers.includes(server ?? 0);

/**
 * Where a new resource of this owner goes: the requested server, or (no
 * choice made, the main one not allowed) the first allowed one that is online.
 */
export function serverFor(ownerId: number | null, input: unknown): number | null {
  const q = quotaOf(ownerId);
  const none = input === undefined || input === null || input === '';
  if (none && q?.servers && !q.servers.includes(0)) {
    const s = nodes.listServers().find((x) => q.servers!.includes(x.id) && x.online);
    if (s) return s.id;
  }
  return nodes.resolveServer(input);
}

/** Servers offered in pickers (null = all). */
export function allowedServers(userId: number): number[] | null {
  return quotaOf(userId)?.servers ?? null;
}

// ---------------- domains ----------------

export function domainAllowed(q: Quota | null, domain: string, slug: string) {
  if (!q?.domains) return true;
  const d = domain.toLowerCase();
  if (q.defaultDomain && config.domainSuffix && d === `${slug}.${config.domainSuffix}`) return true;
  return q.domains.some((p) => (p.startsWith('*.') ? d.endsWith(p.slice(1)) && d.length > p.length - 1 : d === p));
}

function allowedDomainsParam(q: Quota) {
  const list = [...q.domains!, ...(q.defaultDomain && config.domainSuffix ? [`<slug>.${config.domainSuffix}`] : [])];
  return list.length ? list.join(', ') : '—';
}

function allowedDomainsText(q: Quota) {
  const list = [...q.domains!, ...(q.defaultDomain && config.domainSuffix ? [`<kısa ad>.${config.domainSuffix}`] : [])];
  return list.length ? list.join(', ') : 'yok';
}

// ---------------- enforcement ----------------

const KIND_LABEL: Record<Kind, string> = { project: 'Supabase projesi', app: 'uygulama', service: 'servis' };
const COUNT_CODE: Record<Kind, ErrorCode> = {
  project: 'QUOTA_PROJECTS_LIMIT',
  app: 'QUOTA_APPS_LIMIT',
  service: 'QUOTA_SERVICES_LIMIT',
};

export type Change = {
  kind: Kind;
  slug: string; // the resource (new or existing)
  isNew?: boolean; // counts toward the number of resources
  server?: number | null; // placement (create, move)
  memMb?: number; // memory it will take while running (create, change, start)
  cpus?: number | null; // requested CPU limit; undefined = keep (or the default for new ones)
  domains?: (string | null | undefined)[]; // domain names it will newly use
  disk?: boolean; // new data on disk (create, deploy): the soft disk limit
};

// Error params: plain numbers and sizes, not the Turkish-formatted ones above.
const mbParam = (mb: number) => (mb >= 1024 ? `${Math.round((mb / 1024) * 10) / 10} GB` : `${Math.round(mb)} MB`);
const cpuParam = (c: number) => Math.round(c * 100) / 100;

function deny(
  actor: User | null,
  ownerId: number,
  what: string,
  message: string,
  code: ErrorCode,
  params: ErrorParams = {},
): never {
  const email = userEmail(ownerId);
  const text = actor?.id === ownerId ? `Kotan dolu: ${message}` : `${email} kullanıcısının kotası dolu: ${message}`;
  audit(actor?.id ?? null, 'quota.denied', email, text.slice(0, 500));
  notify(
    'quota',
    {
      title: `${email} kotasına ulaştı`,
      text: message,
      severity: 'warn',
      icon: '⛔️',
      link: `${config.panelUrl}/settings/users`,
      fields: [{ name: 'Kullanıcı', value: email }],
    },
    { key: `${ownerId}:${what}`, everyMs: 6 * 3600_000 },
  );
  throw new QuotaError(code, { owner: email, ...params });
}

/**
 * Checks a creation or change of an owner's resource against their quota
 * and returns the CPU limit to use (new resources get the member's ceiling
 * as default, at most what is left of the total). Throws QuotaError.
 */
export async function enforce(
  actor: User | null,
  ownerId: number | null | undefined,
  c: Change,
): Promise<{ cpus: number | null | undefined }> {
  const q = quotaOf(ownerId);
  if (!q || !ownerId) return { cpus: c.cpus };
  const label = KIND_LABEL[c.kind];
  if (c.server !== undefined && !serverAllowed(q, c.server))
    deny(
      actor,
      ownerId,
      'server',
      `bu sunucuyu (${serverLabel(c.server ?? 0)}) kullanma iznin yok. İzinli sunucular: ${q.servers!.map(serverLabel).join(', ') || 'yok'}.`,
      'QUOTA_SERVER_NOT_ALLOWED',
      { server: serverLabel(c.server ?? 0), allowed: q.servers!.map(serverLabel).join(', ') || '—' },
    );
  for (const d of c.domains ?? [])
    if (d && !domainAllowed(q, d, c.slug))
      deny(
        actor,
        ownerId,
        'domain',
        `${d} alan adını kullanma iznin yok. İzin verilenler: ${allowedDomainsText(q)}.`,
        'QUOTA_DOMAIN_NOT_ALLOWED',
        { domain: d, allowed: allowedDomainsParam(q) },
      );
  const used = await usageOf(ownerId, q, { kind: c.kind, slug: c.slug });
  if (c.isNew) {
    const max = q[`${c.kind}s` as 'projects' | 'apps' | 'services'];
    const have = used[`${c.kind}s` as 'projects' | 'apps' | 'services'];
    if (max !== null && have + 1 > max)
      deny(actor, ownerId, `count:${c.kind}`, `en fazla ${max} ${label}.`, COUNT_CODE[c.kind], { max });
  }
  if (c.memMb !== undefined && q.memoryMb !== null && used.memoryMb + c.memMb > q.memoryMb)
    deny(
      actor,
      ownerId,
      'memory',
      `toplam bellek en fazla ${fmtMb(q.memoryMb)}. Şu an ${fmtMb(used.memoryMb)} kullanılıyor, bu işlem ${fmtMb(c.memMb)} istiyor.`,
      'QUOTA_MEMORY_LIMIT',
      { limit: mbParam(q.memoryMb), used: mbParam(used.memoryMb), requested: mbParam(c.memMb) },
    );
  // CPU: the per-resource ceiling, and the total.
  const ceiling = ceilingOf(q);
  let cpus = c.cpus;
  if (ceiling !== null) {
    const left = q.cpuTotal !== null ? Math.round((q.cpuTotal - used.cpuTotal) * 100) / 100 : Infinity;
    if (cpus === undefined && c.isNew) {
      cpus = Math.min(ceiling, left);
      if (cpus < 0.1)
        deny(
          actor,
          ownerId,
          'cpu',
          `toplam CPU en fazla ${fmtCpu(q.cpuTotal!)} çekirdek; hepsi kullanılıyor.`,
          'QUOTA_CPU_EXHAUSTED',
          { total: cpuParam(q.cpuTotal!) },
        );
    }
    if (cpus === null)
      deny(
        actor,
        ownerId,
        'cpu',
        `CPU sınırı boş bırakılamaz (kaynak başına en fazla ${fmtCpu(ceiling)} çekirdek).`,
        'QUOTA_CPU_LIMIT_REQUIRED',
        { max: cpuParam(ceiling) },
      );
    if (cpus !== undefined && cpus > ceiling)
      deny(actor, ownerId, 'cpu', `kaynak başına en fazla ${fmtCpu(ceiling)} çekirdek CPU.`, 'QUOTA_CPU_PER_RESOURCE', {
        max: cpuParam(ceiling),
      });
    if (
      cpus !== undefined &&
      q.cpuTotal !== null &&
      (c.memMb !== undefined || c.cpus !== undefined || c.isNew) &&
      cpus > left
    )
      deny(
        actor,
        ownerId,
        'cpu',
        `toplam CPU en fazla ${fmtCpu(q.cpuTotal)} çekirdek. Şu an ${fmtCpu(used.cpuTotal)} kullanılıyor, bu işlem ${fmtCpu(cpus)} istiyor.`,
        'QUOTA_CPU_TOTAL_LIMIT',
        { total: cpuParam(q.cpuTotal), used: cpuParam(used.cpuTotal), requested: cpuParam(cpus) },
      );
  }
  if (c.disk) checkDisk(actor, ownerId, q);
  return { cpus };
}

/** The soft disk limit (synchronous: the last measurement). */
export function checkDisk(actor: User | null, ownerId: number | null | undefined, q: Quota | null = quotaOf(ownerId)) {
  if (!q || !ownerId || q.diskGb === null) return;
  if (!disk || Date.now() - disk.at > DISK_STALE) void refreshDisk();
  const d = diskOf(ownerId);
  if (d.bytes !== null && d.bytes > q.diskGb * 1e9)
    deny(
      actor,
      ownerId,
      'disk',
      `disk ${(d.bytes / 1e9).toLocaleString('tr-TR', { maximumFractionDigits: 1 })} GB / ${q.diskGb} GB kullanılıyor. Yeni kaynak ve deploy için yer aç (eski veriler, dosyalar) ya da yöneticine yaz.`,
      'QUOTA_DISK_LIMIT',
      { used: Math.round(d.bytes / 1e8) / 10, limit: q.diskGb },
    );
}

/**
 * The memory an app takes after a change (static sites: none): a new memory
 * limit, a worker added or changed (id 0 = new; mb 0 = off), or a start.
 */
export function appMemAfter(
  a: AppRow,
  opts: { memory?: string; worker?: { id: number; mb: number }; start?: boolean } = {},
) {
  return appState({ ...a, status: opts.start ? 'live' : a.status }, opts.memory ?? a.memory, opts.worker).memMb;
}

export { memMb };
