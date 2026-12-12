// Moving projects between supabase.com and Hangar, either way.
//
// Hangar does the heavy part on the server (database dump/load the way the
// Supabase CLI does it, Storage files, Edge Functions, Auth settings); an AI
// agent can drive it through the MCP tools and prompts (mcp-migrate.ts), or a
// person through the panel. supabase.com is reached with the user's personal
// access token (Management API) and the project's database password.

import { randomBytes } from 'node:crypto';
import { createSupabaseApiPlatform } from '@supabase/mcp-server-supabase/platform/api';
import { agent } from './agent.ts';
import { audit, db, kvGet, kvSet, type Project, type User } from './db.ts';

// The project's API from this process: localhost on the main server, its
// address (https) on a joined server.
function gatewayUrl(p: Project) {
  if (!p.server_id) return `http://127.0.0.1:${p.gw_port}`;
  if (!p.domain)
    throw new Error('Bu proje başka bir sunucuda ve alan adı yok. Dosyaları kopyalamak için bir alan adı ekle.');
  return `https://${p.domain}`;
}
import { decrypt, encrypt } from './security.ts';
import { HttpError, createProject, getProject, projectKeys, publicUrl, waitForJob, writeSettings } from './projects.ts';
import * as fns from './functions.ts';

const API = process.env.HANGAR_SUPABASE_API ?? 'https://api.supabase.com';
const REF_RE = /^[a-z]{20}$/;

// ---- access token ----

export function hasToken() {
  return !!kvGet('supabase_token');
}

function token(): string {
  const v = kvGet('supabase_token');
  if (!v) throw new HttpError(400, 'supabase.com erişim anahtarı kayıtlı değil. Taşıma sayfasından ekle.');
  return decrypt(v);
}

async function sb<T = any>(method: string, path: string, body?: unknown, tok = token()): Promise<T> {
  const res = await fetch(`${API}/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${tok}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  if (res.status === 401) throw new HttpError(400, 'supabase.com erişim anahtarı geçersiz ya da süresi dolmuş.');
  if (!res.ok)
    throw new HttpError(502, `supabase.com ${method} ${path.split('?')[0]}: ${res.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : null) as T;
}

export async function saveToken(user: User, raw: unknown) {
  const tok = typeof raw === 'string' ? raw.trim() : '';
  if (!/^sbp_[A-Za-z0-9_]{20,}$/.test(tok))
    throw new HttpError(400, 'Anahtar "sbp_" ile başlamalı (supabase.com → Account → Access Tokens).');
  const projects = await sb<unknown[]>('GET', '/projects', undefined, tok);
  kvSet('supabase_token', encrypt(tok));
  audit(user.id, 'migration.token', '', 'saved');
  return { projects: projects.length };
}

export function removeToken(user: User) {
  db.prepare(`DELETE FROM kv WHERE key = 'supabase_token'`).run();
  audit(user.id, 'migration.token', '', 'removed');
}

export type CloudProject = {
  ref: string;
  name: string;
  region: string;
  status: string;
  createdAt: string;
  postgres: string;
};

export async function cloudProjects(): Promise<CloudProject[]> {
  const list = await sb<any[]>('GET', '/projects');
  return list.map((p) => ({
    ref: p.id ?? p.ref,
    name: p.name,
    region: p.region,
    status: p.status,
    createdAt: p.created_at,
    postgres: p.database?.version ?? '',
  }));
}

function checkRef(ref: unknown): string {
  if (typeof ref !== 'string' || !REF_RE.test(ref))
    throw new HttpError(400, 'supabase.com proje kimliği (ref) geçersiz; 20 küçük harf olmalı.');
  return ref;
}

// ---- jobs ----

type Step = { at: string; text: string; tone?: 'ok' | 'warn' | 'error' };
export type Job = {
  id: string;
  kind: 'import' | 'export';
  ref: string;
  project: string;
  status: 'running' | 'done' | 'failed';
  startedAt: string;
  finishedAt?: string;
  steps: Step[];
  todo: string[];
  error?: string;
};

const jobs = new Map<string, Job>();

function loadJobs(): Job[] {
  return JSON.parse(kvGet('migrations') ?? '[]') as Job[];
}
function persist(job: Job) {
  const all = loadJobs().filter((j) => j.id !== job.id);
  all.unshift(job);
  kvSet('migrations', JSON.stringify(all.slice(0, 20)));
}

export function listJobs(): Job[] {
  const saved = loadJobs();
  return saved.map(
    (j) =>
      jobs.get(j.id) ??
      (j.status === 'running' ? { ...j, status: 'failed', error: 'Hangar yeniden başladı; iş yarıda kaldı.' } : j),
  );
}

export function getJob(id: string): Job {
  const j = jobs.get(id) ?? listJobs().find((x) => x.id === id);
  if (!j) throw new HttpError(404, 'Taşıma işi bulunamadı.');
  return j;
}

function assertIdle() {
  for (const j of jobs.values())
    if (j.status === 'running') throw new HttpError(409, 'Başka bir taşıma sürüyor; bitmesini bekle.');
}

function startJob(
  kind: Job['kind'],
  ref: string,
  project: string,
  work: (log: (text: string, tone?: Step['tone']) => void, job: Job) => Promise<void>,
) {
  assertIdle();
  const id = `${kind === 'import' ? 'in' : 'out'}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const job: Job = {
    id,
    kind,
    ref,
    project,
    status: 'running',
    startedAt: new Date().toISOString(),
    steps: [],
    todo: [],
  };
  jobs.set(id, job);
  persist(job);
  const log = (text: string, tone?: Step['tone']) => {
    job.steps.push({ at: new Date().toISOString(), text, tone });
    persist(job);
  };
  void (async () => {
    try {
      await work(log, job);
      job.status = 'done';
      log('Taşıma bitti.', 'ok');
    } catch (e) {
      job.status = 'failed';
      job.error = (e as Error).message;
      log(`Durdu: ${job.error}`, 'error');
    } finally {
      job.finishedAt = new Date().toISOString();
      persist(job);
      jobs.delete(id);
      await (await import('./nodes.ts')).onEveryServer('DELETE', `/migrations/${id}`).catch(() => {});
    }
  })();
  return job;
}

// ---- supabase.com project details ----

type Remote = { host: string; port: number; user: string; password: string; database: string };

async function cloudDb(ref: string, password: string): Promise<Remote> {
  if (!password) throw new HttpError(400, 'supabase.com veritabanı şifresi gerekli (Project Settings → Database).');
  // Session-mode pooler: reachable over IPv4 (the direct host is IPv6 only).
  const pooler = await sb<any[]>('GET', `/projects/${ref}/config/database/pooler`).catch(() => []);
  const p = pooler.find((x) => x.database_type === 'PRIMARY') ?? pooler[0];
  if (p?.db_host)
    return {
      host: p.db_host,
      port: 5432,
      user: p.db_user ?? `postgres.${ref}`,
      password,
      database: p.db_name ?? 'postgres',
    };
  return { host: `db.${ref}.supabase.co`, port: 5432, user: 'postgres', password, database: 'postgres' };
}

async function cloudKeys(ref: string) {
  const keys = await sb<{ name: string; type?: string; api_key: string }[]>(
    'GET',
    `/projects/${ref}/api-keys?reveal=true`,
  );
  const service =
    keys.find((k) => k.type === 'secret')?.api_key ?? keys.find((k) => k.name === 'service_role')?.api_key;
  if (!service) throw new HttpError(502, 'supabase.com projesinin service anahtarı alınamadı.');
  return { url: `https://${ref}.supabase.co`, service };
}

const authHeaders = (key: string): Record<string, string> =>
  key.startsWith('sb_') ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };

// ---- Auth settings, both directions ----

const PROVIDERS = ['GOOGLE', 'GITHUB', 'APPLE', 'AZURE', 'DISCORD', 'GITLAB'];
// Hangar .env key -> supabase.com auth config field, and the value's type.
const AUTH_MAP: [string, string, 'str' | 'bool' | 'num'][] = [
  ['SITE_URL', 'site_url', 'str'],
  ['ADDITIONAL_REDIRECT_URLS', 'uri_allow_list', 'str'],
  ['DISABLE_SIGNUP', 'disable_signup', 'bool'],
  ['JWT_EXPIRY', 'jwt_exp', 'num'],
  ['ENABLE_EMAIL_SIGNUP', 'external_email_enabled', 'bool'],
  ['ENABLE_EMAIL_AUTOCONFIRM', 'mailer_autoconfirm', 'bool'],
  ['ENABLE_ANONYMOUS_USERS', 'external_anonymous_users_enabled', 'bool'],
  ...PROVIDERS.flatMap((p): [string, string, 'str' | 'bool'][] => [
    [`${p}_CLIENT_ID`, `external_${p.toLowerCase()}_client_id`, 'str'],
    [`${p}_ENABLED`, `external_${p.toLowerCase()}_enabled`, 'bool'],
  ]),
];
const SMTP_MAP: [string, string][] = [
  ['SMTP_ADMIN_EMAIL', 'smtp_admin_email'],
  ['SMTP_HOST', 'smtp_host'],
  ['SMTP_PORT', 'smtp_port'],
  ['SMTP_USER', 'smtp_user'],
  ['SMTP_PASS', 'smtp_pass'],
  ['SMTP_SENDER_NAME', 'smtp_sender_name'],
];

// ---- copying Storage files (rows travel with the database) ----

async function objectList(slug: string): Promise<{ bucket_id: string; name: string; mime: string | null }[]> {
  const r = await agent<{ rows: { bucket_id: string; name: string; mime: string | null }[] }>(
    'POST',
    `/projects/${slug}/sql`,
    {
      query: `select bucket_id, name, metadata->>'mimetype' as mime from storage.objects where name is not null order by bucket_id, name`,
      readOnly: true,
    },
    180_000,
  );
  return r.rows;
}

const objPath = (bucket: string, name: string) => [bucket, ...name.split('/')].map(encodeURIComponent).join('/');

async function copyObjects(
  list: { bucket_id: string; name: string; mime: string | null }[],
  from: { url: string; key: string },
  to: { url: string; key: string },
  log: (t: string, tone?: Step['tone']) => void,
) {
  let done = 0;
  let bytes = 0;
  const failed: string[] = [];
  let next = 0;
  let lastLog = Date.now();
  const worker = async () => {
    while (next < list.length) {
      const o = list[next++];
      const p = objPath(o.bucket_id, o.name);
      try {
        const src = await fetch(`${from.url}/storage/v1/object/authenticated/${p}`, {
          headers: authHeaders(from.key),
          signal: AbortSignal.timeout(30 * 60_000),
        });
        if (!src.ok || !src.body) throw new Error(`indirilemedi (${src.status})`);
        const len = src.headers.get('content-length');
        const put = await fetch(`${to.url}/storage/v1/object/${p}`, {
          method: 'PUT',
          headers: {
            ...authHeaders(to.key),
            'x-upsert': 'true',
            'content-type': o.mime ?? src.headers.get('content-type') ?? 'application/octet-stream',
            ...(len ? { 'content-length': len } : {}),
          },
          body: src.body,
          duplex: 'half',
          signal: AbortSignal.timeout(30 * 60_000),
        } as RequestInit);
        if (!put.ok) throw new Error(`yüklenemedi (${put.status} ${(await put.text()).slice(0, 120)})`);
        done++;
        bytes += Number(len ?? 0);
      } catch (e) {
        failed.push(`${o.bucket_id}/${o.name}: ${(e as Error).message}`);
      }
      if (Date.now() - lastLog > 15_000) {
        lastLog = Date.now();
        log(`Dosyalar: ${done}/${list.length}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  log(`Dosyalar kopyalandı: ${done}/${list.length} (${(bytes / 1e6).toFixed(1)} MB)`, failed.length ? 'warn' : 'ok');
  for (const f of failed.slice(0, 10)) log(f, 'warn');
  if (failed.length > 10) log(`…ve ${failed.length - 10} dosya daha kopyalanamadı.`, 'warn');
  return failed.length;
}

function loadReport(r: { errors: number; sample: string[] }, log: (t: string, tone?: Step['tone']) => void) {
  if (!r.errors) return log('Veritabanı yüklendi, hata yok.', 'ok');
  log(
    `Veritabanı yüklendi; ${r.errors} SQL hatası. Çoğu "zaten var" türündedir ve genelde zararsızdır. İlkler:`,
    'warn',
  );
  for (const s of r.sample.slice(0, 8)) log(s, 'warn');
}

// ---- supabase.com -> Hangar ----

export async function startImport(
  user: User,
  input: { ref?: unknown; dbPassword?: unknown; name?: unknown; slug?: unknown; domain?: unknown; server?: unknown },
) {
  assertIdle();
  const ref = checkRef(input.ref);
  const password = typeof input.dbPassword === 'string' ? input.dbPassword : '';
  const cloud = (await cloudProjects()).find((p) => p.ref === ref);
  if (!cloud) throw new HttpError(404, 'Bu erişim anahtarıyla bu supabase.com projesi görünmüyor.');
  if (cloud.status !== 'ACTIVE_HEALTHY')
    throw new HttpError(409, `supabase.com projesi çalışmıyor (${cloud.status}). Önce supabase.com'da Restore et.`);
  const remote = await cloudDb(ref, password);
  // The new project's server does the dump/load, so it is the one that has to reach supabase.com.
  const nodes = await import('./nodes.ts');
  const server = nodes.resolveServer(input.server);
  await nodes.agentOn(server, 'POST', '/migrations/check', { endpoint: remote }, 180_000).catch((e) => {
    throw new HttpError(400, `supabase.com veritabanına bağlanılamadı: ${(e as Error).message}`);
  });
  const name = typeof input.name === 'string' && input.name.trim() ? input.name : cloud.name;
  const slug =
    typeof input.slug === 'string' && input.slug
      ? input.slug
      : cloud.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^[^a-z]+|-+$/g, '')
          .slice(0, 32) || `proje-${ref.slice(0, 6)}`;
  const target = await createProject(user, { name, slug, domain: input.domain, server: server ?? undefined });
  audit(user.id, 'migration.import', target.slug, ref);

  return startJob('import', ref, target.slug, async (log, job) => {
    log(`supabase.com projesi: ${cloud.name} (${ref}, ${cloud.region}, Postgres ${cloud.postgres})`);
    log(`Hangar'da “${target.name}” projesi açılıyor…`);
    await waitForJob(target.slug);
    const p = getProject(target.slug)!;
    if (p.status !== 'running') throw new Error(`Hangar projesi açılamadı: ${p.status_message}`);
    log('Hangar projesi hazır.', 'ok');

    log("Veritabanı supabase.com'dan alınıyor (roller, şema, veri)…");
    const dump = await (
      await import('./nodes.ts')
    ).agentOn<{ sizes: Record<string, number> }>(
      p.server_id ?? null,
      'POST',
      `/migrations/${job.id}/dump`,
      { endpoint: remote },
      6 * 3600_000,
    );
    log(
      `Döküm alındı: ${Object.entries(dump.sizes)
        .map(([f, n]) => `${f} ${(n / 1e6).toFixed(1)} MB`)
        .join(', ')}`,
      'ok',
    );
    log('Hangar projesine yükleniyor…');
    loadReport(
      await (
        await import('./nodes.ts')
      ).agentOn(
        p.server_id ?? null,
        'POST',
        `/migrations/${job.id}/load`,
        { endpoint: { project: p.slug } },
        6 * 3600_000,
      ),
      log,
    );

    log('Storage dosyaları kopyalanıyor…');
    const keys = await cloudKeys(ref);
    const mine = await projectKeys(p, true);
    const list = await objectList(p.slug);
    if (list.length)
      await copyObjects(
        list,
        { url: keys.url, key: keys.service },
        { url: gatewayUrl(p), key: mine.SERVICE_ROLE_KEY },
        log,
      );
    else log("Storage'da dosya yok.");

    const platform = createSupabaseApiPlatform({ accessToken: token(), apiUrl: API });
    const list2 = await platform.functions!.listEdgeFunctions(ref);
    if (list2.length) {
      log(`${list2.length} Edge Function alınıyor…`);
      for (const f of list2) {
        try {
          const full = await platform.functions!.getEdgeFunction(ref, f.slug);
          const r = await fns.deployFunction(user, p, f.slug, {
            files: full.files,
            entrypoint: full.entrypoint_path ?? 'index.ts',
            importMapPath: full.import_map_path,
            verifyJwt: full.verify_jwt ?? true,
          });
          log(`Fonksiyon ${f.slug}: v${r.version} yayında`, 'ok');
        } catch (e) {
          log(`Fonksiyon ${f.slug} alınamadı: ${(e as Error).message}`, 'warn');
        }
      }
    }
    const secrets = (await sb<{ name: string }[]>('GET', `/projects/${ref}/secrets`))
      .map((s) => s.name)
      .filter((n) => !n.startsWith('SUPABASE_'));
    if (secrets.length)
      job.todo.push(
        `Edge Function sırlarının değerlerini gir; supabase.com bunları dışa vermiyor: ${secrets.join(', ')}`,
      );

    log('Auth ayarları aktarılıyor…');
    const cfg = await sb<Record<string, unknown>>('GET', `/projects/${ref}/config/auth`);
    const values: Record<string, string> = {};
    for (const [env, field, type] of AUTH_MAP) {
      const v = cfg[field];
      if (v === null || v === undefined) continue;
      values[env] = type === 'bool' ? String(!!v) : String(v);
    }
    for (const pr of PROVIDERS) {
      if (values[`${pr}_ENABLED`] === 'true') {
        values[`${pr}_ENABLED`] = 'false';
        job.todo.push(
          `${pr[0] + pr.slice(1).toLowerCase()} girişi: client secret'ı Auth ayarlarına girip sağlayıcıyı aç; supabase.com secret'ı dışa vermiyor. Sağlayıcıda geri dönüş adresine ${publicUrl(p)}/auth/v1/callback ekle.`,
        );
      }
    }
    if (cfg.smtp_host && !kvGet('smtp'))
      job.todo.push(
        `supabase.com'da özel SMTP vardı (${cfg.smtp_host}); Ayarlar → E-posta'dan ortak SMTP kur ya da projenin Auth ayarlarına gir.`,
      );
    await writeSettings(user, p, values);
    log('Auth ayarları aktarıldı.', 'ok');

    job.todo.push(
      `Uygulamalarda adresi ve anahtarları değiştir: URL ${publicUrl(p)}, anon/publishable anahtar projenin Bağlan sekmesinde. Kullanıcıların şifreleri geçerli; açık oturumlar yeni JWT anahtarı yüzünden bir kez çıkış yapar.`,
    );
    job.todo.push('Her şey yolundaysa supabase.com projesini duraklatabilirsin. Silmeden önce birkaç gün bekle.');
  });
}

// ---- Hangar -> supabase.com ----

export async function startExport(
  user: User,
  input: { project?: unknown; ref?: unknown; dbPassword?: unknown; force?: unknown },
) {
  assertIdle();
  const ref = checkRef(input.ref);
  const p = typeof input.project === 'string' ? getProject(input.project) : undefined;
  if (!p) throw new HttpError(404, 'Hangar projesi bulunamadı.');
  if (p.status !== 'running') throw new HttpError(409, 'Hangar projesi çalışmıyor.');
  const cloud = (await cloudProjects()).find((x) => x.ref === ref);
  if (!cloud) throw new HttpError(404, 'Bu erişim anahtarıyla bu supabase.com projesi görünmüyor.');
  if (cloud.status !== 'ACTIVE_HEALTHY') throw new HttpError(409, `supabase.com projesi çalışmıyor (${cloud.status}).`);
  const remote = await cloudDb(ref, typeof input.dbPassword === 'string' ? input.dbPassword : '');
  // Checked from the project's server: that one does the dump/load.
  await (
    await import('./nodes.ts')
  )
    .agentOn(p.server_id ?? null, 'POST', '/migrations/check', { endpoint: remote }, 180_000)
    .catch((e) => {
      throw new HttpError(400, `supabase.com veritabanına bağlanılamadı: ${(e as Error).message}`);
    });
  // The target must be empty: the load adds rows, it does not replace them.
  const [used] = await sb<{ users: number; tables: number; objects: number }[]>(
    'POST',
    `/projects/${ref}/database/query`,
    {
      query: `select (select count(*) from auth.users)::int as users, (select count(*) from pg_tables where schemaname = 'public')::int as tables, (select count(*) from storage.objects)::int as objects`,
      read_only: true,
    },
  );
  if ((used.users || used.tables || used.objects) && input.force !== true)
    throw new HttpError(
      409,
      `supabase.com projesi boş değil (${used.users} kullanıcı, public şemada ${used.tables} tablo, ${used.objects} dosya). Taşıma için yeni ve boş bir proje kullan.`,
    );
  audit(user.id, 'migration.export', p.slug, ref);

  return startJob('export', ref, p.slug, async (log, job) => {
    log(`Hangar projesi “${p.name}” → supabase.com “${cloud.name}” (${ref}, Postgres ${cloud.postgres})`);
    log('Veritabanı dökümü alınıyor…');
    const dump = await (
      await import('./nodes.ts')
    ).agentOn<{ sizes: Record<string, number> }>(
      p.server_id ?? null,
      'POST',
      `/migrations/${job.id}/dump`,
      { endpoint: { project: p.slug } },
      6 * 3600_000,
    );
    log(
      `Döküm alındı: ${Object.entries(dump.sizes)
        .map(([f, n]) => `${f} ${(n / 1e6).toFixed(1)} MB`)
        .join(', ')}`,
      'ok',
    );
    log('supabase.com veritabanına yükleniyor…');
    loadReport(
      await (
        await import('./nodes.ts')
      ).agentOn(p.server_id ?? null, 'POST', `/migrations/${job.id}/load`, { endpoint: remote }, 6 * 3600_000),
      log,
    );

    log('Storage dosyaları kopyalanıyor…');
    const keys = await cloudKeys(ref);
    const mine = await projectKeys(p, true);
    const list = await objectList(p.slug);
    if (list.length)
      await copyObjects(
        list,
        { url: gatewayUrl(p), key: mine.SERVICE_ROLE_KEY },
        { url: keys.url, key: keys.service },
        log,
      );
    else log("Storage'da dosya yok.");

    const st = await fns.functionsStatus(p);
    if (st.functions.length) {
      log(`${st.functions.length} Edge Function yayınlanıyor…`);
      const platform = createSupabaseApiPlatform({ accessToken: token(), apiUrl: API });
      for (const f of st.functions) {
        try {
          const full = await fns.getFunction(p, f.slug);
          await platform.functions!.deployEdgeFunction(ref, {
            name: f.slug,
            entrypoint_path: full.entrypoint,
            import_map_path: full.import_map_path,
            verify_jwt: full.verify_jwt ?? st.verifyJwt,
            files: full.files,
          });
          log(`Fonksiyon ${f.slug} yayında`, 'ok');
        } catch (e) {
          log(`Fonksiyon ${f.slug} yayınlanamadı: ${(e as Error).message}`, 'warn');
        }
      }
    }
    const secrets = await agent<Record<string, string>>('GET', `/projects/${p.slug}/functions-secrets/values`);
    const names = Object.keys(secrets).filter((n) => !n.startsWith('SUPABASE_'));
    if (names.length) {
      await sb(
        'POST',
        `/projects/${ref}/secrets`,
        names.map((name) => ({ name, value: secrets[name] })),
      );
      log(`Fonksiyon sırları aktarıldı: ${names.join(', ')}`, 'ok');
    }

    log('Auth ayarları aktarılıyor…');
    const env = await agent<Record<string, string>>('POST', `/projects/${p.slug}/values`, {
      keys: [...AUTH_MAP.map(([k]) => k), ...SMTP_MAP.map(([k]) => k), ...PROVIDERS.map((x) => `${x}_SECRET`)],
    });
    const patch: Record<string, unknown> = {};
    for (const [k, field, type] of AUTH_MAP) {
      const v = env[k];
      if (v === undefined || v === '') continue;
      if (type === 'num' && !Number.isFinite(Number(v))) continue;
      patch[field] = type === 'bool' ? v === 'true' : type === 'num' ? Number(v) : v;
    }
    for (const pr of PROVIDERS)
      if (env[`${pr}_SECRET`] && !/^fake_/.test(env[`${pr}_SECRET`]))
        patch[`external_${pr.toLowerCase()}_secret`] = env[`${pr}_SECRET`];
    for (const pr of PROVIDERS)
      if (patch[`external_${pr.toLowerCase()}_enabled`] === false)
        delete patch[`external_${pr.toLowerCase()}_client_id`];
    const smtpOn = env.SMTP_HOST && env.SMTP_HOST !== 'supabase-mail' && !/^fake_/.test(env.SMTP_PASS ?? '');
    if (smtpOn) for (const [k, field] of SMTP_MAP) if (env[k]) patch[field] = env[k];
    try {
      await sb('PATCH', `/projects/${ref}/config/auth`, patch);
      log('Auth ayarları aktarıldı.', 'ok');
    } catch (e) {
      log(`Auth ayarlarının bir kısmı aktarılamadı: ${(e as Error).message}`, 'warn');
      job.todo.push('supabase.com → Authentication ayarlarını kontrol et.');
    }
    for (const pr of PROVIDERS)
      if (patch[`external_${pr.toLowerCase()}_enabled`] === true)
        job.todo.push(
          `${pr[0] + pr.slice(1).toLowerCase()} girişi: sağlayıcıda geri dönüş adresine https://${ref}.supabase.co/auth/v1/callback ekle.`,
        );
    job.todo.push(
      `Uygulamalarda adresi ve anahtarları değiştir: URL https://${ref}.supabase.co, anahtarlar supabase.com → Project Settings → API Keys.`,
    );
    job.todo.push('Kullanıcıların şifreleri geçerli; açık oturumlar yeni JWT anahtarı yüzünden bir kez çıkış yapar.');
  });
}
