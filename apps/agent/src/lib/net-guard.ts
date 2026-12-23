// Outbound requests to addresses a user typed (hangar_check_url, notification
// webhooks, uptime monitors). The core and the agents run on the host
// network, so such a request could otherwise reach this machine's own ports,
// the private network or the cloud metadata service.
//
// guardedFetch:
//   - http(s) only, port 80, 443 or 1024+, no user:password in the URL;
//   - the name is resolved once, every address is checked, and the
//     connection goes to a checked address (no second lookup, so no DNS
//     rebinding between the check and the request);
//   - refused: loopback, private, link-local, CGNAT, multicast, reserved,
//     documentation and benchmark ranges, IPv4-mapped/compatible IPv6,
//     NAT64, 6to4, Teredo, ULA, site-local; local-only names (localhost,
//     *.local, *.internal, single-label names);
//   - redirects are not followed unless asked; each hop is checked again.
// `allow` (HANGAR_NOTIFY_ALLOW_PRIVATE, HANGAR_UPTIME_ALLOW_PRIVATE) is the
// operator's explicit opt-in for hosts (or everything) that may be private.

import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/** "true"/"1"/"*" (any host) or a comma list of hosts that may be local/private. */
export type Allow = { all: boolean; hosts: Set<string> };
export function parseAllow(v: string | undefined): Allow {
  const s = (v ?? '').trim().toLowerCase();
  if (s === 'true' || s === '1' || s === '*') return { all: true, hosts: new Set() };
  return {
    all: false,
    hosts: new Set(
      s
        .split(',')
        .map((x) => x.trim().replace(/^\[|\]$/g, ''))
        .filter(Boolean),
    ),
  };
}
export const NO_ALLOW: Allow = { all: false, hosts: new Set() };
// Lower case, no IPv6 brackets, no trailing dot ("localhost." is localhost).
const bare = (host: string) =>
  host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
export const allowedHost = (host: string, a: Allow | undefined) => !!a && (a.all || a.hosts.has(bare(host)));

// Two lists: a BlockList also matches IPv4 addresses against IPv6 rules
// (as ::ffff:a.b.c.d), which would make ::ffff:0:0/96 block every IPv4 address.
const BLOCKED4 = new net.BlockList();
const BLOCKED6 = new net.BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT (also Alibaba's metadata 100.100.100.200)
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata 169.254.169.254
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
] as const)
  BLOCKED4.addSubnet(a, p, 'ipv4');
for (const [a, p] of [
  ['::', 96], // unspecified, loopback, IPv4-compatible
  ['::ffff:0:0', 96], // IPv4-mapped (also checked by their IPv4 address)
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48], // local NAT64
  ['100::', 64], // discard
  ['2001::', 23], // IETF protocol assignments (Teredo 2001::/32 included)
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4 (embeds an IPv4 address)
  ['3fff::', 20], // documentation
  ['5f00::', 16], // SRv6 SIDs
  ['fc00::', 7], // unique local (ULA), incl. fd00:ec2::254 metadata
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
] as const)
  BLOCKED6.addSubnet(a, p, 'ipv6');

// The 16 bytes of an IPv6 address (null when it is not one).
function v6Bytes(ip: string): number[] | null {
  if (!net.isIPv6(ip)) return null;
  let s = ip;
  const tail: number[] = [];
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    tail.push(...dotted[1].split('.').map(Number));
    s = s.slice(0, -dotted[1].length) + '0:0';
  }
  const [head, rest] = s.split('::');
  const part = (x: string | undefined) => (x ? x.split(':').filter((y) => y !== '') : []);
  const h = part(head);
  const r = rest === undefined ? [] : part(rest);
  const groups = [...h, ...Array(8 - h.length - r.length).fill('0'), ...r].map((g) => parseInt(g, 16));
  const bytes = groups.flatMap((g) => [g >> 8, g & 0xff]);
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes;
}

/** True for any address a user-given URL may not reach (and for anything that is not an IP). */
export function isBlockedIp(raw: string): boolean {
  const ip = bare(raw);
  if (ip.includes('%')) return true; // zone index: link-local by definition
  if (net.isIPv4(ip)) return BLOCKED4.check(ip, 'ipv4');
  const b = v6Bytes(ip);
  if (!b) return true;
  // ::ffff:a.b.c.d in any spelling ([::ffff:7f00:1] is 127.0.0.1).
  if (b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) return true;
  return BLOCKED6.check(ip, 'ipv6');
}

// Names that only mean something on this machine or network.
const localName = (host: string) =>
  host === 'localhost' ||
  /\.(localhost|local|internal|intranet|lan|home|corp|home\.arpa|localdomain)$/.test(host) ||
  (!host.includes('.') && !net.isIP(host));

export class BlockedUrlError extends Error {
  // invalid | scheme | https | credentials | port | local | private | dns
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
    this.name = 'BlockedUrlError';
  }
}

type Lookup = (host: string, opts: { all: true }) => Promise<{ address: string; family: number }[]>;

export type Policy = {
  allow?: Allow;
  /** http:// only for allowed hosts (notifications). */
  requireHttps?: boolean;
  /** The resolver (tests). */
  lookup?: Lookup;
};

/** Parses and checks a URL without resolving it; throws BlockedUrlError. */
export function checkUrl(raw: string, policy: Policy = {}): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new BlockedUrlError('invalid', 'invalid URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    throw new BlockedUrlError('scheme', 'only http(s) URLs are allowed');
  // The URL parser has already normalised the host (0x7f.1, 2130706433, 0177.0.0.1 -> 127.0.0.1; [::ffff:127.0.0.1] -> [::ffff:7f00:1]).
  const host = bare(u.hostname);
  const allowed = allowedHost(host, policy.allow);
  if (policy.requireHttps && u.protocol !== 'https:' && !allowed)
    throw new BlockedUrlError('https', 'https:// required');
  if (u.username || u.password) throw new BlockedUrlError('credentials', 'no user name or password in the URL');
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  if (!allowed && port !== 80 && port !== 443 && port < 1024)
    throw new BlockedUrlError('port', `port ${port} is not allowed (80, 443 or 1024 and up)`);
  if (allowed) return u;
  if (net.isIP(host) ? isBlockedIp(host) : localName(host))
    throw new BlockedUrlError('local', 'local and private addresses are not allowed');
  return u;
}

export type Resolved = { address: string; family: 4 | 6 };

/** The addresses a checked URL's host resolves to, every one of them public (or allowed). */
export async function resolveChecked(u: URL, policy: Policy = {}): Promise<Resolved[]> {
  const lookup: Lookup = policy.lookup ?? ((h, o) => dns.lookup(h, o));
  const host = bare(u.hostname);
  if (net.isIP(host)) return [{ address: host, family: net.isIPv6(host) ? 6 : 4 }];
  let addrs: Resolved[];
  try {
    addrs = (await lookup(host, { all: true })).map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
  } catch {
    addrs = [];
  }
  if (!addrs.length) throw new BlockedUrlError('dns', `${host} does not resolve`);
  // Every address must be public: one private answer among public ones is refused too.
  if (!allowedHost(host, policy.allow) && addrs.some((a) => isBlockedIp(a.address)))
    throw new BlockedUrlError('private', `${host} resolves to a local or private address`);
  return addrs;
}

export type GuardedInit = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  /** Redirects to follow (each target checked again); 0 returns the 3xx answer. */
  maxRedirects?: number;
  /** Body bytes kept; the rest is dropped. */
  maxBytes?: number;
};

const NULL_BODY = new Set([101, 103, 204, 205, 304]);

// One request to a checked address: the socket connects only to `addrs`
// (custom lookup, also used for happy eyeballs); TLS still verifies the name.
function requestPinned(
  u: URL,
  addrs: Resolved[],
  init: GuardedInit,
  signal: AbortSignal,
): Promise<{ status: number; statusText: string; headers: Headers; body: Buffer; truncated: boolean }> {
  const lib = u.protocol === 'https:' ? https : http;
  const maxBytes = init.maxBytes ?? 5_000_000;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      u,
      {
        method: init.method ?? 'GET',
        headers: {
          ...(init.headers ?? {}),
          ...(init.body !== undefined ? { 'content-length': String(Buffer.byteLength(init.body)) } : {}),
        },
        agent: false,
        signal,
        lookup: ((_host: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) => {
          if (opts?.all) cb(null, addrs);
          else cb(null, addrs[0].address, addrs[0].family);
        }) as unknown as net.LookupFunction,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        res.on('data', (c: Buffer) => {
          if (size >= maxBytes) {
            truncated = true;
            res.destroy();
            return;
          }
          chunks.push(c);
          size += c.length;
        });
        const finish = () => {
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            for (const x of Array.isArray(v) ? v : v === undefined ? [] : [v]) {
              try {
                headers.append(k, x);
              } catch {}
            }
          }
          const body = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            statusText: res.statusMessage ?? '',
            headers,
            body: truncated ? body.subarray(0, maxBytes) : body,
            truncated,
          });
        };
        res.on('end', finish);
        res.on('close', () => (truncated ? finish() : undefined));
        res.on('error', (e) => (truncated ? finish() : reject(e)));
      },
    );
    req.on('error', reject);
    req.end(init.body);
  });
}

/**
 * fetch() for user-given URLs (see the top of this file). Resolves with a
 * standard Response and the URL it came from. Network errors reject like
 * fetch's (TypeError with `cause`), a timeout with a TimeoutError, a refused
 * address with BlockedUrlError.
 */
export async function guardedFetch(
  raw: string,
  init: GuardedInit = {},
  policy: Policy = {},
): Promise<{ res: Response; url: string; truncated: boolean }> {
  const signal = AbortSignal.timeout(init.timeoutMs ?? 15_000);
  let url = raw;
  let method = (init.method ?? 'GET').toUpperCase();
  let body = init.body;
  for (let hop = 0; ; hop++) {
    const u = checkUrl(url, policy);
    const addrs = await resolveChecked(u, policy);
    let r: Awaited<ReturnType<typeof requestPinned>>;
    try {
      r = await requestPinned(u, addrs, { ...init, method, body }, signal);
    } catch (e) {
      if (signal.aborted) throw signal.reason;
      throw new TypeError('fetch failed', { cause: e });
    }
    const loc = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && loc && hop < (init.maxRedirects ?? 0)) {
      url = new URL(loc, u).toString();
      if (r.status === 303 || ((r.status === 301 || r.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
      }
      continue;
    }
    if (r.status < 200 || r.status > 599)
      throw new TypeError('fetch failed', { cause: new Error(`unexpected HTTP status ${r.status}`) });
    const payload = NULL_BODY.has(r.status) || method === 'HEAD' ? null : new Uint8Array(r.body);
    let res: Response;
    try {
      res = new Response(payload, { status: r.status, statusText: r.statusText, headers: r.headers });
    } catch {
      res = new Response(payload, { status: r.status, headers: r.headers });
    }
    return { res, url: u.toString(), truncated: r.truncated };
  }
}
