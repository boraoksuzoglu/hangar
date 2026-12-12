// Core configuration, from the environment (hangar.env).

import { parseTrustedProxies } from './client-ip.ts';

/** Why HANGAR_PANEL_URL cannot be used, or null. */
export function checkPanelUrl(raw: string, allowInsecure: boolean): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `HANGAR_PANEL_URL is not a URL: ${raw}`;
  }
  if (u.protocol === 'https:') return null;
  if (u.protocol !== 'http:') return `HANGAR_PANEL_URL must start with https:// (got ${raw})`;
  if (['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) || allowInsecure) return null;
  return `HANGAR_PANEL_URL must start with https:// (got ${raw}). Plain http is allowed only for localhost, 127.0.0.1 and [::1]; set HANGAR_ALLOW_INSECURE_PANEL=1 in hangar.env to allow it anyway (logins, cookies and the join command then travel unencrypted).`;
}

function int(name: string, def: number): number {
  const v = process.env[name];
  if (!v) return def;
  const n = Number(v);
  if (!Number.isInteger(n)) throw new Error(`${name} must be an integer`);
  return n;
}

const panelUrl = (process.env.HANGAR_PANEL_URL ?? 'http://127.0.0.1:54000').replace(/\/+$/, '');
// Plain http only for this machine: logins, session cookies and the join
// command (curl … | sudo sh) would otherwise travel unencrypted.
const panelProblem = checkPanelUrl(panelUrl, process.env.HANGAR_ALLOW_INSECURE_PANEL === '1');
if (panelProblem) throw new Error(panelProblem);
const [portMin, portMax] = (process.env.HANGAR_PORT_RANGE ?? '54100-54999').split('-').map(Number);

export const config = {
  panelUrl,
  panelHost: new URL(panelUrl).host,
  secureCookies: panelUrl.startsWith('https://'),
  listenHost: process.env.HANGAR_CORE_HOST ?? '127.0.0.1',
  listenPort: int('HANGAR_CORE_PORT', 54000),
  dataDir: process.env.HANGAR_DATA ?? '/opt/hangar/data',
  agentSocket: process.env.HANGAR_AGENT_SOCKET ?? '/run/hangar/agent.sock',
  agentToken: process.env.HANGAR_AGENT_TOKEN ?? '',
  proxyMode: (process.env.HANGAR_PROXY_MODE ?? 'nginx') as 'nginx' | 'caddy' | 'none',
  // Proxies (IPs/CIDRs) whose X-Forwarded-For is believed (client-ip.ts).
  trustedProxies: parseTrustedProxies(process.env.HANGAR_TRUSTED_PROXIES),
  managePanelSite: (process.env.HANGAR_MANAGE_PANEL_SITE ?? 'true') === 'true',
  portMin,
  portMax,
  studioIdleMinutes: int('HANGAR_STUDIO_IDLE_MINUTES', 20),
  // Suggested project domain: <slug>.<suffix> (optional).
  domainSuffix: process.env.HANGAR_DOMAIN_SUFFIX ?? '',
  // Domains that already have their own DNS record elsewhere (a wildcard
  // record does not apply to them), e.g. "www.example.com,api.example.com".
  domainBlocklist: new Set(
    (process.env.HANGAR_DOMAIN_BLOCKLIST ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  ),
  staticDir: process.env.HANGAR_PANEL_DIST ?? new URL('../../panel/dist', import.meta.url).pathname,
  orgName: process.env.HANGAR_ORG_NAME ?? 'Hangar',
};

if (!(portMin > 1024 && portMax > portMin)) throw new Error('HANGAR_PORT_RANGE must look like 54100-54999');
