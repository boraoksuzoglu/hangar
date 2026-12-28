// The program in the VPN container (hangar-vpn): makes the WireGuard
// interface and the rules around it from /vpn/vpn.json, and keeps them true
// while containers come and go. It runs without Hangar: after a reboot the
// VPN is back before the panel is.
//
//   vpn-run.ts         stay and keep it so
//   vpn-run.ts apply   once, for the agent, which gets the error if there is one
//
// The container has a network of its own and the right to change that one
// (NET_ADMIN), nothing else: the server's firewall is not touched.

import dns from 'node:dns/promises';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import { run, runOk } from './lib/exec.ts';
import { log } from './lib/log.ts';
import { type RunConfig } from './vpn/types.ts';
import { forgetUses, nftRules, useRules, wgConf } from './vpn/rules.ts';

const FILE = '/vpn/vpn.json';
const EVERY_MS = 5_000;

/** The networks this container is in. A name must lead into one of them: Docker asks the outside for names it does not know. */
function ownNetworks() {
  const own = new net.BlockList();
  for (const [name, list] of Object.entries(os.networkInterfaces()))
    if (name !== 'wg0' && name !== 'lo')
      for (const a of list ?? [])
        if (a.family === 'IPv4') own.addSubnet(a.address, Number(a.cidr?.split('/')[1] ?? 32), 'ipv4');
  return own;
}

async function hostsOf(c: RunConfig): Promise<Map<number, string>> {
  const own = ownNetworks();
  const names = new Map<string, Promise<string | undefined>>();
  const find = async (host: string) => {
    if (net.isIPv4(host)) return host;
    const all = await dns.resolve4(host).catch(() => [] as string[]);
    return all.find((ip) => own.check(ip, 'ipv4'));
  };
  const out = new Map<number, string>();
  for (const t of c.targets) {
    if (!names.has(t.host)) names.set(t.host, find(t.host));
    const ip = await names.get(t.host);
    if (ip) out.set(t.id, ip);
  }
  return out;
}

let lastWg = '';
let lastRules = '';
/** Whose each address was: of a device its key, of a target its container and port. */
let owners: Map<string, string> | null = null;

/** The record of who used what (rules.ts). Without it the VPN works all the same. */
async function watchUses(c: RunConfig) {
  const now = new Map([
    ...c.devices.map((d) => [d.address, d.publicKey] as const),
    ...c.targets.map((t) => [`${t.address}:${t.vpnPort}`, `${t.host}:${t.port}`] as const),
  ]);
  if (!owners) await runOk('nft', ['-f', '-'], { input: useRules() });
  else if ([...owners].some(([at, whose]) => now.get(at) !== whose))
    await runOk('nft', ['-f', '-'], { input: forgetUses });
  owners = now;
}

async function apply() {
  const c = JSON.parse(await fs.readFile(FILE, 'utf8')) as RunConfig;
  const wg = wgConf(c);
  if (wg !== lastWg) {
    const there = async () => (await run('ip', ['link', 'show', 'dev', 'wg0'])).code === 0;
    if (!(await there())) {
      const made = await run('ip', ['link', 'add', 'dev', 'wg0', 'type', 'wireguard']);
      // The agent's `apply` and this program can both be first.
      if (made.code !== 0 && !(await there())) throw new Error(`no WireGuard on this server: ${made.stderr.trim()}`);
    }
    // Rules before the first device can connect.
    if (!lastRules) await runOk('nft', ['-f', '-'], { input: nftRules({ ...c, devices: [], targets: [] }, new Map()) });
    // In memory only (a tmpfs), and only for this moment.
    const file = `/run/wg-${process.pid}.conf`;
    await fs.writeFile(file, wg, { mode: 0o600 });
    await runOk('wg', ['syncconf', 'wg0', file]).finally(() => fs.rm(file, { force: true }));
    await runOk('ip', ['addr', 'replace', c.address, 'dev', 'wg0']);
    // Without IPv6 on this server there is nothing to refuse either.
    if (c.address6) await run('ip', ['-6', 'addr', 'replace', `${c.address6}/64`, 'dev', 'wg0']);
    await runOk('ip', ['link', 'set', 'dev', 'wg0', 'mtu', String(c.mtu), 'up']);
    lastWg = wg;
  }
  const rules = nftRules(c, await hostsOf(c));
  if (rules !== lastRules) {
    await runOk('nft', ['-f', '-'], { input: rules });
    lastRules = rules;
  }
  return c;
}

if (process.argv[2] === 'apply') {
  lastRules = 'loaded by the other one';
  await apply().catch((e) => {
    console.error((e as Error).message);
    process.exit(1);
  });
} else {
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => process.exit(0));
  let failing = '';
  let blind = false;
  for (;;) {
    await apply().then(
      async (c) => {
        if (failing) log.info('vpn', 'works again');
        failing = '';
        await watchUses(c).then(
          () => void (blind = false),
          (e) => {
            if (!blind) log.error('vpn', `cannot see which databases are used: ${(e as Error).message}`);
            blind = true;
          },
        );
      },
      (e) => {
        const why = (e as Error).message;
        if (why !== failing) log.error('vpn', why);
        failing = why;
      },
    );
    await new Promise((r) => setTimeout(r, EVERY_MS));
  }
}
