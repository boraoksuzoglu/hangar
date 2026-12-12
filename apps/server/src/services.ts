// One-click services (Stage 9): records, lifecycle, backups, and the
// variables a linked app gets. The agent does the Docker work.

import { agent } from './agent.ts';
import { config } from './config.ts';
import { audit, db, type User } from './db.ts';
import { notify } from './notify.ts';
import { HttpError, allocatePort, checkDomain, slugTaken, syncProxy, SLUG_RE } from './projects.ts';
import * as quota from './quotas.ts';

export type Service = {
  id: number;
  slug: string;
  name: string;
  template: string;
  owner_id: number | null;
  domain: string | null;
  port: number;
  public: number;
  status: string;
  status_message: string;
  created_at: string;
  server_id: number | null;
  cpus: number | null; // CPU limit (cores) of each of its containers; null = none
  size: string | null; // size preset as last set through Hangar; null = not recorded (older)
};

export type Template = {
  id: string;
  name: string;
  // "app": a ready-made web app (Umami, Plausible, Uptime Kuma…), shown with
  // the apps in the panel. Anything else ("database"; later "queue", "cache",
  // "storage"…): infrastructure the apps use, shown under Servisler.
  category: string;
  description: string;
  main: string;
  tcp?: { port: number };
  web?: { port: number };
  memory: string;
  connection?: { env: string[] };
  login?: { user: string };
  firstRun?: string;
  // Size presets (agent service-sizes.ts): limits per container and what they suit.
  sizes?: SizePreset[];
  defaultSize?: string;
  modes?: { id: string; label: string; hint: string }[];
  defaultMode?: string;
  tuning?: string[];
  // Named volumes of its compose.yml (agents before the group canvas send none).
  volumes?: { name: string; service: string; path: string }[];
};

export type SizePreset = { id: string; label: string; hint: string; containers: Record<string, number>; mb: number };

// size (and Redis mode) from a request, checked against the template.
export function pickSize(t: Template, input: { size?: unknown; mode?: unknown }, required = false) {
  let size: string | undefined;
  let mode: string | undefined;
  const raw = str(input.size);
  if (raw) {
    if (!t.sizes?.some((p) => p.id === raw))
      throw new HttpError(
        400,
        t.sizes
          ? `Boyut şunlardan biri olmalı: ${t.sizes.map((p) => p.id).join(', ')}.`
          : `${t.name} için boyut seçilemez.`,
      );
    size = raw;
  } else if (required) throw new HttpError(400, 'Boyut gerekli.');
  const m = str(input.mode);
  if (m) {
    if (!t.modes?.some((x) => x.id === m))
      throw new HttpError(
        400,
        t.modes
          ? `Kullanım şunlardan biri olmalı: ${t.modes.map((x) => x.id).join(', ')}.`
          : `${t.name} için kullanım seçilemez.`,
      );
    mode = m;
  }
  return { size, mode };
}

const mb = (mem: string) => Number(/^(\d+)([mg])$/.exec(mem)?.[1] ?? 0) * (mem.endsWith('g') ? 1024 : 1);

// The main container's limit of a preset (sent along for agents that do not know sizes yet).
const mainMemory = (t: Template, size: string | undefined) => {
  const p = t.sizes?.find((x) => x.id === size);
  return p ? `${p.containers[t.main] ?? Object.values(p.containers)[0]}m` : undefined;
};

export type ServiceSize = { size: string | null; mode: string | null; memory: string | null };

// What a service runs at now (from its server's agent).
export async function sizeOf(s: Service): Promise<ServiceSize> {
  const st = await agent<Partial<ServiceSize>>('GET', `/services/${s.slug}`);
  return { size: st.size ?? null, mode: st.mode ?? null, memory: st.memory ?? null };
}

let templateCache: Template[] | null = null;
export async function templates(): Promise<Template[]> {
  templateCache ??= (await agent<{ templates: Template[] }>('GET', '/service-templates')).templates;
  return templateCache;
}

export const canAccessService = (user: User, s: Service) => user.role === 'admin' || s.owner_id === user.id;

export function getService(slug: string) {
  return db.prepare('SELECT * FROM services WHERE slug = ?').get(slug) as Service | undefined;
}

export function serviceForUser(user: User, slug: string): Service {
  const s = getService(slug);
  if (!s || !canAccessService(user, s)) throw new HttpError(404, 'Servis bulunamadı.');
  return s;
}

export function listServices(user: User): (Service & { owner_email: string | null })[] {
  const sql = 'SELECT s.*, u.email AS owner_email FROM services s LEFT JOIN users u ON u.id = s.owner_id';
  return (
    user.role === 'admin'
      ? db.prepare(`${sql} ORDER BY s.created_at`).all()
      : db.prepare(`${sql} WHERE s.owner_id = ? ORDER BY s.created_at`).all(user.id)
  ) as (Service & {
    owner_email: string | null;
  })[];
}

export const serviceUrl = (s: Pick<Service, 'domain' | 'port'>, t?: Template) =>
  t?.web ? (s.domain ? `https://${s.domain}` : `http://127.0.0.1:${s.port}`) : null;

export function setStatus(id: number, status: string, message = '') {
  db.prepare('UPDATE services SET status = ?, status_message = ? WHERE id = ?').run(status, message.slice(0, 2000), id);
}

const jobs = new Map<string, Promise<void>>();
function track(slug: string, job: Promise<void>) {
  const safe = job.catch((e) => console.error(`service job ${slug}: ${(e as Error).message}`));
  jobs.set(slug, safe);
  safe.finally(() => {
    if (jobs.get(slug) === safe) jobs.delete(slug);
  });
}
export const serviceBusy = (slug: string) => jobs.has(slug);
export async function waitForService(slug: string) {
  await jobs.get(slug);
}

export function linkedApps(slug: string) {
  return db
    .prepare(
      `SELECT slug, name FROM apps WHERE EXISTS (SELECT 1 FROM json_each(apps.services) WHERE value = ?) ORDER BY slug`,
    )
    .all(slug) as {
    slug: string;
    name: string;
  }[];
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

export async function createService(
  user: User,
  input: {
    template?: unknown;
    name?: unknown;
    slug?: unknown;
    domain?: unknown;
    memory?: unknown;
    size?: unknown;
    mode?: unknown;
    server?: unknown;
    cpus?: unknown;
  },
) {
  const t = (await templates()).find((x) => x.id === str(input.template));
  if (!t) throw new HttpError(400, 'Bilinmeyen servis türü.');
  const slug = str(input.slug).toLowerCase();
  if (!SLUG_RE.test(slug))
    throw new HttpError(
      400,
      'Kısa ad 3-32 karakter olmalı ve harfle başlamalı; yalnızca küçük harf, rakam ve tire kullanılabilir.',
    );
  if (slugTaken(slug)) throw new HttpError(409, 'Bu kısa ad kullanılıyor.');
  const name = str(input.name) || t.name;
  if (name.length > 60) throw new HttpError(400, 'Ad en fazla 60 karakter.');
  // Sized templates take a preset (default: the template's); a raw memory
  // limit only for templates without presets.
  const picked = pickSize(t, input);
  let size = picked.size ?? t.defaultSize;
  const mode = picked.mode ?? t.defaultMode;
  let memory = str(input.memory);
  if (memory && !/^\d+[mg]$/.test(memory)) throw new HttpError(400, 'Bellek "512m" ya da "1g" gibi olmalı.');
  // A memory limit without a size (older API callers): the preset that gives at least that much.
  if (memory && t.sizes && !picked.size)
    size = (t.sizes.find((p) => (p.containers[t.main] ?? 0) >= mb(memory)) ?? t.sizes[t.sizes.length - 1]).id;
  if (t.sizes) memory = mainMemory(t, size)!;
  if (!memory) memory = t.memory;
  let domain: string | null = null;
  if (t.web && config.proxyMode !== 'none') {
    let d = str(input.domain).toLowerCase().replace(/\.$/, '');
    if (!d && config.domainSuffix) d = `${slug}.${config.domainSuffix}`;
    if (d && !d.includes('.') && config.domainSuffix) d = `${d}.${config.domainSuffix}`;
    if (!d) throw new HttpError(400, 'Alan adı gerekli.');
    domain = checkDomain(d);
  }
  const server = quota.serverFor(user.id, input.server);
  // The member's quota (a memory quota rules out the unlimited size).
  if (size === 'unlimited' && quota.quotaOf(user.id)?.memoryMb != null)
    throw new quota.QuotaError('Kotanda bellek sınırı var: "Sınırsız" boyut seçilemez.');
  const { cpus } = await quota.enforce(user, user.id, {
    kind: 'service',
    slug,
    isNew: true,
    server,
    memMb: await quota.serviceMb(t.id, size ?? null),
    cpus: input.cpus === undefined ? undefined : quota.parseCpus(input.cpus),
    domains: [domain],
    disk: true,
  });
  const port = await allocatePort([], server);
  const id = Number(
    db
      .prepare(
        `INSERT INTO services (slug, name, template, owner_id, domain, port, status, server_id, size, cpus) VALUES (?, ?, ?, ?, ?, ?, 'creating', ?, ?, ?)`,
      )
      .run(slug, name, t.id, user.id, domain, port, server, size ?? null, cpus ?? null).lastInsertRowid,
  );
  audit(user.id, 'service.create', slug, size ? `${t.id} ${size}${mode ? ` ${mode}` : ''}` : t.id);
  track(
    slug,
    (async () => {
      try {
        const r = await agent<{ warnings?: string[] }>(
          'POST',
          `/services/${slug}`,
          {
            template: t.id,
            port,
            memory,
            size,
            mode,
            ...(cpus ? { cpus: String(cpus) } : {}),
            url: domain ? `https://${domain}` : `http://127.0.0.1:${port}`,
          },
          30 * 60_000,
        );
        setStatus(id, 'running', r.warnings?.length ? `Uyarı: ${r.warnings.join('; ')}` : '');
        if (domain) await syncProxy().catch((e) => console.error(`proxy sync failed: ${e.message}`));
        if (domain) import('./uptime.ts').then((u) => u.autoWatch(`service:${slug}`)).catch(() => {});
      } catch (e) {
        setStatus(id, 'error', (e as Error).message);
      }
    })(),
  );
  return getService(slug)!;
}

export async function serviceAction(user: User, s: Service, act: string) {
  if (!['start', 'stop', 'restart'].includes(act)) throw new HttpError(400, 'Bilinmeyen işlem.');
  if (jobs.has(s.slug)) throw new HttpError(409, 'Bu servis üzerinde bir işlem sürüyor.');
  // Starting a stopped service takes memory again (the owner's quota).
  if (act === 'start' && s.status === 'stopped')
    await quota.enforce(user, s.owner_id, {
      kind: 'service',
      slug: s.slug,
      memMb: await quota.serviceMb(s.template, s.size),
      cpus: s.cpus ?? undefined,
    });
  audit(user.id, `service.${act}`, s.slug);
  setStatus(s.id, act === 'stop' ? 'stopping' : 'starting');
  track(
    s.slug,
    (async () => {
      try {
        await agent('POST', `/services/${s.slug}/actions/${act}`, undefined, 20 * 60_000);
        setStatus(s.id, act === 'stop' ? 'stopped' : 'running');
      } catch (e) {
        setStatus(s.id, 'error', (e as Error).message);
      }
    })(),
  );
}

export async function updateService(user: User, s: Service, input: { name?: unknown; domain?: unknown }) {
  const t = (await templates()).find((x) => x.id === s.template);
  if (input.name !== undefined) {
    const name = str(input.name);
    if (!name || name.length > 60) throw new HttpError(400, 'Ad 1-60 karakter olmalı.');
    db.prepare('UPDATE services SET name = ? WHERE id = ?').run(name, s.id);
  }
  if (input.domain !== undefined && t?.web) {
    let d = str(input.domain).toLowerCase().replace(/\.$/, '');
    if (d && !d.includes('.') && config.domainSuffix) d = `${d}.${config.domainSuffix}`;
    if (!d) throw new HttpError(400, 'Adres boş olamaz.');
    if (d !== s.domain) {
      const domain = checkDomain(d);
      await quota.enforce(user, s.owner_id, { kind: 'service', slug: s.slug, domains: [domain] });
      db.prepare('UPDATE services SET domain = ? WHERE id = ?').run(domain, s.id);
      audit(user.id, 'service.update', s.slug, `domain ${domain}`);
      // Plausible builds links from its own address.
      await agent('PUT', `/services/${s.slug}/url`, { url: `https://${domain}` }, 20 * 60_000);
      await syncProxy().catch((e) => console.error(`proxy sync failed: ${e.message}`));
    }
  }
  return getService(s.slug)!;
}

// Change the size (and Redis mode): the agent recreates the containers with
// the new limits and settings; data stays. A stopped service stays stopped.
export async function setSize(user: User, s: Service, input: { size?: unknown; mode?: unknown; cpus?: unknown }) {
  const t = (await templates()).find((x) => x.id === s.template);
  if (!t?.sizes) throw new HttpError(400, 'Bu servisin boyutu değiştirilemez.');
  const { size, mode } = pickSize(t, input, true);
  if (jobs.has(s.slug)) throw new HttpError(409, 'Bu servis üzerinde bir işlem sürüyor.');
  // error too: a failed size change can be retried (or undone).
  if (!['running', 'stopped', 'error'].includes(s.status))
    throw new HttpError(409, 'Bu servis üzerinde bir işlem sürüyor.');
  // The owner's quota: memory of the new size, the CPU limit.
  if (size === 'unlimited' && quota.quotaOf(s.owner_id)?.memoryMb != null)
    throw new quota.QuotaError('Kotada bellek sınırı var: "Sınırsız" boyut seçilemez.');
  const cpus = input.cpus === undefined ? undefined : quota.parseCpus(input.cpus);
  await quota.enforce(user, s.owner_id, {
    kind: 'service',
    slug: s.slug,
    ...(s.status === 'stopped' ? {} : { memMb: await quota.serviceMb(t.id, size!) }),
    ...(cpus !== undefined ? { cpus } : {}),
  });
  const label = t.sizes.find((p) => p.id === size)!;
  db.prepare('UPDATE services SET size = ? WHERE id = ?').run(size!, s.id);
  if (cpus !== undefined) db.prepare('UPDATE services SET cpus = ? WHERE id = ?').run(cpus, s.id);
  audit(
    user.id,
    'service.size',
    s.slug,
    `${size}${mode ? ` ${mode}` : ''}${cpus !== undefined ? ` cpu ${cpus ?? 'yok'}` : ''}`,
  );
  if (s.status === 'running') setStatus(s.id, 'starting', `Boyut değişiyor: ${label.label}`);
  track(
    s.slug,
    (async () => {
      try {
        // The CPU limit only when changed (older agents do not know it; '' = none).
        const st = await agent<{ containers?: { state: string }[] }>(
          'PUT',
          `/services/${s.slug}/size`,
          { size, mode, ...(cpus !== undefined ? { cpus: cpus === null ? '' : String(cpus) } : {}) },
          20 * 60_000,
        );
        const up = (st.containers ?? []).some((c) => c.state === 'running');
        setStatus(s.id, up ? 'running' : 'stopped', `Boyut: ${label.label} (en fazla ${label.mb} MB RAM)`);
      } catch (e) {
        setStatus(s.id, 'error', `Boyut değiştirilemedi: ${(e as Error).message}`);
      }
    })(),
  );
  return getService(s.slug)!;
}

export async function setPublic(user: User, s: Service, open: boolean) {
  const t = (await templates()).find((x) => x.id === s.template);
  if (!t?.tcp) throw new HttpError(400, 'Sadece veritabanları dışarıya açılabilir.');
  if (jobs.has(s.slug)) throw new HttpError(409, 'Bu servis üzerinde bir işlem sürüyor.');
  await agent('PUT', `/services/${s.slug}/public`, { public: open }, 20 * 60_000);
  db.prepare('UPDATE services SET public = ? WHERE id = ?').run(open ? 1 : 0, s.id);
  audit(user.id, 'service.update', s.slug, open ? 'public' : 'private');
  return getService(s.slug)!;
}

export async function deleteService(user: User, s: Service, confirm: unknown, options: { skipBackup?: boolean } = {}) {
  if (confirm !== s.slug) throw new HttpError(400, 'Onaylamak için servisin kısa adını yaz.');
  if (jobs.has(s.slug)) throw new HttpError(409, 'Bu servis üzerinde bir işlem sürüyor.');
  const apps = linkedApps(s.slug);
  if (apps.length)
    throw new HttpError(409, `Önce şu uygulamalarla bağlantısını kaldır: ${apps.map((a) => a.name).join(', ')}`);
  audit(user.id, 'service.delete', s.slug);
  setStatus(s.id, 'deleting');
  track(
    s.slug,
    (async () => {
      try {
        const { services } = await (
          await import('./nodes.ts')
        ).agentOn<{ services: string[] }>(s.server_id, 'GET', '/services');
        if (services.includes(s.slug) && !options.skipBackup && s.status !== 'error') {
          const { backupStatus } = await import('./backups.ts');
          if ((await backupStatus()).configured) {
            const b = await backupService(s.slug, 'before-delete', user.id);
            if (b.status !== 'ok') throw new Error(`Son yedek alınamadı, servis silinmedi: ${b.message}`);
          }
        }
        if (services.includes(s.slug)) await agent('DELETE', `/services/${s.slug}`, { confirm: s.slug }, 10 * 60_000);
        db.prepare('DELETE FROM services WHERE id = ?').run(s.id);
        // Its uptime monitors go with it (they would only report it down).
        db.prepare('DELETE FROM monitors WHERE target = ?').run(`service:${s.slug}`);
        if (s.domain) await syncProxy().catch((e) => console.error(`proxy sync failed: ${e.message}`));
      } catch (e) {
        setStatus(s.id, 'error', (e as Error).message);
      }
    })(),
  );
}

export type Connection = {
  template: string;
  host: string;
  port: number | null;
  localPort: number;
  public: boolean;
  internalUrl: string | null;
  localUrl: string | null;
  env: string[];
  fields: Record<string, string>;
  login: { user: string; password: string } | null;
};

export function connection(s: Service) {
  return agent<Connection>('GET', `/services/${s.slug}/connection`);
}

// ---------------- apps ----------------

// Env names a linked app gets for a service: the template's names (e.g.
// DATABASE_URL) when it is the only linked service of its type, and always
// <SLUG>_URL (e.g. CACHE_URL for a service named "cache").
export async function serviceEnvFor(
  slugs: string[],
): Promise<{ env: Record<string, string>; networks: string[]; names: string[] }> {
  const env: Record<string, string> = {};
  const networks: string[] = [];
  const list = slugs.map((slug) => getService(slug)).filter((s): s is Service => !!s);
  const count = new Map<string, number>();
  for (const s of list) count.set(s.template, (count.get(s.template) ?? 0) + 1);
  for (const s of list) {
    const c = await connection(s).catch(() => null);
    if (!c?.internalUrl) continue;
    networks.push(`hangar-svc-${s.slug}`);
    env[`${s.slug.toUpperCase().replace(/-/g, '_')}_URL`] = c.internalUrl;
    if (count.get(s.template) === 1) for (const n of c.env) env[n] = c.internalUrl;
  }
  return { env, networks, names: Object.keys(env).sort() };
}

// Names only (no values), for the panel and MCP.
export async function serviceEnvNames(slugs: string[]) {
  return [...new Set((await serviceEnvSources(slugs)).flatMap((x) => x.names))].sort();
}

// The same names per linked service (the panel shows where each comes from).
export async function serviceEnvSources(slugs: string[]): Promise<{ slug: string; name: string; names: string[] }[]> {
  const ts = await templates();
  const list = slugs.map((slug) => getService(slug)).filter((s): s is Service => !!s);
  const count = new Map<string, number>();
  for (const s of list) count.set(s.template, (count.get(s.template) ?? 0) + 1);
  const out: { slug: string; name: string; names: string[] }[] = [];
  for (const s of list) {
    const t = ts.find((x) => x.id === s.template);
    if (!t?.connection) continue;
    const names = [
      `${s.slug.toUpperCase().replace(/-/g, '_')}_URL`,
      ...(count.get(s.template) === 1 ? t.connection.env : []),
    ];
    out.push({ slug: s.slug, name: s.name, names: [...new Set(names)] });
  }
  return out;
}

// Validate the "services" setting of an app: linkable services the user can access.
export async function validateLinks(user: User, raw: unknown): Promise<string[]> {
  if (!Array.isArray(raw)) throw new HttpError(400, 'Servis listesi geçersiz.');
  const ts = await templates();
  const out: string[] = [];
  for (const v of raw) {
    const s = typeof v === 'string' ? getService(v) : undefined;
    if (!s || !canAccessService(user, s)) throw new HttpError(400, `Servis bulunamadı: ${String(v)}`);
    if (!ts.find((t) => t.id === s.template)?.connection)
      throw new HttpError(400, `${s.name} bir uygulamaya bağlanamaz.`);
    if (!out.includes(s.slug)) out.push(s.slug);
  }
  if (out.length > 10) throw new HttpError(400, 'En fazla 10 servis bağlanabilir.');
  return out;
}

// ---------------- backups ----------------

export async function backupService(
  slug: string,
  trigger: 'nightly' | 'manual' | 'before-delete',
  userId: number | null = null,
) {
  const key = `svc:${slug}`;
  const id = Number(
    db.prepare(`INSERT INTO backups (project_slug, status, trigger) VALUES (?, 'running', ?)`).run(key, trigger)
      .lastInsertRowid,
  );
  try {
    const m = await agent<{ prefix: string; objects: Record<string, number> }>(
      'POST',
      `/services/${slug}/backup`,
      undefined,
      6 * 3600_000,
    );
    const bytes = Object.values(m.objects).reduce((a, b) => a + b, 0);
    db.prepare(
      `UPDATE backups SET status = 'ok', prefix = ?, bytes = ?, finished_at = datetime('now') WHERE id = ?`,
    ).run(m.prefix, bytes, id);
    if (userId) audit(userId, 'service.backup', slug, m.prefix);
  } catch (e) {
    if (trigger !== 'nightly')
      notify(
        'backup_failed',
        {
          title: `Servis ${slug} yedeği alınamadı`,
          text: (e as Error).message.slice(0, 300),
          severity: 'critical',
          icon: '❌',
          link: `${config.panelUrl}/services/${slug}`,
          fields: [{ name: 'Servis', value: slug }],
        },
        { key: `${key}:${id}`, everyMs: 0 },
      );
    db.prepare(`UPDATE backups SET status = 'error', message = ?, finished_at = datetime('now') WHERE id = ?`).run(
      (e as Error).message.slice(0, 2000),
      id,
    );
  }
  return db.prepare('SELECT * FROM backups WHERE id = ?').get(id) as {
    status: string;
    message: string;
    prefix: string | null;
    bytes: number;
  };
}

export function serviceBackupHistory(slug: string, limit = 60) {
  return db
    .prepare('SELECT * FROM backups WHERE project_slug = ? ORDER BY id DESC LIMIT ?')
    .all(`svc:${slug}`, limit) as {
    id: number;
    prefix: string | null;
    status: string;
    trigger: string;
    started_at: string;
    finished_at: string | null;
    bytes: number;
    message: string;
  }[];
}

export async function restoreService(user: User, s: Service, input: { source?: unknown; identity?: unknown }) {
  const source = str(input.source);
  if (!/^_services\/[a-z][a-z0-9-]{1,30}[a-z0-9]\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/.test(source))
    throw new HttpError(400, 'Geçersiz yedek.');
  // Only backups this person may see: their own services' (admins: all).
  const owner = getService(source.split('/')[1]);
  if (user.role !== 'admin' && !(owner && canAccessService(user, owner))) throw new HttpError(404, 'Yedek bulunamadı.');
  if (typeof input.identity !== 'string' || !input.identity.includes('AGE-SECRET-KEY-1'))
    throw new HttpError(400, 'AGE-SECRET-KEY-1… ile başlayan yedek anahtarı gerekli.');
  if (jobs.has(s.slug)) throw new HttpError(409, 'Bu servis üzerinde bir işlem sürüyor.');
  audit(user.id, 'service.restore', s.slug, source);
  setStatus(s.id, 'restoring', `Geri yükleniyor: ${source}`);
  const identity = input.identity;
  track(
    s.slug,
    (async () => {
      try {
        const r = await agent<{ report: string[] }>(
          'POST',
          `/services/${s.slug}/restore`,
          { source, identity },
          6 * 3600_000,
        );
        setStatus(s.id, 'running', `Yedekten geri yüklendi (${source}): ${r.report.join('; ')}`);
      } catch (e) {
        setStatus(s.id, 'error', `Geri yükleme başarısız: ${(e as Error).message}`);
      }
    })(),
  );
}
