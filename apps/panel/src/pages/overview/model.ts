// The overview: its data and how it is read.

import { GROUP_COLOR, type GroupRef } from '../../components/groups/index.ts';

export type Host = {
  cpuPercent: number;
  cpus: number;
  memTotal: number;
  memUsed: number;
  memAvailable: number;
  swapTotal: number;
  swapUsed: number;
  load: number[];
  uptimeSeconds: number;
  diskTotal: number;
  diskUsed: number;
  diskFree: number;
};

export type GroupType = 'supabase' | 'app' | 'service' | 'vpn' | 'hangar' | 'other';

// category: a service's template category ("app": a ready-made web app).
export type Group = {
  type: GroupType;
  name: string;
  label: string;
  memBytes: number;
  cpu: number;
  containers: number;
  category?: string;
};

export type Point = { t: number; cpu: number; mem: number; disk: number; load: number };

type ServerView = {
  id: number;
  name: string;
  online: boolean;
  arch: string | null;
  lastSeen: string | null;
  host: Host | null;
  groups: Group[];
  history?: Point[];
};

export type Overview = {
  mainName?: string;
  servers?: ServerView[];
  host: Host;
  groups: Group[];
  history: Point[];
  counts: {
    projects: number;
    projectsRunning: number;
    apps: number;
    appsLive: number;
    services?: number;
    servicesRunning?: number;
    users: number;
  };
  lastNightlyBackup: { status: string; finished_at: string; message: string } | null;
  deploys: { current: { appId: number } | null; queued: number };
  problems: { key: string; reason: string; since: string }[];
};

export type ServiceRow = {
  server?: number | null;
  slug: string;
  name: string;
  status: string;
  template: string;
  templateName: string;
  category: string;
  domain: string | null;
  group?: GroupRef | null;
};

export type Kind = 'group' | 'supabase' | 'app' | 'service' | 'other';

export type Node = {
  id: string;
  kind: Kind;
  slug: string;
  name: string;
  sub: string;
  status: string;
  mem: number;
  cpu: number;
  containers: number;
  problem: string | null;
  to: string | null;
  links: string[];
  brand: string | null; // logo id (brands.tsx); 'hangar' for Hangar itself
  hub: number; // server: 0 = the main one
  // A ready-made web app: kind 'app', but a service underneath (id service:<slug>, /services API).
  ready?: boolean;
  // A WireGuard: kind 'app' and ready-made too, but neither an app nor a service underneath (id vpn:<id>).
  vpn?: boolean;
  // Groups: the member nodes on this hub and how many members it has in all (every server).
  members?: Node[];
  total?: number;
  x: number;
  y: number;
  r: number;
};

// Identity colours (validated categorical palette, dark steps). Status uses
// its own reserved colours (lime / amber / red / grey), always with a label.
// The label is overview:kinds.<kind>.
export const KIND: Record<Kind | 'hangar' | 'os', { color: string }> = {
  group: { color: GROUP_COLOR },
  supabase: { color: '#338ced' },
  app: { color: '#e76624' },
  service: { color: '#00a888' },
  hangar: { color: '#d28e05' },
  other: { color: '#e24d8b' },
  os: { color: '#5b615e' },
};

// Uptime in whole days, or in hours (at least one) below a day.
export const uptimeParts = (s: number) =>
  s >= 86400
    ? ({ unit: 'days', count: Math.floor(s / 86400) } as const)
    : ({ unit: 'hours', count: Math.max(1, Math.floor(s / 3600)) } as const);

export const problemNode = (key: string) => (key.startsWith('project:') ? `supabase:${key.slice(8)}` : key);

/** A server on the map. */
export type Hub = {
  id: number;
  name: string;
  online: boolean;
  arch: string | null;
  host: Host;
  groups: Group[];
  history: Point[];
};

export const pct = (a: number, b: number) => (b ? (100 * a) / b : 0);
