// The agent's configuration, read once from the environment (hangar.env) and
// validated: an invalid value stops the agent with a list of every problem.
// The variables, their defaults and docs are in config-vars.ts.

import path from 'node:path';
import { AGENT_VARS } from './config-vars.ts';
import { envReader, loadOrExit } from './env.ts';

const REPO = path.resolve(import.meta.dirname, '../../../..');

export function loadAgentConfig(env: Record<string, string | undefined> = process.env, opts: { start?: boolean } = {}) {
  const e = envReader(AGENT_VARS, env);
  const home = e.str('HANGAR_HOME')!;
  const templates = e.str('HANGAR_TEMPLATES') ?? path.join(REPO, 'templates');
  const c = {
    home,
    templates,
    src: e.str('HANGAR_SRC') ?? path.join(home, 'src'),
    splinterSql: e.str('HANGAR_SPLINTER_SQL') ?? path.join(templates, 'splinter/splinter.sql'),
    agentSocket: e.str('HANGAR_AGENT_SOCKET')!,
    agentToken: e.str('HANGAR_AGENT_TOKEN') ?? '',
    socketGid: e.int('HANGAR_SOCKET_GID'),
    corePort: e.int('HANGAR_CORE_PORT'),
    panelUrl: e.url('HANGAR_PANEL_URL'),
    proxyMode: e.enum<'nginx' | 'caddy' | 'none'>('HANGAR_PROXY_MODE'),
    nginxAcmeWebroot: e.str('HANGAR_NGINX_ACME_WEBROOT')!,
    nginxExtraIncludes: e.list('HANGAR_NGINX_EXTRA_INCLUDES'),
    nginxDefaultServer: e.bool('HANGAR_NGINX_DEFAULT_SERVER'),
    caddyContainer: e.str('HANGAR_CADDY_CONTAINER')!,
    caddyEmail: e.str('HANGAR_CADDY_EMAIL') ?? '',
    caddyLocalCerts: e.bool('HANGAR_CADDY_LOCAL_CERTS'),
    caddyTrustedProxies: e.str('HANGAR_CADDY_TRUSTED_PROXIES') ?? '',
    nodeToken: e.str('HANGAR_NODE_TOKEN') ?? '',
    publicIp: e.str('HANGAR_PUBLIC_IP') ?? '',
    publicIpv6: e.str('HANGAR_PUBLIC_IPV6') ?? '',
    appCapDrop: e.str('HANGAR_APP_CAP_DROP'),
    buildMemory: e.str('HANGAR_BUILD_MEMORY')!,
    backupAgeRecipient: e.str('HANGAR_BACKUP_AGE_RECIPIENT') ?? '',
    drillMemory: e.str('HANGAR_DRILL_MEMORY')!,
    drillCpus: e.str('HANGAR_DRILL_CPUS')!,
    telegramApi: e.url('HANGAR_TELEGRAM_API'),
    notifyAllowPrivate: e.str('HANGAR_NOTIFY_ALLOW_PRIVATE') ?? '',
    uptimeAllowPrivate: e.str('HANGAR_UPTIME_ALLOW_PRIVATE') ?? '',
    updateBranch: e.str('HANGAR_UPDATE_BRANCH')!,
    imageTag: e.str('HANGAR_IMAGE_TAG')!,
    buildVersion: e.str('HANGAR_BUILD_VERSION') ?? '',
    buildCommit: e.str('HANGAR_BUILD_COMMIT') ?? '',
    metaIdleMs: e.int('HANGAR_META_IDLE_MS'),
    logLevel: e.enum<'debug' | 'info' | 'warn' | 'error'>('HANGAR_LOG_LEVEL'),
    logFormat: e.enum<'text' | 'json'>('HANGAR_LOG_FORMAT'),
  };
  // Every request must carry the token, on the unix socket and on TCP alike:
  // an empty token never means "no auth" (this API is root on the host).
  // Checked when the agent starts (main.ts), not when a module or a test
  // only reads a setting.
  if (opts.start && !c.agentToken)
    e.problem(
      'HANGAR_AGENT_TOKEN',
      'is empty; the agent refuses to start without it (install.sh generates one: openssl rand -hex 32)',
    );
  if (opts.start && c.nodeToken && !c.panelUrl)
    e.problem('HANGAR_PANEL_URL', 'is required on a joined server (HANGAR_NODE_TOKEN is set)');
  e.finish();
  return c;
}

export type AgentConfig = ReturnType<typeof loadAgentConfig>;

/**
 * Loaded lazily on first use: modules the core also imports (notify-format,
 * net-guard, uptime, drill-plan) must not need the agent's configuration.
 */
let cached: AgentConfig | null = null;
export function agentConfig(): AgentConfig {
  return (cached ??= loadOrExit(() => loadAgentConfig(), 'agent'));
}

/** The configuration for starting the agent: also refuses an empty token. */
export function startConfig(): AgentConfig {
  return (cached = loadOrExit(() => loadAgentConfig(process.env, { start: true }), 'agent'));
}

/** Reads the environment again (tests that change it between cases). */
export function reloadAgentConfig(): AgentConfig {
  cached = null;
  return agentConfig();
}
