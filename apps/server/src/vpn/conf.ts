// WireGuard's configuration files: the one a device gets, and reading the one
// of a server that had WireGuard before Hangar.

import net from 'node:net';
import { inRange, networkOf } from '../../../agent/src/vpn/types.ts';
import { HttpError } from '../lib/errors.ts';
import { KEY_RE } from './keys.ts';
import { parseRange } from './ranges.ts';

export function deviceConf(o: {
  privateKey: string;
  address: string;
  address6: string | null;
  presharedKey: string | null;
  serverKey: string;
  endpoint: string;
  port: number;
  range: string;
  internet: boolean;
  dns: string;
  mtu: number;
}): string {
  const host = net.isIPv6(o.endpoint) ? `[${o.endpoint}]` : o.endpoint;
  return [
    '[Interface]',
    `PrivateKey = ${o.privateKey}`,
    `Address = ${[`${o.address}/32`, ...(o.address6 ? [`${o.address6}/128`] : [])].join(', ')}`,
    // Only when everything goes this way: a name server that cannot be reached breaks every name.
    ...(o.internet && o.dns ? [`DNS = ${o.dns}`] : []),
    ...(o.mtu !== 1420 ? [`MTU = ${o.mtu}`] : []),
    '',
    '[Peer]',
    `PublicKey = ${o.serverKey}`,
    ...(o.presharedKey ? [`PresharedKey = ${o.presharedKey}`] : []),
    `Endpoint = ${host}:${o.port}`,
    // IPv6 too, although the VPN refuses it: outside the tunnel it would show the device's own address.
    `AllowedIPs = ${o.internet ? '0.0.0.0/0, ::/0' : networkOf(o.range)}`,
    'PersistentKeepalive = 25',
    '',
  ].join('\n');
}

export type Imported = {
  privateKey: string;
  address: string;
  port: number;
  /** A second port its rules lead to WireGuard (443, for networks that let nothing else out). */
  extraPort: number | null;
  dns: string;
  mtu: number;
  /** Its rules let devices to the internet (a masquerade in PostUp). */
  internet: boolean;
  devices: { name: string; publicKey: string; presharedKey: string | null; address: string }[];
  /** Settings Hangar does not take over: PostUp and the like. */
  left: string[];
};

const bad = (detail: string) => new HttpError(400, 'VPN_CONF_INVALID', { detail });

/** Reads a server's wg0.conf. Errors name the line's setting, never its value: it may be a key. */
export function parseServerConf(text: string): Imported {
  if (text.length > 512 * 1024) throw bad('the file is too large');
  const out: Imported = {
    privateKey: '',
    address: '',
    port: 0,
    extraPort: null,
    dns: '',
    mtu: 1420,
    internet: false,
    devices: [],
    left: [],
  };
  type Peer = { name: string; key: string; psk: string | null; ips: string[] };
  const peers: Peer[] = [];
  let peer: Peer | null = null;
  let section = '';
  let comment = '';
  let redirects: [from: number, to: number][] = [];
  for (const line of text.split(/\r?\n/)) {
    const l = line.trim();
    if (!l) {
      comment = ''; // a device's name is right above its [Peer]
      continue;
    }
    if (l.startsWith('#') || l.startsWith(';')) {
      // Usually the device's name; a setting that is switched off is not.
      const c = l.replace(/^[#;\s]+/, '');
      if (!/^\w+\s*=/.test(c)) {
        comment = c;
        if (peer && !peer.name && !peer.key) peer.name = c;
      } else if (/^(Name|friendly_name)\s*=/i.test(c)) {
        comment = c.split('=').slice(1).join('=').trim();
        if (peer) peer.name = comment;
      }
      continue;
    }
    if (/^\[.*\]$/.test(l)) {
      section = l.slice(1, -1).toLowerCase();
      if (section === 'peer') peers.push((peer = { name: comment, key: '', psk: null, ips: [] }));
      else if (section !== 'interface') throw bad(`unknown section ${l.slice(0, 40)}`);
      comment = '';
      continue;
    }
    const at = l.indexOf('=');
    if (at < 1 || !section) throw bad('a line is not "Setting = value"');
    const k = l.slice(0, at).trim().toLowerCase();
    const v = l
      .slice(at + 1)
      .replace(/\s+#.*$/, '')
      .trim();
    const parts = v
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    if (section === 'interface') {
      if (k === 'privatekey') out.privateKey = v;
      else if (k === 'address') out.address ||= parts.find((x) => net.isIPv4(x.split('/')[0])) ?? '';
      else if (k === 'listenport') out.port = Number(v);
      else if (k === 'mtu') out.mtu = Number(v);
      else if (k === 'dns') out.dns = parts.filter((x) => net.isIP(x)).join(', ');
      else {
        if (/^(pre|post)(up|down)$/.test(k) && /masquerade/i.test(v)) out.internet = true;
        if (k === 'postup')
          for (const rule of v.split(';')) {
            const from = /udp\b.*--dport[ =](\d+)\b.*REDIRECT/.exec(rule)?.[1];
            const to = /REDIRECT.*--to-ports?[ =](\d+)\b/.exec(rule)?.[1];
            if (from && to) redirects = [...redirects, [Number(from), Number(to)]];
          }
        const name = l.slice(0, at).trim();
        if (!out.left.includes(name)) out.left.push(name);
      }
    } else if (k === 'publickey') peer!.key = v;
    else if (k === 'presharedkey') peer!.psk = v;
    else if (k === 'allowedips') peer!.ips.push(...parts);
  }
  if (!KEY_RE.test(out.privateKey)) throw bad('[Interface] has no valid PrivateKey');
  const address = parseRange(out.address);
  if (!address) throw bad('[Interface] needs a private IPv4 Address with its range, like 10.8.0.1/24');
  out.address = address;
  if (!Number.isInteger(out.port) || out.port < 1 || out.port > 65535) throw bad('[Interface] has no valid ListenPort');
  if (!Number.isInteger(out.mtu) || out.mtu < 1280 || out.mtu > 1500) out.mtu = 1420;
  const extra = redirects.find(([from, to]) => to === out.port && from !== out.port)?.[0];
  if (extra && extra <= 65535) out.extraPort = extra;
  const keys = new Set<string>();
  const addresses = new Set([address.split('/')[0]]);
  peers.forEach((p, i) => {
    const name = p.name.slice(0, 60) || `Device ${i + 1}`;
    if (!KEY_RE.test(p.key) || keys.has(p.key)) throw bad(`[Peer] ${i + 1} has no PublicKey of its own`);
    if (p.psk !== null && !KEY_RE.test(p.psk)) throw bad(`[Peer] ${i + 1}: the PresharedKey is not valid`);
    const own = p.ips
      .filter((x) => net.isIPv4(x.split('/')[0]) && /^[^/]+(\/32)?$/.test(x))
      .map((x) => x.split('/')[0]);
    const inside = own.filter((x) => inRange(x, address));
    if (inside.length !== 1 || addresses.has(inside[0]))
      throw bad(`[Peer] ${i + 1} needs one address of its own inside ${networkOf(address)} (AllowedIPs)`);
    if (p.ips.some((x) => net.isIPv4(x.split('/')[0]) && x.split('/')[0] !== inside[0]))
      throw bad(`[Peer] ${i + 1} leads to another network, which Hangar cannot take over`);
    keys.add(p.key);
    addresses.add(inside[0]);
    out.devices.push({ name, publicKey: p.key, presharedKey: p.psk, address: inside[0] });
  });
  return out;
}
