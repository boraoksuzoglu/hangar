// The client's IP address: used for trusted-IP login without 2FA, the
// 2FA-setup gate, fresh re-auth, the per-IP login limit and the audit log.
//
// A client can send X-Real-IP / X-Forwarded-For itself, so they are only
// believed when the request comes from a proxy that sets them:
//   - Hangar's own proxy (HANGAR_PROXY_MODE nginx or caddy) on this machine:
//     the TCP peer is loopback, and the managed configs overwrite X-Real-IP
//     with the real client (behind Cloudflare: nginx realip / Caddy
//     trusted_proxies resolve that first);
//   - a proxy listed in HANGAR_TRUSTED_PROXIES (IPs or CIDRs, comma
//     separated; for HANGAR_PROXY_MODE=none behind your own proxy): the
//     right-most X-Forwarded-For address that is not itself a listed proxy,
//     else X-Real-IP.
// Otherwise the socket's address is the client.

import net from 'node:net';

export type IpTrust = { proxyMode: string; trusted: net.BlockList | null };

/** HANGAR_TRUSTED_PROXIES: null when empty; throws on an entry that is not an IP or CIDR. */
export function parseTrustedProxies(v: string | undefined): net.BlockList | null {
  const list = (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!list.length) return null;
  const bl = new net.BlockList();
  for (const x of list) {
    const [ip, p] = x.split('/');
    const type = net.isIPv4(ip) ? 'ipv4' : net.isIPv6(ip) ? 'ipv6' : null;
    const max = type === 'ipv4' ? 32 : 128;
    const prefix = p === undefined ? max : Number(p);
    if (!type || !Number.isInteger(prefix) || prefix < 0 || prefix > max)
      throw new Error(`HANGAR_TRUSTED_PROXIES: "${x}" is not an IP address or CIDR range`);
    bl.addSubnet(ip, prefix, type);
  }
  return bl;
}

// ::ffff:1.2.3.4 (a dual-stack socket) is 1.2.3.4.
const plain = (ip: string) => {
  const s = ip.trim().replace(/^\[|\]$/g, '');
  return /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(s) ? s.slice(7) : s;
};
const isLoopback = (ip: string) => (net.isIPv4(ip) ? ip.startsWith('127.') : ip === '::1');

export function clientIp(
  peerRaw: string | undefined,
  header: (name: string) => string | undefined,
  t: IpTrust,
): string {
  const peer = plain(peerRaw ?? '');
  if (!net.isIP(peer)) return 'local';
  const real = plain(header('x-real-ip') ?? '');
  if ((t.proxyMode === 'nginx' || t.proxyMode === 'caddy') && isLoopback(peer)) return net.isIP(real) ? real : peer;
  const listed = (ip: string) => !!t.trusted?.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');
  if (!listed(peer)) return peer;
  const xff = (header('x-forwarded-for') ?? '').split(',').map(plain).filter(Boolean);
  for (let i = xff.length - 1; i >= 0; i--) {
    if (!net.isIP(xff[i])) break;
    if (!listed(xff[i])) return xff[i];
  }
  return net.isIP(real) ? real : peer;
}
