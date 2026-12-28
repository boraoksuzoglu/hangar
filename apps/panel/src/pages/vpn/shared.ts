// What the API says about WireGuard, and what every part of its page uses.

export type VpnItem = {
  id: number;
  server: number | null;
  serverName: string | null;
  active: boolean;
  /** ready: not started. stopped: it should run and does not. */
  state: 'ready' | 'running' | 'stopped';
  devices: number;
  online: number;
};
export type VpnDevice = {
  id: number;
  name: string;
  enabled: boolean;
  address: string;
  internet: boolean;
  reach: 'all' | number[];
  online: boolean;
  lastSeen: string | null;
  down: number;
  up: number;
};
export type VpnTarget = {
  id: number;
  auto: boolean;
  kind: 'project' | 'service' | 'container' | 'server';
  name: string;
  title: string;
  template: string | null;
  port: number | null;
  address: string;
  vpnPort: number;
  up: boolean | null;
};
export type VpnUse = {
  id: number;
  device: string;
  kind: VpnTarget['kind'];
  title: string;
  port: number | null;
  from: string;
  to: string;
  now: boolean;
};
export type Vpn = {
  id: number;
  server: number | null;
  serverName: string | null;
  state: 'ready' | 'running' | 'stopped' | 'offline';
  pending: boolean;
  endpoint: string | null;
  endpointNow: string | null;
  port: number;
  extraPort: number | null;
  range: string;
  address: string;
  dns: string;
  publicKey: string;
  devices: VpnDevice[];
  targets: VpnTarget[];
};

export const vpnPath = (id: number) => `/vpn/${id}`;
