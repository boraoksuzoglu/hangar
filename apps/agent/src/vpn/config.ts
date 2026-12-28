// Checks what the core asks for (PUT /vpn). Every value ends up in WireGuard's configuration or in a
// firewall rule, so nothing passes that is not exactly of its kind.

import net from 'node:net';
import { AgentError } from '../supabase/projects.ts';
import { isPort, SLUG_RE } from '../lib/patterns.ts';
import { inRange, type TargetKind, type VpnConfig, type VpnDevice, type VpnTarget } from './types.ts';

const KEY_RE = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;
const CONTAINER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

export const isKey = (v: unknown): v is string => typeof v === 'string' && KEY_RE.test(v);
const bad = (what: string) => new AgentError(400, `invalid ${what}`);

function list(v: unknown, what: string, max: number): Record<string, unknown>[] {
  if (!Array.isArray(v) || v.length > max || v.some((x) => !x || typeof x !== 'object')) throw bad(what);
  return v as Record<string, unknown>[];
}

export function parseVpn(input: unknown): VpnConfig {
  const b = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (!isKey(b.privateKey)) throw bad('server key');
  if (!isPort(b.port)) throw bad('port');
  const extraPort = b.extraPort ?? null;
  if (extraPort !== null && (!isPort(extraPort) || extraPort === b.port)) throw bad('extra port');
  const [ip = '', bits = ''] = String(b.address ?? '').split('/');
  if (!net.isIPv4(ip) || !/^\d{1,2}$/.test(bits) || Number(bits) < 16 || Number(bits) > 29) throw bad('address');
  const address = `${ip}/${bits}`;
  const v6 = (v: unknown) => {
    if (v === null || v === undefined) return null;
    if (typeof v !== 'string' || !net.isIPv6(v) || v.includes('%')) throw bad('IPv6 address');
    return v;
  };
  const mtu = Number(b.mtu ?? 1420);
  if (!Number.isInteger(mtu) || mtu < 1280 || mtu > 1500) throw bad('MTU');

  // An address belongs to one device or to targets (each with its own port).
  const taken = new Set([ip]);
  const inside = (v: unknown, what: string) => {
    if (typeof v !== 'string' || !net.isIPv4(v) || !inRange(v, address)) throw bad(what);
    return v;
  };
  const targets = list(b.targets ?? [], 'targets', 200).map((t): VpnTarget => {
    const kind = t.kind as TargetKind;
    if (!['project', 'service', 'container', 'server'].includes(kind)) throw bad('target');
    const name = String(t.name ?? '');
    if (kind === 'container' ? !CONTAINER_RE.test(name) : kind === 'server' ? name !== '' : !SLUG_RE.test(name))
      throw bad('target name');
    const port = t.port ?? null;
    if (port === null ? kind === 'container' || kind === 'server' : !isPort(port)) throw bad('target port');
    if (!Number.isInteger(t.id) || !isPort(t.vpnPort)) throw bad('target');
    return {
      id: t.id as number,
      kind,
      name,
      port: port as number | null,
      address: inside(t.address, 'target address'),
      vpnPort: t.vpnPort,
    };
  });
  const places = targets.map((t) => `${t.address}:${t.vpnPort}`);
  const ids = new Set(targets.map((t) => t.id));
  if (new Set(places).size !== places.length || ids.size !== targets.length) throw bad('targets: one is there twice');

  const keys = new Set<string>();
  const targetAddresses = new Set(targets.map((t) => t.address));
  const devices = list(b.devices ?? [], 'devices', 1000).map((d): VpnDevice => {
    if (!isKey(d.publicKey) || keys.has(d.publicKey)) throw bad('device key');
    keys.add(d.publicKey);
    const psk = d.presharedKey ?? null;
    if (psk !== null && !isKey(psk)) throw bad('preshared key');
    const a = inside(d.address, 'device address');
    if (taken.has(a) || targetAddresses.has(a)) throw bad('device address: taken');
    taken.add(a);
    const reach = Array.isArray(d.targets) ? d.targets : [];
    if (reach.some((x) => !ids.has(x as number))) throw bad('device targets');
    return {
      publicKey: d.publicKey,
      presharedKey: psk as string | null,
      address: a,
      address6: v6(d.address6),
      internet: d.internet === true,
      targets: [...new Set(reach as number[])],
    };
  });
  return {
    privateKey: b.privateKey,
    port: b.port,
    extraPort: extraPort as number | null,
    address,
    address6: v6(b.address6),
    mtu,
    devices,
    targets,
  };
}
