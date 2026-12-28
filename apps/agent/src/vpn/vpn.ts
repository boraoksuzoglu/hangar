// WireGuard on this server, as the core asks for it: the container
// hangar-vpn, the networks it is in, and what it says about its devices.
//
// The container joins the networks of the databases devices may reach and
// passes their connections on (rules.ts).

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { agentConfig } from '../lib/config.ts';
import { run, tail, withLock } from '../lib/exec.ts';
import { log } from '../lib/log.ts';
import { readManifest } from '../services/common.ts';
import { AgentError } from '../supabase/projects.ts';
import { hangarImage } from '../system/maintenance.ts';
import { parseVpn } from './config.ts';
import { leaving, NAME, NETWORK, vpnDir, vpnFile } from './networks.ts';
import { LIST_USES, parseDump, parseUses, type Peer, type Use } from './rules.ts';
import { INNER_PORT, type RunConfig, type VpnConfig, type VpnTarget } from './types.ts';

const DIR = vpnDir();
const FILE = vpnFile();
const EVERY_MS = 30_000;

type TargetRun = VpnTarget & { host: string; network: string | null };
/** On disk: the core's wish, with the container and network each target is. */
type Stored = Omit<RunConfig, 'targets'> & { gateway: string; targets: TargetRun[] };

const docker = (args: string[], timeoutMs = 30_000) => run('docker', args, { timeoutMs });

async function stored(): Promise<Stored | null> {
  if (!existsSync(FILE)) return null;
  return JSON.parse(await fs.readFile(FILE, 'utf8')) as Stored;
}

async function write(c: Stored) {
  await fs.mkdir(DIR, { recursive: true, mode: 0o700 });
  const next = `${FILE}.new`;
  await fs.writeFile(next, JSON.stringify(c), { mode: 0o600 });
  await fs.rename(next, FILE);
}

// ---------------- what a target is ----------------

const HIDDEN_NETWORKS = ['bridge', 'host', 'none', NETWORK];

/** The networks of a container whose names Docker answers for. */
async function networksOf(container: string): Promise<string[] | null> {
  const r = await docker(['inspect', '--type', 'container', '-f', '{{json .NetworkSettings.Networks}}', container]);
  if (r.code !== 0) return null;
  return Object.keys((JSON.parse(r.stdout) ?? {}) as object)
    .filter((n) => !HIDDEN_NETWORKS.includes(n))
    .sort();
}

async function resolve(t: VpnTarget, gateway: string): Promise<TargetRun> {
  if (t.kind === 'server') return { ...t, host: gateway, network: null };
  if (t.kind === 'project')
    return { ...t, host: `hangar-${t.name}-db-1`, port: 5432, network: `hangar-${t.name}_default` };
  if (t.kind === 'service') {
    const port = (await readManifest(t.name).catch(() => null))?.tcp?.port ?? null;
    return { ...t, host: `hangar-svc-${t.name}`, port, network: `hangar-svc-${t.name}` };
  }
  return { ...t, host: t.name, network: (await networksOf(t.name))?.[0] ?? null };
}

/** Other containers on this server a device could be let to: name and ports. */
export async function vpnContainers() {
  const ps = await docker(['ps', '--format', '{{.ID}}']);
  const ids = ps.stdout.split('\n').filter(Boolean);
  if (!ids.length) return { containers: [] };
  const r = await docker([
    'inspect',
    '-f',
    '{"name":{{json .Name}},"ports":{{json .Config.ExposedPorts}},"labels":{{json .Config.Labels}},"networks":{{json .NetworkSettings.Networks}}}',
    ...ids,
  ]);
  const all = r.stdout
    .split('\n')
    .filter(Boolean)
    .map(
      (l) =>
        JSON.parse(l) as {
          name: string;
          ports: Record<string, unknown> | null;
          labels: Record<string, string> | null;
          networks: Record<string, unknown> | null;
        },
    );
  const ours = (c: (typeof all)[number]) =>
    /^\/hangar-/.test(c.name) ||
    Object.keys(c.labels ?? {}).some((k) => k.startsWith('hangar.')) ||
    /^hangar([-_]|$)/.test(c.labels?.['com.docker.compose.project'] ?? '');
  return {
    containers: all
      .filter((c) => !ours(c) && Object.keys(c.networks ?? {}).some((n) => !HIDDEN_NETWORKS.includes(n)))
      .map((c) => ({
        name: c.name.slice(1),
        ports: Object.keys(c.ports ?? {})
          .filter((p) => p.endsWith('/tcp'))
          .map((p) => Number(p.split('/')[0]))
          .sort((a, b) => a - b),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

// ---------------- the container ----------------

/** Its own network, and the server's address there. */
async function gatewayOf(): Promise<string> {
  const ask = () => docker(['network', 'inspect', '-f', '{{range .IPAM.Config}}{{.Gateway}} {{end}}', NETWORK]);
  let r = await ask();
  if (r.code !== 0) {
    const made = await docker(['network', 'create', '--label', 'hangar.vpn=1', NETWORK]);
    if (made.code !== 0) throw new AgentError(500, `could not make the VPN's network: ${tail(made.stderr)}`);
    r = await ask();
  }
  const gateway = r.stdout.split(/\s+/).find((x) => /^\d+(\.\d+){3}$/.test(x));
  if (!gateway) throw new AgentError(500, "the VPN's network has no gateway");
  return gateway;
}

export function vpnArgs(c: Pick<VpnConfig, 'port' | 'extraPort'>, image: string, spec: string, ipv6: boolean) {
  const ports = [c.port, ...(c.extraPort ? [c.extraPort] : [])];
  return [
    'run',
    '-d',
    '--name',
    NAME,
    '--label',
    `hangar.vpn=${spec}`,
    '--restart',
    'unless-stopped',
    '--network',
    NETWORK,
    // The VPN is the one thing here that is meant for the internet. It answers
    // nobody whose key it does not know.
    ...ports.flatMap((p) => ['-p', `${p}:${INNER_PORT}/udp`]),
    // Its own network only: the server's is another one.
    '--cap-drop',
    'ALL',
    '--cap-add',
    'NET_ADMIN',
    '--security-opt',
    'no-new-privileges',
    '--read-only',
    '--tmpfs',
    '/run:size=1m,mode=700',
    '--sysctl',
    'net.ipv4.ip_forward=1',
    // To refuse IPv6 with an answer (a server may have none at all).
    ...(ipv6 ? ['--sysctl', 'net.ipv6.conf.all.disable_ipv6=0', '--sysctl', 'net.ipv6.conf.all.forwarding=1'] : []),
    '--memory',
    '128m',
    '--pids-limit',
    '64',
    '--log-opt',
    'max-size=10m',
    '--log-opt',
    'max-file=3',
    '-v',
    `${DIR}:/vpn:ro`,
    image,
    'node',
    '--disable-warning=ExperimentalWarning',
    'apps/agent/src/vpn-run.ts',
  ];
}

/** Starts the container if it is not there as it should be: another version, port or address needs a new one. */
async function ensureContainer(c: Stored) {
  const id = (await docker(['image', 'inspect', '-f', '{{.Id}}', await hangarImage()])).stdout.trim();
  const ipv6 = existsSync('/proc/sys/net/ipv6');
  const spec = createHash('sha256')
    .update(JSON.stringify([id, c.port, c.extraPort, c.address, c.address6, c.gateway, ipv6]))
    .digest('hex')
    .slice(0, 16);
  const cur = await docker(['inspect', '-f', '{{index .Config.Labels "hangar.vpn"}} {{.State.Running}}', NAME]);
  if (cur.code === 0 && cur.stdout.trim() === `${spec} true`) return;
  await docker(['rm', '-f', NAME], 60_000);
  const r = await docker(vpnArgs(c, id, spec, ipv6), 60_000);
  if (r.code === 0) return log.info('vpn', 'started WireGuard');
  await docker(['rm', '-f', NAME], 60_000);
  const taken = /(?:address already in use|port is already allocated)/i.test(r.stderr);
  if (!taken) throw new AgentError(500, `could not start WireGuard: ${tail(r.stderr)}`);
  const port = c.extraPort && new RegExp(`:${c.extraPort}\\b`).test(r.stderr) ? c.extraPort : c.port;
  throw new AgentError(409, `UDP port ${port} is in use on this server`, 'VPN_PORT_IN_USE', { port });
}

async function joinNetworks(c: Stored) {
  const want = new Set(c.targets.map((t) => t.network).filter((n): n is string => !!n && !leaving.has(n)));
  const have = (await networksOf(NAME)) ?? [];
  for (const n of want)
    if (!have.includes(n)) {
      const r = await docker(['network', 'connect', n, NAME]);
      // Not there (yet): the target counts as missing until it is.
      if (r.code !== 0 && !/not found/i.test(r.stderr)) log.warn('vpn', `could not join ${n}: ${tail(r.stderr, 2)}`);
    }
  for (const n of have) if (!want.has(n)) await docker(['network', 'disconnect', '-f', n, NAME]);
}

async function bring(c: Stored) {
  await ensureContainer(c);
  await joinNetworks(c);
  const r = await docker([
    'exec',
    NAME,
    'node',
    '--disable-warning=ExperimentalWarning',
    'apps/agent/src/vpn-run.ts',
    'apply',
  ]);
  if (r.code === 0) return;
  if (/no WireGuard on this server/.test(r.stderr))
    throw new AgentError(409, 'the kernel of this server has no WireGuard', 'VPN_NO_WIREGUARD');
  throw new AgentError(500, `WireGuard did not take its settings: ${tail(r.stderr)}`);
}

// ---------------- what the core asks for ----------------

/** Makes the VPN as asked. If that fails, what ran before runs again. */
export function putVpn(input: unknown) {
  const c = parseVpn(input);
  if (c.extraPort === 443 && agentConfig().proxyMode === 'caddy')
    throw new AgentError(409, 'UDP 443 belongs to the proxy (HTTP/3)', 'VPN_PORT_IN_USE', { port: 443 });
  return withLock('vpn', async () => {
    const before = await stored();
    const gateway = await gatewayOf();
    const next: Stored = { ...c, gateway, targets: [] };
    for (const t of c.targets) next.targets.push(await resolve(t, gateway));
    await write(next);
    try {
      await bring(next);
    } catch (e) {
      if (before) {
        await write(before);
        await bring(before).catch((x) => log.error('vpn', `back to the settings before: ${(x as Error).message}`));
      } else {
        await docker(['rm', '-f', NAME], 60_000);
        await fs.rm(FILE, { force: true });
      }
      throw e;
    }
    return vpnStatus();
  });
}

export function removeVpn() {
  return withLock('vpn', async () => {
    await docker(['rm', '-f', NAME], 60_000);
    await docker(['network', 'rm', NETWORK]);
    await fs.rm(DIR, { recursive: true, force: true });
    return { ok: true };
  });
}

/** Never a key but the devices' public ones. targets: the ids that can be reached now. */
export async function vpnStatus(): Promise<{
  installed: boolean;
  running: boolean;
  peers: Peer[];
  targets: number[];
  uses: Use[];
}> {
  const c = await stored();
  if (!c) return { installed: false, running: false, peers: [], targets: [], uses: [] };
  const boxes = [...new Set(c.targets.filter((t) => t.kind !== 'server').map((t) => t.host))];
  const [dump, ps, uses] = await Promise.all([
    docker(['exec', NAME, 'wg', 'show', 'wg0', 'dump']),
    boxes.length ? docker(['ps', '--format', '{{.Names}}']) : null,
    docker(['exec', NAME, 'nft', ...LIST_USES]),
  ]);
  const up = new Set(ps?.stdout.split('\n') ?? []);
  return {
    installed: true,
    running: dump.code === 0,
    peers: dump.code === 0 ? parseDump(dump.stdout) : [],
    targets: c.targets.filter((t) => t.kind === 'server' || (t.network && t.port && up.has(t.host))).map((t) => t.id),
    uses: uses.code === 0 ? parseUses(uses.stdout) : [],
  };
}

/** Keeps the container there, of this version and in its networks (a restored database has a new one). */
export function startVpn() {
  let failing = '';
  const tick = () =>
    withLock('vpn', async () => {
      const c = await stored();
      if (!c) return;
      await ensureContainer(c);
      await joinNetworks(c);
    }).then(
      () => void (failing = ''),
      (e) => {
        const why = (e as Error).message;
        if (why !== failing) log.error('vpn', why);
        failing = why;
      },
    );
  void tick();
  setInterval(() => void tick(), EVERY_MS).unref();
}
