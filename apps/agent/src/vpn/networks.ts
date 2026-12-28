// The VPN container joins the networks of what devices may reach, and Docker
// refuses to remove a network somebody is in. Whatever removes a project's or
// a service's network does it through withoutVpn().

import { existsSync } from 'node:fs';
import path from 'node:path';
import { agentConfig } from '../lib/config.ts';
import { run, withLock } from '../lib/exec.ts';

export const NAME = 'hangar-vpn';
/**
 * The VPN's own network. Of all networks a container is in, Docker leads its
 * published ports and its way out through the first by name: that has to stay
 * this one, whatever else the VPN joins.
 */
export const NETWORK = '0-hangar-vpn';
export const vpnDir = () => path.join(agentConfig().home, 'vpn');
export const vpnFile = () => path.join(vpnDir(), 'vpn.json');

/** Networks being removed right now: not to be joined again. */
export const leaving = new Set<string>();

/** Runs `fn`, which removes `network`, with the VPN out of it. */
export async function withoutVpn<T>(network: string, fn: () => Promise<T>): Promise<T> {
  if (!existsSync(vpnFile())) return fn();
  leaving.add(network);
  try {
    await withLock('vpn', () => run('docker', ['network', 'disconnect', '-f', network, NAME], { timeoutMs: 30_000 }));
    return await fn();
  } finally {
    leaving.delete(network);
  }
}
