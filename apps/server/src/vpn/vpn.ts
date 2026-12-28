// WireGuard on a server of this Hangar: which devices there are, what each
// may reach, and handing that to the server's agent (agent vpn/vpn.ts), which
// makes it so. The registry is the truth; the agent only ever gets all of it.
//
// For admins only: a device is a way into the servers.

import net from 'node:net';
import { log } from '../../../agent/src/lib/log.ts';
import { inRange, networkOf } from '../../../agent/src/vpn/types.ts';
import { inRehearsal } from '../backups/rehearsal.ts';
import { serverIps as mainIps } from '../domains/dns.ts';
import { audit, db, type User } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import { every } from '../lib/schedule.ts';
import * as nodes from '../servers/nodes.ts';
import { templates } from '../services/services.ts';
import { decrypt, encrypt } from '../users/security.ts';
import { deviceConf, parseServerConf } from './conf.ts';
import { newKey, newPresharedKey, publicKeyOf } from './keys.ts';
import { address6For, freeAddress, parseRange, randomRange, randomRange6 } from './ranges.ts';

type Vpn = {
  id: number;
  server_id: number | null;
  active: number;
  endpoint: string | null;
  port: number;
  extra_port: number | null;
  address: string;
  address6: string | null;
  dns: string;
  mtu: number;
  key_enc: string;
  public_key: string;
  created_at: string;
};
type Device = {
  id: number;
  vpn_id: number;
  name: string;
  enabled: number;
  public_key: string;
  psk_enc: string | null;
  address: string;
  address6: string | null;
  internet: number;
  reach: string;
  last_seen: number;
  down: number;
  up: number;
  counter_down: number;
  counter_up: number;
  created_at: string;
};
type Target = {
  id: number;
  vpn_id: number;
  auto: number;
  kind: 'project' | 'service' | 'container' | 'server';
  name: string;
  port: number | null;
  address: string;
  vpn_port: number;
};
type AgentStatus = {
  installed: boolean;
  running: boolean;
  peers: { publicKey: string; handshake: number; down: number; up: number }[];
  targets: number[];
};

/** A device keeps its connection fresh every two minutes. */
const ONLINE_S = 180;
const DNS = '1.1.1.1, 1.0.0.1';

const all = <T>(sql: string, ...p: (string | number | null)[]) => db.prepare(sql).all(...p) as T[];
const devicesOf = (v: Vpn) => all<Device>('SELECT * FROM vpn_devices WHERE vpn_id = ? ORDER BY id', v.id);
const targetsOf = (v: Vpn) => all<Target>('SELECT * FROM vpn_targets WHERE vpn_id = ? ORDER BY id', v.id);

function getVpn(id: number): Vpn {
  const v = db.prepare('SELECT * FROM vpns WHERE id = ?').get(id) as Vpn | undefined;
  if (!v) throw new HttpError(404, 'VPN_NOT_FOUND');
  return v;
}
function getDevice(v: Vpn, id: number): Device {
  const d = devicesOf(v).find((x) => x.id === id);
  if (!d) throw new HttpError(404, 'VPN_DEVICE_NOT_FOUND');
  return d;
}

// ---------------- input ----------------

function port(v: unknown): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new HttpError(400, 'VPN_PORT_INVALID');
  return n;
}
function deviceName(v: unknown): string {
  const s = String(v ?? '').trim();
  if (!s || s.length > 60 || /\p{C}/u.test(s)) throw new HttpError(400, 'VPN_NAME_INVALID');
  return s;
}
function endpoint(v: unknown): string | null {
  const s = String(v ?? '')
    .trim()
    .toLowerCase();
  if (!s) return null;
  if (net.isIP(s) || /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(s)) return s;
  throw new HttpError(400, 'VPN_ENDPOINT_INVALID');
}
function dnsList(v: unknown): string {
  const l = String(v ?? '')
    .split(/[,\s]+/)
    .filter(Boolean);
  if (l.length > 4 || l.some((x) => !net.isIP(x))) throw new HttpError(400, 'VPN_DNS_INVALID');
  return l.join(', ');
}
function reachOf(v: Vpn, input: unknown): string {
  if (input === 'all') return 'all';
  if (!Array.isArray(input)) throw new HttpError(400, 'VPN_TARGET_NOT_FOUND');
  const known = new Set(targetsOf(v).map((t) => t.id));
  if (input.some((x) => !known.has(x as number))) throw new HttpError(400, 'VPN_TARGET_NOT_FOUND');
  return JSON.stringify([...new Set(input as number[])]);
}
/** 'all' is every database, now and later; what was added by hand is always chosen by hand. */
function reached(d: Device, targets: Target[]): number[] {
  if (d.reach === 'all') return targets.filter((t) => t.auto).map((t) => t.id);
  const ids = JSON.parse(d.reach) as number[];
  return targets.filter((t) => ids.includes(t.id)).map((t) => t.id);
}

// ---------------- the databases of the server ----------------

/**
 * Every database of the server has an address in its VPN, whether a device
 * may use it or not: it stays the same when that changes. Gone or moved
 * away: the address goes too.
 */
async function refreshTargets(v: Vpn) {
  const ports = new Map((await templates()).filter((t) => t.tcp).map((t) => [t.id, t.tcp!.port]));
  const here = [
    ...all<{ slug: string }>('SELECT slug FROM projects WHERE server_id IS ? ORDER BY id', v.server_id).map((p) => ({
      kind: 'project' as const,
      name: p.slug,
      vpnPort: 5432,
    })),
    ...all<{ slug: string; template: string }>(
      'SELECT slug, template FROM services WHERE server_id IS ? ORDER BY id',
      v.server_id,
    )
      .filter((s) => ports.has(s.template))
      .map((s) => ({ kind: 'service' as const, name: s.slug, vpnPort: ports.get(s.template)! })),
  ];
  const had = targetsOf(v).filter((t) => t.auto);
  for (const t of had)
    if (!here.some((h) => h.kind === t.kind && h.name === t.name))
      db.prepare('DELETE FROM vpn_targets WHERE id = ?').run(t.id);
  for (const h of here) {
    if (had.some((t) => t.kind === h.kind && t.name === h.name)) continue;
    const address = freeAddress(v.address, taken(v), 'end');
    if (!address) break; // the range is full: devices matter more
    db.prepare('INSERT INTO vpn_targets (vpn_id, auto, kind, name, address, vpn_port) VALUES (?, 1, ?, ?, ?, ?)').run(
      v.id,
      h.kind,
      h.name,
      address,
      h.vpnPort,
    );
  }
}

const taken = (v: Vpn) => [...devicesOf(v).map((d) => d.address), ...targetsOf(v).map((t) => t.address)];

// ---------------- the server ----------------

/** What the agent last took, per VPN: nothing is sent twice. */
const sent = new Map<number, string>();

function wish(v: Vpn) {
  const targets = targetsOf(v);
  const devices = devicesOf(v)
    .filter((d) => d.enabled)
    .map((d) => ({
      publicKey: d.public_key,
      presharedKey: d.psk_enc ? decrypt(d.psk_enc) : null,
      address: d.address,
      address6: d.address6,
      internet: d.internet === 1,
      targets: reached(d, targets),
    }));
  // Only what somebody may use: the VPN joins no other database's network.
  const used = new Set(devices.flatMap((d) => d.targets));
  return {
    privateKey: decrypt(v.key_enc),
    port: v.port,
    extraPort: v.extra_port,
    address: v.address,
    address6: v.address6,
    mtu: v.mtu,
    devices,
    targets: targets
      .filter((t) => used.has(t.id))
      .map((t) => ({
        id: t.id,
        kind: t.kind,
        name: t.kind === 'server' ? '' : t.name,
        port: t.port,
        address: t.address,
        vpnPort: t.vpn_port,
      })),
  };
}

/** Whether it ran when its server was last asked; not there: the server did not answer. */
const runs = new Map<number, boolean>();

async function push(v: Vpn) {
  const w = wish(v);
  const s = await nodes.agentOn<AgentStatus>(v.server_id, 'PUT', '/vpn', w, 180_000);
  runs.set(v.id, s.running);
  sent.set(v.id, JSON.stringify(w));
}

/** After a change to a device: said to the server now, or as soon as it is there. */
async function pushSoon(v: Vpn): Promise<{ pending: boolean }> {
  if (!v.active) return { pending: false };
  try {
    await push(v);
    return { pending: false };
  } catch (e) {
    sent.delete(v.id);
    if (e instanceof HttpError && e.code === 'SERVER_NOT_CONNECTED') return { pending: true };
    throw e;
  }
}

function countTraffic(v: Vpn, s: AgentStatus) {
  const up = db.prepare(
    'UPDATE vpn_devices SET last_seen = ?, down = ?, up = ?, counter_down = ?, counter_up = ? WHERE id = ?',
  );
  // The kernel counts from zero again when the VPN starts anew.
  const more = (now: number, before: number) => (now >= before ? now - before : now);
  for (const d of devicesOf(v)) {
    const p = s.peers.find((x) => x.publicKey === d.public_key);
    if (!p || (p.down === d.counter_down && p.up === d.counter_up && p.handshake <= d.last_seen)) continue;
    up.run(
      Math.max(d.last_seen, p.handshake),
      d.down + more(p.down, d.counter_down),
      d.up + more(p.up, d.counter_up),
      p.down,
      p.up,
      d.id,
    );
  }
}

async function ask(v: Vpn): Promise<AgentStatus | null> {
  const s = await nodes.agentOn<AgentStatus>(v.server_id, 'GET', '/vpn', undefined, 20_000).catch(() => null);
  if (s) {
    countTraffic(v, s);
    runs.set(v.id, s.running);
  } else runs.delete(v.id);
  return s;
}

/** Every minute: new and removed databases, a server that was away or is new, and the counters. */
async function keep() {
  if (inRehearsal()) return;
  for (const v of all<Vpn>('SELECT * FROM vpns WHERE active = 1')) {
    try {
      const s = await ask(v);
      if (!s) continue;
      await refreshTargets(v);
      if (!s.installed || sent.get(v.id) !== JSON.stringify(wish(v))) await push(v);
    } catch (e) {
      log.error('vpn', `${nodes.serverName(v.server_id) ?? 'main server'}: ${(e as Error).message}`);
    }
  }
}

export const startVpnKeeper = () => every('vpn', 60_000, keep, { firstAfter: 15_000 });

// ---------------- for the panel ----------------

const label = (v: Pick<Vpn, 'server_id'>) => nodes.serverName(v.server_id) ?? nodes.mainLabel();
/** null: the main server, which has no name of its own. */
const shownName = (v: Vpn) => nodes.serverName(v.server_id) ?? (nodes.mainName() || null);
const range = (v: Vpn) => networkOf(v.address);

async function endpointOf(v: Vpn): Promise<string | null> {
  if (v.endpoint) return v.endpoint;
  const ips = v.server_id ? nodes.serverIps(v.server_id) : await mainIps();
  return ips.v4 ?? ips.v6;
}

export function listVpns() {
  return all<Vpn>('SELECT * FROM vpns ORDER BY server_id').map((v) => {
    const d = devicesOf(v);
    const now = Date.now() / 1000;
    return {
      id: v.id,
      server: v.server_id,
      serverName: shownName(v),
      active: v.active === 1,
      state: !v.active ? 'ready' : runs.get(v.id) === false ? 'stopped' : 'running',
      devices: d.length,
      online: d.filter((x) => x.enabled && now - x.last_seen < ONLINE_S + 60).length,
    };
  });
}

/** Those that should run and do not (for the watcher, monitoring/monitor.ts). */
export const brokenVpns = () =>
  all<Vpn>('SELECT * FROM vpns WHERE active = 1')
    .filter((v) => runs.get(v.id) === false)
    .map((v) => ({ id: v.id, server: label(v) }));

export async function vpnView(id: number) {
  const v = getVpn(id);
  await refreshTargets(v).catch(() => {});
  const s = v.active ? await ask(v) : null;
  const targets = targetsOf(v);
  const now = Date.now() / 1000;
  const projects = new Map(
    all<{ slug: string; name: string }>('SELECT slug, name FROM projects').map((p) => [p.slug, p.name]),
  );
  const services = new Map(
    all<{ slug: string; name: string; template: string }>('SELECT slug, name, template FROM services').map((x) => [
      x.slug,
      x,
    ]),
  );
  const up = new Set(s?.targets ?? []);
  const used = new Set(devicesOf(v).flatMap((d) => (d.enabled ? reached(d, targets) : [])));
  return {
    id: v.id,
    server: v.server_id,
    serverName: shownName(v),
    state: !v.active ? 'ready' : !s ? 'offline' : s.running ? 'running' : 'stopped',
    // The server has not got the newest settings yet.
    pending: v.active === 1 && sent.get(v.id) !== JSON.stringify(wish(v)),
    endpoint: v.endpoint,
    endpointNow: await endpointOf(v),
    port: v.port,
    extraPort: v.extra_port,
    range: range(v),
    address: v.address.split('/')[0],
    dns: v.dns,
    publicKey: v.public_key,
    createdAt: v.created_at,
    devices: devicesOf(v).map((d) => ({
      id: d.id,
      name: d.name,
      enabled: d.enabled === 1,
      address: d.address,
      internet: d.internet === 1,
      reach: d.reach === 'all' ? 'all' : reached(d, targets),
      online: d.enabled === 1 && !!s && now - d.last_seen < ONLINE_S,
      lastSeen: d.last_seen ? new Date(d.last_seen * 1000).toISOString() : null,
      down: d.down,
      up: d.up,
      createdAt: d.created_at,
    })),
    targets: targets.map((t) => ({
      id: t.id,
      auto: t.auto === 1,
      kind: t.kind,
      name: t.name,
      title:
        (t.kind === 'project' ? projects.get(t.name) : t.kind === 'service' ? services.get(t.name)?.name : null) ??
        t.name,
      template: t.kind === 'project' ? 'supabase' : (services.get(t.name)?.template ?? null),
      port: t.port,
      address: t.address,
      vpnPort: t.vpn_port,
      // null: nobody may use it, so nothing is known about it.
      up: s && used.has(t.id) ? up.has(t.id) : null,
    })),
  };
}

export async function containersFor(id: number) {
  return nodes.agentOn<{ containers: { name: string; ports: number[] }[] }>(
    getVpn(id).server_id,
    'GET',
    '/vpn/containers',
    undefined,
    20_000,
  );
}

// ---------------- the VPN itself ----------------

function onePerServer(server: number | null) {
  if (db.prepare('SELECT 1 FROM vpns WHERE server_id IS ?').get(server))
    throw new HttpError(409, 'VPN_EXISTS', { server: label({ server_id: server }) });
}

export async function createVpn(user: User, input: Record<string, unknown>) {
  const server = nodes.resolveServer(input.server);
  onePerServer(server);
  const address = input.range ? parseRange(String(input.range)) : randomRange();
  if (!address) throw new HttpError(400, 'VPN_RANGE_INVALID');
  const key = newKey();
  const id = Number(
    db
      .prepare(
        `INSERT INTO vpns (server_id, endpoint, port, extra_port, address, address6, dns, key_enc, public_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        server,
        endpoint(input.endpoint),
        port(input.port || 51820),
        input.extraPort ? port(input.extraPort) : null,
        address,
        randomRange6(),
        input.dns === undefined ? DNS : dnsList(input.dns),
        encrypt(key.privateKey),
        key.publicKey,
      ).lastInsertRowid,
  );
  await firstStart(id);
  audit(user.id, 'vpn.create', label({ server_id: server }));
  return { id };
}

/** Starts a new VPN; one that cannot start is not kept. */
async function firstStart(id: number) {
  const v = getVpn(id);
  try {
    await refreshTargets(v);
    await push(v);
  } catch (e) {
    db.prepare('DELETE FROM vpns WHERE id = ?').run(id);
    throw e;
  }
}

/**
 * Takes over a WireGuard that was set up by hand: same key, port and
 * addresses, so devices need no change. It is not started yet: the old one
 * has to stop first, both cannot have the port.
 * published: containers devices reach at the VPN's own address by now; they
 * stay there, and only there.
 */
export function importVpn(
  user: User,
  input: { server?: unknown; conf?: unknown; published?: { name: string; port: number; vpnPort: number }[] },
) {
  const server = nodes.resolveServer(input.server);
  onePerServer(server);
  const c = parseServerConf(String(input.conf ?? ''));
  db.exec('BEGIN');
  try {
    const id = Number(
      db
        .prepare(
          `INSERT INTO vpns (server_id, active, port, extra_port, address, dns, mtu, key_enc, public_key)
           VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          server,
          c.port,
          c.extraPort,
          c.address,
          c.dns || DNS,
          c.mtu,
          encrypt(c.privateKey),
          publicKeyOf(c.privateKey),
        ).lastInsertRowid,
    );
    for (const t of input.published ?? [])
      addTarget(user, id, { kind: 'container', ...t, address: c.address.split('/')[0] });
    const reach = JSON.stringify(targetsOf(getVpn(id)).map((t) => t.id));
    const add = db.prepare(
      `INSERT INTO vpn_devices (vpn_id, name, public_key, psk_enc, address, internet, reach)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const d of c.devices)
      add.run(
        id,
        d.name,
        d.publicKey,
        d.presharedKey ? encrypt(d.presharedKey) : null,
        d.address,
        c.internet ? 1 : 0,
        reach,
      );
    audit(user.id, 'vpn.import', label({ server_id: server }), `${c.devices.length} devices`);
    db.exec('COMMIT');
    return { id, devices: c.devices.length, internet: c.internet, extraPort: c.extraPort, left: c.left };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export async function startVpn(user: User, id: number) {
  const v = getVpn(id);
  await refreshTargets(v);
  await push(v);
  db.prepare('UPDATE vpns SET active = 1 WHERE id = ?').run(id);
  audit(user.id, 'vpn.start', label(v));
}

export async function stopVpn(user: User, id: number) {
  const v = getVpn(id);
  await ask(v); // its counters end with it
  await nodes.agentOn(v.server_id, 'DELETE', '/vpn', {}, 120_000);
  sent.delete(id);
  db.prepare('UPDATE vpns SET active = 0 WHERE id = ?').run(id);
  audit(user.id, 'vpn.stop', label(v));
}

export async function updateVpn(user: User, id: number, input: Record<string, unknown>) {
  const v = getVpn(id);
  const next = {
    endpoint: 'endpoint' in input ? endpoint(input.endpoint) : v.endpoint,
    port: 'port' in input ? port(input.port) : v.port,
    extra: 'extraPort' in input ? (input.extraPort ? port(input.extraPort) : null) : v.extra_port,
    dns: 'dns' in input ? dnsList(input.dns) : v.dns,
  };
  if (next.port === next.extra) throw new HttpError(400, 'VPN_PORT_INVALID');
  const set = db.prepare('UPDATE vpns SET endpoint = ?, port = ?, extra_port = ?, dns = ? WHERE id = ?');
  set.run(next.endpoint, next.port, next.extra, next.dns, id);
  if (v.active && (next.port !== v.port || next.extra !== v.extra_port)) {
    await ask(v); // the counters start from zero with a new port
    try {
      await push(getVpn(id));
    } catch (e) {
      // The server went back to the ports it had; so does the registry.
      set.run(v.endpoint, v.port, v.extra_port, v.dns, id);
      sent.delete(id);
      throw e;
    }
  }
  audit(user.id, 'vpn.update', label(v));
}

export async function deleteVpn(user: User, id: number) {
  const v = getVpn(id);
  await nodes.agentOn(v.server_id, 'DELETE', '/vpn', {}, 120_000);
  db.prepare('DELETE FROM vpns WHERE id = ?').run(id);
  sent.delete(id);
  audit(user.id, 'vpn.delete', label(v));
}

// ---------------- devices ----------------

/** The file for a device. Its private key is in it and nowhere else: it is shown once. */
async function confFor(v: Vpn, d: Device, privateKey: string) {
  const host = await endpointOf(v);
  if (!host) throw new HttpError(409, 'VPN_ENDPOINT_UNKNOWN');
  return deviceConf({
    privateKey,
    address: d.address,
    address6: d.address6,
    presharedKey: d.psk_enc ? decrypt(d.psk_enc) : null,
    serverKey: v.public_key,
    endpoint: host,
    port: v.port,
    range: v.address,
    internet: d.internet === 1,
    dns: v.dns,
    mtu: v.mtu,
  });
}

export async function addDevice(user: User, id: number, input: Record<string, unknown>) {
  const v = getVpn(id);
  if (!(await endpointOf(v))) throw new HttpError(409, 'VPN_ENDPOINT_UNKNOWN');
  const name = deviceName(input.name);
  const reach = reachOf(v, input.reach ?? []);
  const address = freeAddress(v.address, taken(v), 'start');
  if (!address) throw new HttpError(409, 'VPN_RANGE_FULL', { range: range(v) });
  const key = newKey();
  const dev = Number(
    db
      .prepare(
        `INSERT INTO vpn_devices (vpn_id, name, public_key, psk_enc, address, address6, internet, reach)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        v.id,
        name,
        key.publicKey,
        encrypt(newPresharedKey()),
        address,
        address6For(v.address6, v.address, address),
        input.internet === false ? 0 : 1,
        reach,
      ).lastInsertRowid,
  );
  audit(user.id, 'vpn.device.add', name, label(v));
  return { id: dev, conf: await confFor(v, getDevice(v, dev), key.privateKey), ...(await pushSoon(v)) };
}

export async function updateDevice(user: User, id: number, dev: number, input: Record<string, unknown>) {
  const v = getVpn(id);
  const d = getDevice(v, dev);
  const flag = (k: string, was: number) => (typeof input[k] === 'boolean' ? (input[k] ? 1 : 0) : was);
  db.prepare('UPDATE vpn_devices SET name = ?, enabled = ?, internet = ?, reach = ? WHERE id = ?').run(
    'name' in input ? deviceName(input.name) : d.name,
    flag('enabled', d.enabled),
    flag('internet', d.internet),
    'reach' in input ? reachOf(v, input.reach) : d.reach,
    d.id,
  );
  audit(user.id, 'vpn.device.update', getDevice(v, dev).name, label(v));
  return pushSoon(v);
}

/** A new key for a device (its file was lost, or somebody else saw it). The old one stops working. */
export async function renewDevice(user: User, id: number, dev: number) {
  const v = getVpn(id);
  const d = getDevice(v, dev);
  if (!(await endpointOf(v))) throw new HttpError(409, 'VPN_ENDPOINT_UNKNOWN');
  const key = newKey();
  db.prepare(
    `UPDATE vpn_devices SET public_key = ?, psk_enc = ?, address6 = ?, last_seen = 0, counter_down = 0, counter_up = 0
     WHERE id = ?`,
  ).run(key.publicKey, encrypt(newPresharedKey()), address6For(v.address6, v.address, d.address), d.id);
  audit(user.id, 'vpn.device.renew', d.name, label(v));
  return { conf: await confFor(v, getDevice(v, dev), key.privateKey), ...(await pushSoon(v)) };
}

export async function removeDevice(user: User, id: number, dev: number) {
  const v = getVpn(id);
  const d = getDevice(v, dev);
  db.prepare('DELETE FROM vpn_devices WHERE id = ?').run(d.id);
  audit(user.id, 'vpn.device.remove', d.name, label(v));
  return pushSoon(v);
}

// ---------------- other addresses ----------------

/**
 * Something else devices can be let to: a port of another container on the
 * server, or of the server itself. address: one of the VPN's own, when
 * devices know it by that already; the server's own address is allowed too.
 */
export function addTarget(user: User, id: number, input: Record<string, unknown>) {
  const v = getVpn(id);
  const kind = input.kind === 'server' ? 'server' : 'container';
  const name = kind === 'server' ? '' : String(input.name ?? '').trim();
  if (kind === 'container' && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name))
    throw new HttpError(400, 'VPN_TARGET_INVALID');
  const p = port(input.port);
  const vpnPort = input.vpnPort ? port(input.vpnPort) : p;
  let address = String(input.address ?? '').trim();
  if (address) {
    if (!net.isIPv4(address) || !inRange(address, v.address))
      throw new HttpError(400, 'VPN_ADDRESS_INVALID', { range: range(v) });
    if (
      devicesOf(v).some((d) => d.address === address) ||
      targetsOf(v).some((t) => t.address === address && t.vpn_port === vpnPort)
    )
      throw new HttpError(409, 'VPN_ADDRESS_TAKEN', { address: `${address}:${vpnPort}` });
  } else address = freeAddress(v.address, taken(v), 'end') ?? '';
  if (!address) throw new HttpError(409, 'VPN_RANGE_FULL', { range: range(v) });
  db.prepare('INSERT INTO vpn_targets (vpn_id, kind, name, port, address, vpn_port) VALUES (?, ?, ?, ?, ?, ?)').run(
    v.id,
    kind,
    name,
    p,
    address,
    vpnPort,
  );
  audit(user.id, 'vpn.target.add', `${name || label(v)}:${p}`, label(v));
}

export async function removeTarget(user: User, id: number, target: number) {
  const v = getVpn(id);
  const t = targetsOf(v).find((x) => x.id === target && !x.auto);
  if (!t) throw new HttpError(404, 'VPN_TARGET_NOT_FOUND');
  db.prepare('DELETE FROM vpn_targets WHERE id = ?').run(t.id);
  audit(user.id, 'vpn.target.remove', `${t.name || label(v)}:${t.port}`, label(v));
  return pushSoon(v);
}
