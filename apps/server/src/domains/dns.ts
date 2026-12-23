// DNS for project, app and service addresses.
//
// - check: does the name already point at this server (directly, or through
//   Cloudflare's proxy)? If not, what record to add, and where.
// - Cloudflare: with an API token (DNS edit + Zone read), Hangar adds the
//   record itself when an address is created and removes the records it
//   added when the address goes away. Records it did not add are never
//   changed.

import { Resolver } from 'node:dns/promises';
import { audit, db, kvGet, kvSet, type User } from '../lib/db.ts';
import { decrypt, encrypt } from '../users/security.ts';
import { HttpError } from '../lib/errors.ts';
import { config } from '../lib/config.ts';
import { heldBack, inRehearsal } from '../backups/rehearsal.ts';

const CF_API = config.cloudflareApi;
const COMMENT = 'Hangar';

// One click to a pre-filled token form (DNS edit + Zone read, all zones).
export const TOKEN_URL =
  'https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=' +
  encodeURIComponent(
    JSON.stringify([
      { key: 'dns', type: 'edit' },
      { key: 'zone', type: 'read' },
    ]),
  ) +
  '&accountId=*&zoneId=all&name=Hangar%20DNS';
export const dashboardUrl = (zone: string) => `https://dash.cloudflare.com/?to=/:account/${zone}/dns/records`;

// ---- this server's public addresses ----

let ipCache: { v4: string | null; v6: string | null; at: number } | null = null;

async function traceIp(url: string): Promise<string | null> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
    return /^ip=(.+)$/m.exec(await r.text())?.[1].trim() ?? null;
  } catch {
    return null;
  }
}

export async function serverIps(): Promise<{ v4: string | null; v6: string | null }> {
  const env4 = config.publicIp;
  const env6 = config.publicIpv6;
  // While the core runs elsewhere, what it would see is that server's address.
  if (env4 || env6 || config.coreOn) return { v4: env4 || null, v6: env6 || null };
  if (ipCache && Date.now() - ipCache.at < 3600_000) return ipCache;
  const [v4, v6] = await Promise.all([
    traceIp('https://1.1.1.1/cdn-cgi/trace'),
    traceIp('https://[2606:4700:4700::1111]/cdn-cgi/trace'),
  ]);
  ipCache = { v4, v6: v6 && v6.includes(':') ? v6 : null, at: Date.now() };
  return ipCache;
}

// ---- Cloudflare's proxy addresses (cloudflare.com/ips) ----

const CF_V4 = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
];
const CF_V6 = [
  '2400:cb00:',
  '2606:4700:',
  '2803:f800:',
  '2405:b500:',
  '2405:8100:',
  '2a06:98c',
  '2a06:98d',
  '2a06:98e',
  '2a06:98f',
  '2c0f:f248:',
];
const v4num = (ip: string) => ip.split('.').reduce((n, x) => n * 256 + Number(x), 0);
export function isCloudflareIp(ip: string) {
  if (ip.includes(':')) return CF_V6.some((p) => ip.toLowerCase().startsWith(p));
  const n = v4num(ip);
  return CF_V4.some((c) => {
    const [base, bits] = c.split('/');
    const size = 2 ** (32 - Number(bits));
    const start = v4num(base);
    return n >= start && n < start + size;
  });
}

// ---- public DNS ----

const resolver = new Resolver({ timeout: 3000, tries: 2 });
resolver.setServers(config.dnsServers);

async function lookup(domain: string) {
  const safe = <T>(p: Promise<T[]>) => p.catch(() => [] as T[]);
  const [a, aaaa, cname] = await Promise.all([
    safe(resolver.resolve4(domain)),
    safe(resolver.resolve6(domain)),
    safe(resolver.resolveCname(domain)),
  ]);
  return { a, aaaa, cname };
}

// ---- Cloudflare API ----

type Stored = { tokenEnc: string; proxied: boolean };
type Zone = { id: string; name: string; account: string };
type Rec = { id: string; type: string; name: string; content: string; proxied: boolean; comment?: string | null };

const stored = (): Stored | null => {
  const raw = kvGet('cloudflare');
  return raw ? (JSON.parse(raw) as Stored) : null;
};

async function cf<T = any>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
  // A rehearsal copy reads, but never changes the live zone.
  if (method !== 'GET' && inRehearsal()) throw new HttpError(409, 'REHEARSAL_ACTIVE');
  const tok = token ?? (stored() ? decrypt(stored()!.tokenEnc) : '');
  if (!tok) throw new HttpError(400, 'CLOUDFLARE_TOKEN_NOT_SAVED');
  const res = await fetch(`${CF_API}/client/v4${path}`, {
    method,
    headers: { Authorization: `Bearer ${tok}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const j = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    result?: T;
    errors?: { message: string }[];
    result_info?: { total_pages?: number };
  };
  if (!res.ok || j.success === false) {
    const msg = j.errors?.map((e) => e.message).join('; ') || `HTTP ${res.status}`;
    throw new HttpError(res.status === 401 || res.status === 403 ? 400 : 502, 'CLOUDFLARE_API_ERROR', { detail: msg });
  }
  return (path.startsWith('/zones?') ? { list: j.result, pages: j.result_info?.total_pages ?? 1 } : j.result) as T;
}

let zoneCache: { zones: Zone[]; at: number } | null = null;

async function listZones(token?: string): Promise<Zone[]> {
  const out: Zone[] = [];
  for (let page = 1; page <= 20; page++) {
    const r = await cf<{ list: any[]; pages: number }>('GET', `/zones?per_page=50&page=${page}`, undefined, token);
    out.push(...r.list.map((z) => ({ id: z.id, name: z.name, account: z.account?.name ?? '' })));
    if (page >= r.pages) break;
  }
  return out;
}

export async function zones(): Promise<Zone[]> {
  if (!stored()) return [];
  if (zoneCache && Date.now() - zoneCache.at < 5 * 60_000) return zoneCache.zones;
  zoneCache = { zones: await listZones(), at: Date.now() };
  return zoneCache.zones;
}

async function zoneFor(domain: string): Promise<Zone | null> {
  const list = await zones().catch(() => []);
  return (
    list
      .filter((z) => domain === z.name || domain.endsWith(`.${z.name}`))
      .sort((a, b) => b.name.length - a.name.length)[0] ?? null
  );
}

const records = (z: Zone, name: string) =>
  cf<Rec[]>('GET', `/zones/${z.id}/dns_records?name=${encodeURIComponent(name)}&per_page=100`);

// ---- settings ----

export function cloudflareView() {
  const s = stored();
  return { configured: !!s, proxied: s?.proxied ?? true, tokenUrl: TOKEN_URL };
}

export async function saveCloudflare(user: User, input: { token?: unknown; proxied?: unknown }) {
  const cur = stored();
  const token = typeof input.token === 'string' ? input.token.trim() : '';
  const proxied = input.proxied !== false;
  if (!token && !cur) throw new HttpError(400, 'CLOUDFLARE_TOKEN_REQUIRED');
  if (token && !/^[A-Za-z0-9_-]{30,}$/.test(token)) throw new HttpError(400, 'CLOUDFLARE_TOKEN_FORMAT');
  let found: Zone[] | null = null;
  if (token) {
    found = await listZones(token);
    if (!found.length) throw new HttpError(400, 'CLOUDFLARE_TOKEN_NO_ZONES');
  }
  kvSet('cloudflare', JSON.stringify({ tokenEnc: token ? encrypt(token) : cur!.tokenEnc, proxied } satisfies Stored));
  zoneCache = found ? { zones: found, at: Date.now() } : null;
  verified.clear();
  audit(user.id, 'dns.cloudflare', '', token ? `token saved, ${found!.length} zones` : `proxied=${proxied}`);
  return { ...cloudflareView(), zones: (found ?? (await zones())).map((z) => z.name) };
}

export function removeCloudflare(user: User) {
  db.prepare(`DELETE FROM kv WHERE key IN ('cloudflare', 'dns_records')`).run();
  zoneCache = null;
  verified.clear();
  audit(user.id, 'dns.cloudflare', '', 'removed');
}

// ---- checking one name ----

export type DnsCheck = {
  domain: string;
  state: 'ok' | 'proxied' | 'wrong' | 'missing' | 'auto';
  message: string;
  found: string[];
  ips: { v4: string | null; v6: string | null };
  zone: string;
  name: string;
  cloudflare: { zone: string; dashboard: string } | null;
  managed: boolean;
};

// Registrable part of a name when Cloudflare does not tell us.
const TWO_LEVEL = new Set([
  'com.tr',
  'net.tr',
  'org.tr',
  'gen.tr',
  'biz.tr',
  'web.tr',
  'edu.tr',
  'gov.tr',
  'av.tr',
  'co.uk',
  'org.uk',
  'me.uk',
  'com.au',
  'net.au',
  'co.nz',
  'co.jp',
  'com.br',
  'com.mx',
  'co.za',
  'com.cn',
  'com.de',
  'co.in',
  'co.il',
]);
function guessZone(domain: string) {
  const parts = domain.split('.');
  const two = parts.slice(-2).join('.');
  return TWO_LEVEL.has(two) && parts.length > 2 ? parts.slice(-3).join('.') : two;
}
const relName = (domain: string, zone: string) => (domain === zone ? '@' : domain.slice(0, -(zone.length + 1)));

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// `server`: the server the address will be served by (a joined one's name);
// default the main one.
export async function checkDns(raw: unknown, server?: unknown): Promise<DnsCheck> {
  const domain = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/\.$/, '') : '';
  if (!DOMAIN_RE.test(domain)) throw new HttpError(400, 'DOMAIN_INVALID');
  const nodes = await import('../servers/nodes.ts');
  const id = server ? nodes.resolveServer(server) : null;
  const [ips, found, z] = await Promise.all([
    id ? Promise.resolve({ ...nodes.serverIps(id), at: Date.now() }) : serverIps(),
    lookup(domain),
    zoneFor(domain),
  ]);
  const zone = z?.name ?? guessZone(domain);
  const base = {
    domain,
    found: [...found.cname.map((c) => `CNAME ${c}`), ...found.a, ...found.aaaa],
    ips,
    zone,
    name: relName(domain, zone),
    cloudflare: z ? { zone: z.name, dashboard: dashboardUrl(z.name) } : null,
    managed: !!z,
  };
  const mine = (ips.v4 && found.a.includes(ips.v4)) || (ips.v6 && found.aaaa.includes(ips.v6));
  if (mine) return { ...base, state: 'ok', message: 'Points to this server.' };
  const all = [...found.a, ...found.aaaa];
  if (all.length && all.every(isCloudflareIp)) {
    if (z) {
      const target = await cloudflareTarget(z, domain);
      if (target && (target === ips.v4 || target === ips.v6))
        return { ...base, state: 'ok', message: 'Points to this server through the Cloudflare proxy.' };
      if (target)
        return { ...base, state: 'wrong', message: `The Cloudflare record points somewhere else (${target}).` };
    }
    return {
      ...base,
      state: 'proxied',
      message: `Behind the Cloudflare proxy. Make sure the Cloudflare record points to ${ips.v4 ?? ips.v6 ?? "this server's IP"}${id ? ` (${nodes.serverName(id)})` : ''}. If a wildcard (*) record points to the main server, add a separate record for this domain.`,
    };
  }
  if (all.length || found.cname.length) {
    if (z && (await hangarOwns(domain)))
      return { ...base, state: 'auto', message: 'The record will be updated automatically.' };
    return { ...base, state: 'wrong', message: `Points somewhere else (${base.found.join(', ')}).` };
  }
  if (z) {
    // Not visible publicly yet; Cloudflare itself knows.
    const target = await cloudflareTarget(z, domain);
    if (target && (target === ips.v4 || target === ips.v6))
      return {
        ...base,
        state: 'ok',
        message: 'The Cloudflare record points to this server; the change is propagating.',
      };
    if (target && !(await hangarOwns(domain)))
      return { ...base, state: 'wrong', message: `The Cloudflare record points somewhere else (${target}).` };
    return {
      ...base,
      state: 'auto',
      message: `No record yet; it will be created automatically in Cloudflare under ${z.name}.`,
    };
  }
  return { ...base, state: 'missing', message: 'No DNS record.' };
}

// What the name points at inside Cloudflare (exact record, else wildcard).
async function cloudflareTarget(z: Zone, domain: string): Promise<string | null> {
  const exact = (await records(z, domain).catch(() => [])).find((r) => r.type === 'A' || r.type === 'AAAA');
  if (exact) return exact.content;
  const parent = domain.split('.').slice(1).join('.');
  if (parent.length >= z.name.length) {
    const wild = (await records(z, `*.${parent}`).catch(() => [])).find((r) => r.type === 'A' || r.type === 'AAAA');
    if (wild) return wild.content;
  }
  return null;
}

// ---- keeping records in step with the addresses ----

type Owned = Record<string, { zoneId: string; ids: string[] }>;
const owned = (): Owned => JSON.parse(kvGet('dns_records') ?? '{}') as Owned;
const saveOwned = (o: Owned) => kvSet('dns_records', JSON.stringify(o));
async function hangarOwns(domain: string) {
  return !!owned()[domain];
}

const verified = new Map<string, number>();
const status = new Map<string, { state: 'ok' | 'error'; message: string; at: string }>();

export function dnsStatus(domain: string) {
  return status.get(domain) ?? null;
}

/**
 * Failover changes the records of the addresses it protects itself (from the
 * server that took over, without the panel). It gets the token for that.
 */
export function cloudflareAccess() {
  const s = stored();
  return s ? { api: CF_API, token: decrypt(s.tokenEnc), proxied: s.proxied } : null;
}

/** An address failover let go of: the records it made are Hangar's again. */
export async function adoptRecords(domain: string) {
  const own = owned();
  const z = stored() ? await zoneFor(domain) : null;
  if (!z || !own[domain]) return;
  own[domain] = {
    zoneId: z.id,
    ids: (await records(z, domain)).filter((r) => r.comment === COMMENT).map((r) => r.id),
  };
  saveOwned(own);
  verified.delete(domain);
}

// Called by syncProxy with every address Hangar serves.
// `elsewhere`: domains served by a joined server, with that server's addresses.
export async function syncDns(
  domains: string[],
  elsewhere: Map<string, { v4: string | null; v6: string | null }> = new Map(),
  leave: Set<string> = new Set(),
) {
  const s = stored();
  if (!s) return;
  if (inRehearsal()) return heldBack('Cloudflare DNS changes');
  const mainIps = await serverIps();
  if (!mainIps.v4 && !mainIps.v6 && !elsewhere.size) return;
  const own = owned();
  const want = new Set(domains.filter((d) => d !== config.panelHost));

  for (const domain of want) {
    if (leave.has(domain)) continue;
    const ips = elsewhere.get(domain) ?? mainIps;
    if (!ips.v4 && !ips.v6) continue;
    if (Date.now() - (verified.get(domain) ?? 0) < 10 * 60_000) continue;
    try {
      const z = await zoneFor(domain);
      if (!z) {
        verified.set(domain, Date.now());
        continue;
      }
      const recs = (await records(z, domain)).filter((r) => ['A', 'AAAA', 'CNAME'].includes(r.type));
      const mineIds = new Set(own[domain]?.ids ?? []);
      if (recs.length && !recs.every((r) => mineIds.has(r.id))) {
        // The user's own record: leave it alone.
        verified.set(domain, Date.now());
        status.set(domain, { state: 'ok', message: 'you have your own record', at: new Date().toISOString() });
        continue;
      }
      if (!recs.length && !own[domain]) {
        // A wildcard that already points here is enough.
        const target = await cloudflareTarget(z, domain);
        if (target && (target === ips.v4 || target === ips.v6)) {
          verified.set(domain, Date.now());
          continue;
        }
      }
      const ids: string[] = [];
      for (const [type, content] of [
        ['A', ips.v4],
        ['AAAA', ips.v6],
      ] as const) {
        const cur = recs.find((r) => r.type === type);
        if (!content) {
          if (cur) await cf('DELETE', `/zones/${z.id}/dns_records/${cur.id}`);
          continue;
        }
        const body = { type, name: domain, content, proxied: s.proxied, ttl: 1, comment: COMMENT };
        if (cur && cur.content === content && cur.proxied === s.proxied) ids.push(cur.id);
        else if (cur) ids.push((await cf<Rec>('PATCH', `/zones/${z.id}/dns_records/${cur.id}`, body)).id);
        else {
          ids.push((await cf<Rec>('POST', `/zones/${z.id}/dns_records`, body)).id);
          audit(null, 'dns.record', domain, `${type} ${content}${s.proxied ? ' (proxied)' : ''}`);
        }
      }
      own[domain] = { zoneId: z.id, ids };
      saveOwned(own);
      verified.set(domain, Date.now());
      status.set(domain, {
        state: 'ok',
        message: 'Cloudflare record created automatically',
        at: new Date().toISOString(),
      });
    } catch (e) {
      status.set(domain, { state: 'error', message: (e as Error).message, at: new Date().toISOString() });
    }
  }

  // Addresses that are gone: remove only the records Hangar added.
  for (const [domain, o] of Object.entries(own)) {
    if (want.has(domain)) continue;
    try {
      for (const id of o.ids)
        await cf('DELETE', `/zones/${o.zoneId}/dns_records/${id}`).catch((e) => {
          if (!/not found|81044/i.test((e as Error).message)) throw e;
        });
      delete own[domain];
      saveOwned(own);
      verified.delete(domain);
      status.delete(domain);
      audit(null, 'dns.record', domain, 'removed');
    } catch (e) {
      status.set(domain, {
        state: 'error',
        message: `silinemedi: ${(e as Error).message}`,
        at: new Date().toISOString(),
      });
    }
  }
}

export async function dnsOverview() {
  const s = stored();
  const own = owned();
  let zoneNames: string[] = [];
  let error: string | null = null;
  if (s) zoneNames = (await zones().catch((e) => ((error = (e as Error).message), []))).map((z) => z.name);
  const ips = await serverIps();
  const nodes = await import('../servers/nodes.ts');
  return {
    ...cloudflareView(),
    zones: zoneNames,
    error,
    ips,
    // Every server's addresses: an address has to point at the server that serves it.
    // name '' = the main one.
    servers: [
      { name: '', label: nodes.mainLabel(), online: true, v4: ips.v4, v6: ips.v6 },
      ...nodes.listServers().map((x) => ({
        name: x.name,
        label: x.name,
        online: x.online,
        v4: x.info.ipv4 ?? null,
        v6: x.info.ipv6 ?? null,
      })),
    ],
    records: Object.keys(own)
      .sort()
      .map((d) => ({ domain: d, status: status.get(d) ?? null })),
    problems: [...status.entries()]
      .filter(([, v]) => v.state === 'error')
      .map(([domain, v]) => ({ domain, message: v.message })),
  };
}
