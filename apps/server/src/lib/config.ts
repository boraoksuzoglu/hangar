// The core's configuration, read once from the environment (hangar.env) and
// validated: an invalid value stops the core with a list of every problem.
// The variables, their defaults and docs are in config-vars.ts; the reader is
// shared with the agent (apps/agent/src/lib/env.ts).

import path from 'node:path';
import { parseTrustedProxies } from './client-ip.ts';
import { SERVER_VARS } from './config-vars.ts';
import { envReader, loadOrExit } from '../../../agent/src/lib/env.ts';

const REPO = path.resolve(import.meta.dirname, '../../../..');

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

export function loadServerConfig(env: Record<string, string | undefined> = process.env) {
  const e = envReader(SERVER_VARS, env);
  const panelUrl = e.url('HANGAR_PANEL_URL');
  // Plain http only for this machine: logins, session cookies and the join
  // command (curl … | sudo sh) would otherwise travel unencrypted.
  const panelProblem = checkPanelUrl(panelUrl, e.bool('HANGAR_ALLOW_INSECURE_PANEL'));
  if (panelProblem) e.problem('HANGAR_PANEL_URL', panelProblem.replace(/^HANGAR_PANEL_URL /, ''));
  let trustedProxies: ReturnType<typeof parseTrustedProxies> = parseTrustedProxies('');
  try {
    trustedProxies = parseTrustedProxies(e.str('HANGAR_TRUSTED_PROXIES'));
  } catch (err) {
    e.problem('HANGAR_TRUSTED_PROXIES', (err as Error).message.replace(/^HANGAR_TRUSTED_PROXIES: /, ''));
  }
  const [portMin, portMax] = e.str('HANGAR_PORT_RANGE')!.split('-').map(Number);
  const templates = e.str('HANGAR_TEMPLATES') ?? path.join(REPO, 'templates');

  const c = {
    panelUrl,
    panelHost: panelProblem ? '' : new URL(panelUrl).host,
    secureCookies: panelUrl.startsWith('https://'),
    listenHost: e.str('HANGAR_CORE_HOST')!,
    listenPort: e.int('HANGAR_CORE_PORT'),
    dataDir: e.str('HANGAR_DATA')!,
    templates,
    agentSocket: e.str('HANGAR_AGENT_SOCKET')!,
    agentToken: e.str('HANGAR_AGENT_TOKEN') ?? '',
    // 0: the core runs on the main server, as usual (failover.ts).
    coreOn: e.int('HANGAR_CORE_ON'),
    proxyMode: e.enum<'nginx' | 'caddy' | 'none'>('HANGAR_PROXY_MODE'),
    // Proxies (IPs/CIDRs) whose X-Forwarded-For is believed (client-ip.ts).
    trustedProxies,
    managePanelSite: e.bool('HANGAR_MANAGE_PANEL_SITE'),
    portMin,
    portMax,
    studioIdleMinutes: e.int('HANGAR_STUDIO_IDLE_MINUTES'),
    // Suggested project domain: <slug>.<suffix> (optional).
    domainSuffix: e.str('HANGAR_DOMAIN_SUFFIX') ?? '',
    // Domains that already have their own DNS record elsewhere (a wildcard
    // record does not apply to them), e.g. "www.example.com,api.example.com".
    domainBlocklist: new Set(e.list('HANGAR_DOMAIN_BLOCKLIST').map((s) => s.toLowerCase())),
    staticDir: e.str('HANGAR_PANEL_DIST') ?? path.join(REPO, 'apps/panel/dist'),
    orgName: e.str('HANGAR_ORG_NAME')!,
    publicIp: e.str('HANGAR_PUBLIC_IP') ?? '',
    publicIpv6: e.str('HANGAR_PUBLIC_IPV6') ?? '',
    dnsServers: e.list('HANGAR_DNS_SERVERS'),
    notifyAllowPrivate: e.str('HANGAR_NOTIFY_ALLOW_PRIVATE') ?? '',
    notifyTimeoutMs: e.int('HANGAR_NOTIFY_TIMEOUT_MS'),
    uptimeAllowPrivate: e.str('HANGAR_UPTIME_ALLOW_PRIVATE') ?? '',
    backupTimeUtc: e.str('HANGAR_BACKUP_TIME_UTC')!,
    backupPingUrl: e.url('HANGAR_BACKUP_PING_URL'),
    runbookUrl: e.url('HANGAR_RUNBOOK_URL'),
    reportTz: e.str('HANGAR_REPORT_TZ')!,
    reportHour: e.int('HANGAR_REPORT_HOUR'),
    reportCheckMs: e.int('HANGAR_REPORT_CHECK_MS'),
    updateChannel: e.enumOpt<'stable' | 'main'>('HANGAR_UPDATE_CHANNEL'),
    buildVersion: e.str('HANGAR_BUILD_VERSION') ?? '',
    buildCommit: e.str('HANGAR_BUILD_COMMIT') ?? '',
    githubApi: e.url('HANGAR_GITHUB_API'),
    githubWeb: e.url('HANGAR_GITHUB_WEB'),
    supabaseApi: e.url('HANGAR_SUPABASE_API'),
    cloudflareApi: e.url('HANGAR_CLOUDFLARE_API'),
    telegramApi: e.url('HANGAR_TELEGRAM_API'),
    serverGraceMs: e.int('HANGAR_SERVER_GRACE_MS'),
    checksPollMs: e.int('HANGAR_CHECKS_POLL_MS'),
    checksGraceMs: e.int('HANGAR_CHECKS_GRACE_MS'),
    checksTimeoutMs: e.int('HANGAR_CHECKS_TIMEOUT_MS'),
    savingsGraceDays: e.int('HANGAR_SAVINGS_GRACE_DAYS'),
    savingsMinRequests: e.int('HANGAR_SAVINGS_MIN_REQUESTS'),
    statsForce: e.bool('HANGAR_STATS_FORCE'),
    statsIntervalMs: e.int('HANGAR_STATS_INTERVAL_MS'),
    errorAlertIntervalMs: e.int('HANGAR_ERROR_ALERT_INTERVAL_MS'),
    logAlertIntervalMs: e.int('HANGAR_LOG_ALERT_INTERVAL_MS'),
    logLevel: e.enum<'debug' | 'info' | 'warn' | 'error'>('HANGAR_LOG_LEVEL'),
    logFormat: e.enum<'text' | 'json'>('HANGAR_LOG_FORMAT'),
  };
  e.finish();
  return c;
}

export type ServerConfig = ReturnType<typeof loadServerConfig>;

export const config: ServerConfig = loadOrExit(() => loadServerConfig(), 'core');
