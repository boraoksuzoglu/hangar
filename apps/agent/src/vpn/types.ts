// What the core asks for, what the VPN container reads, and their ranges.
// No imports: the container's program (vpn-run.ts) needs nothing of the agent's.

/** The port WireGuard listens on inside the container, whatever is published on the server. */
export const INNER_PORT = 51820;

/**
 * Something on this server that devices may reach. project: its database;
 * service: a database service; container: any other container; server: a port
 * of the server itself.
 */
export type TargetKind = 'project' | 'service' | 'container' | 'server';
export type VpnTarget = {
  id: number;
  kind: TargetKind;
  name: string;
  /** The port it listens on. A service's is known here (its manifest). */
  port: number | null;
  /** Its own address and port inside the VPN. */
  address: string;
  vpnPort: number;
};
export type VpnDevice = {
  publicKey: string;
  presharedKey: string | null;
  address: string;
  address6: string | null;
  internet: boolean;
  /** Ids of the targets it may reach. */
  targets: number[];
};
export type VpnConfig = {
  privateKey: string;
  /** Published on the server (UDP). */
  port: number;
  /** A second one, for networks that block the first (443). */
  extraPort: number | null;
  /** The server's address in the VPN with the range's length: 10.70.1.1/24. */
  address: string;
  address6: string | null;
  mtu: number;
  devices: VpnDevice[];
  targets: VpnTarget[];
};

/** What the container needs on top: which container a target is, and the way out. */
export type RunConfig = Omit<VpnConfig, 'targets'> & {
  gateway: string;
  targets: { id: number; host: string; port: number; address: string; vpnPort: number }[];
};

const ipNumber = (ip: string) => ip.split('.').reduce((n, x) => n * 256 + Number(x), 0);

/** Is `ip` inside `cidr` (IPv4)? */
export function inRange(ip: string, cidr: string): boolean {
  const [base, bits] = cidr.split('/');
  const size = 2 ** (32 - Number(bits));
  return Math.floor(ipNumber(ip) / size) === Math.floor(ipNumber(base) / size);
}

/** The range an address with a length is in: 10.70.1.1/24 -> 10.70.1.0/24. */
export function networkOf(address: string): string {
  const [ip, bits] = address.split('/');
  const size = 2 ** (32 - Number(bits));
  const base = Math.floor(ipNumber(ip) / size) * size;
  return `${[24, 16, 8, 0].map((s) => Math.floor(base / 2 ** s) % 256).join('.')}/${bits}`;
}
