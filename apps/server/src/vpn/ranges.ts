// Addresses inside a VPN. The server has the first one, devices follow it,
// and what they can reach gets addresses from the end of the range.

import crypto from 'node:crypto';
import net from 'node:net';
import { inRange, networkOf } from '../../../agent/src/vpn/types.ts';

const PRIVATE = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];

const toNumber = (ip: string) => ip.split('.').reduce((n, x) => n * 256 + Number(x), 0);
const toIp = (n: number) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');

/** Away from what homes and Docker use (192.168.x, 10.0.x, 172.16-31.x). */
export const randomRange = () => `10.${64 + crypto.randomInt(64)}.${crypto.randomInt(256)}.1/24`;

/** A range of private IPv6 addresses nobody else has (RFC 4193): its first address. */
export function randomRange6() {
  const h = crypto.randomBytes(7).toString('hex');
  return `fd${h.slice(0, 2)}:${h.slice(2, 6)}:${h.slice(6, 10)}:${h.slice(10, 14)}::1`;
}

/** The server's address with its range, "10.70.1.1/24", or null. A range alone (10.70.1.0/24) gives its first address. */
export function parseRange(input: string): string | null {
  const [ip = '', bits = '24'] = input.trim().split('/');
  const n = Number(bits);
  if (!net.isIPv4(ip) || !/^\d{1,2}$/.test(bits) || n < 16 || n > 29) return null;
  const given = `${ip}/${n}`;
  const base = networkOf(given).split('/')[0];
  if (!PRIVATE.some((p) => inRange(ip, p) && n >= Number(p.split('/')[1]))) return null;
  const last = toNumber(base) + 2 ** (32 - n) - 1;
  if (toNumber(ip) === last) return null;
  return ip === base ? `${toIp(toNumber(base) + 1)}/${n}` : given;
}

/** The next free address: from the start for a device, from the end for a target. */
export function freeAddress(address: string, taken: Iterable<string>, from: 'start' | 'end'): string | null {
  const [ip, bits] = address.split('/');
  const used = new Set([...taken, ip]);
  const base = toNumber(networkOf(address).split('/')[0]);
  const count = 2 ** (32 - Number(bits)) - 2;
  for (let i = 1; i <= count; i++) {
    const a = toIp(base + (from === 'start' ? i : count + 1 - i));
    if (!used.has(a)) return a;
  }
  return null;
}

/** A device's IPv6 address: the server's network, and the end of its IPv4 address. */
export function address6For(server6: string | null, server4: string, device: string): string | null {
  if (!server6) return null;
  const at = toNumber(device) - toNumber(networkOf(server4).split('/')[0]);
  return server6.replace(/::1$/, `::${at.toString(16)}`);
}
