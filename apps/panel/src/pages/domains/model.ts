// Addresses: their data and what they point to.

import { KIND_COLOR } from '../../components/ui/index.ts';

export type Kind = 'app' | 'project' | 'service';

type AddrType = 'main' | 'redirect' | 'path' | 'supabase' | 'service';

export type Target = { kind: Kind; slug: string; name: string; ready?: boolean };

type ProxyState = { state: string; message: string; at: string } | null;

export type Row = {
  address: string;
  host: string;
  path: string | null;
  type: AddrType;
  target: Target | null; // null: a redirect to a URL
  primary?: boolean;
  redirectTo?: string | null;
  url?: string;
  permanent?: boolean;
  keepPath?: boolean;
  strip?: boolean;
  timeout?: number;
  state?: string;
  note?: string;
  server: number | null;
};

export type HostGroup = {
  host: string;
  server: number | null;
  serverName: string;
  pathOnly: boolean;
  rootOwner: Target | null;
  tls: ProxyState;
  dns: ProxyState;
  check: { state: string; message: string } | null;
  rows: Row[];
};

type TargetItem = {
  slug: string;
  name: string;
  domain: string | null;
  server: number | null;
  serverName: string;
  static?: boolean;
  ready?: boolean;
};

export type Overview = {
  hosts: HostGroup[];
  catchAll: { app: string; name: string; domain: string | null; server: number | null; serverName: string }[];
  targets: { apps: TargetItem[]; projects: TargetItem[]; services: TargetItem[] };
  servers: { id: number; name: string; dns: string }[];
  proxyMode: string;
  cloudflare: boolean;
};

export const KIND_ICON: Record<Kind, 'app' | 'supabase' | 'service'> = {
  app: 'app',
  project: 'supabase',
  service: 'service',
};

export const KIND_HUE: Record<Kind, string> = {
  app: KIND_COLOR.app,
  project: KIND_COLOR.supabase,
  service: KIND_COLOR.service,
};

export const targetPath = (t: Target) =>
  t.kind === 'app'
    ? `/apps/${t.slug}`
    : t.kind === 'project'
      ? `/projects/${t.slug}`
      : t.ready
        ? `/apps/ready/${t.slug}`
        : `/services/${t.slug}`;

export const domainsLink = (kind: Kind, slug: string) => `/domains?resource=${kind}:${encodeURIComponent(slug)}`;

// ---------------- status of a host ----------------

// label: an issue.* key. detail: the server's explanation (null: a default text). dns: the DNS check below says it.
export type Issue = {
  tone: 'warn' | 'bad';
  label: 'dnsFailed' | 'dnsWrong' | 'certFailed' | 'certPending';
  detail: string | null;
  dns?: boolean;
};
