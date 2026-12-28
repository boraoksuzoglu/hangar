// The VPN as text: WireGuard's configuration and the firewall rules inside
// the VPN container. Pure functions; vpn-run.ts loads what they return.

import { INNER_PORT, networkOf, type RunConfig } from './types.ts';

export const TABLE = 'hangar';

/** For `wg syncconf`: only what changed is touched, other devices stay connected. */
export function wgConf(c: Pick<RunConfig, 'privateKey' | 'devices'>): string {
  const peers = c.devices.map((d) =>
    [
      '[Peer]',
      `PublicKey = ${d.publicKey}`,
      ...(d.presharedKey ? [`PresharedKey = ${d.presharedKey}`] : []),
      `AllowedIPs = ${[`${d.address}/32`, ...(d.address6 ? [`${d.address6}/128`] : [])].join(', ')}`,
    ].join('\n'),
  );
  return ['[Interface]', `PrivateKey = ${c.privateKey}`, `ListenPort = ${INNER_PORT}`, '', ...peers, ''].join('\n');
}

// Never the internet: private networks (Docker's are among them), this
// machine, the addresses where clouds answer with a server's credentials
// (link-local; Azure and some others have one elsewhere), multicast and
// reserved ranges.
const NOT_INTERNET = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '168.63.129.16/32',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.168.0.0/16',
  '224.0.0.0/3',
];

const elements = (list: string[]) => (list.length ? `\n    elements = { ${list.join(', ')} }` : '');

/**
 * The whole rule set, replaced in one step (`nft -f`). hosts: where each
 * target's container is now; a target that is not there has no rule, so it is
 * refused like anything else.
 *
 * Every packet from a device is checked, not only the first of a connection:
 * taking a permission away also ends what is open. A refusal is answered, so
 * programs say so at once instead of waiting.
 */
export function nftRules(c: Pick<RunConfig, 'address' | 'devices' | 'targets'>, hosts: Map<number, string>): string {
  const up = c.targets.filter((t) => hosts.has(t.id));
  const dnat = up.map(
    (t) => `    iifname "wg0" ip daddr ${t.address} tcp dport ${t.vpnPort} dnat ip to ${hosts.get(t.id)}:${t.port}`,
  );
  const reach = c.devices.flatMap((d) =>
    up.filter((t) => d.targets.includes(t.id)).map((t) => `${d.address} . ${hosts.get(t.id)} . ${t.port}`),
  );
  const internet = c.devices.filter((d) => d.internet).map((d) => d.address);
  return `table inet ${TABLE} {
}
delete table inet ${TABLE}
table inet ${TABLE} {
  set reach {
    type ipv4_addr . ipv4_addr . inet_service${elements([...new Set(reach)])}
  }
  set internet {
    type ipv4_addr${elements(internet)}
  }
  chain to_targets {
    type nat hook prerouting priority dstnat; policy accept;
${dnat.join('\n')}
  }
  chain way_out {
    type nat hook postrouting priority srcnat; policy accept;
    ip saddr ${networkOf(c.address)} oifname != "wg0" masquerade
  }
  chain through {
    type filter hook forward priority filter; policy drop;
    tcp flags syn tcp option maxseg size set rt mtu
    oifname "wg0" iifname != "wg0" ct state established,related accept
    iifname != "wg0" drop
    ip saddr . ip daddr . tcp dport @reach accept
    meta nfproto ipv6 reject with icmpv6 type admin-prohibited
    ip daddr { ${NOT_INTERNET.join(', ')} } reject with icmp type admin-prohibited
    ip saddr @internet accept
    reject with icmp type admin-prohibited
  }
  chain to_itself {
    type filter hook input priority filter; policy accept;
    iifname "wg0" icmp type echo-request accept
    iifname "wg0" ct state new reject
  }
}
`;
}

export type Peer = {
  publicKey: string;
  /** Unix seconds of the last handshake; 0 = none since the VPN started. */
  handshake: number;
  /** Bytes since the VPN started, as the device sees it: received and sent. */
  down: number;
  up: number;
};

/** `wg show wg0 dump` without its keys: the first line is the server's private key. */
export function parseDump(text: string): Peer[] {
  return text
    .split('\n')
    .slice(1)
    .map((l) => l.split('\t'))
    .filter((f) => f.length >= 8)
    .map((f) => ({ publicKey: f[0], handshake: Number(f[4]), down: Number(f[6]), up: Number(f[5]) }));
}
