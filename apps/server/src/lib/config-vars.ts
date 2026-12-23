// The core's environment variables (hangar.env): the single list that
// config.ts reads and scripts/gen-env-example.ts documents. Pure data.

import net from 'node:net';
import { checks, type VarSpec } from '../../../agent/src/lib/env.ts';
import { LOG_VARS } from '../../../agent/src/lib/log.ts';

const ip = (v: string) => (net.isIP(v) ? null : 'must be an IP address');
// A resolver: an IP, optionally with a port (1.1.1.1:53, [2606:4700::1111]:53).
const resolver = (v: string) => {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(v) ?? /^([^:]+)(?::(\d+))?$/.exec(v);
  const host = m ? m[1] : v;
  return net.isIP(host) && (!m?.[2] || Number(m[2]) <= 65535) ? null : 'must be resolver IPs (optionally IP:port)';
};

export const SERVER_VARS: readonly VarSpec[] = [
  // Panel
  {
    name: 'HANGAR_PANEL_URL',
    kind: 'url',
    default: 'http://127.0.0.1:54000',
    group: 'Panel',
    doc: 'Public address of the panel (https://…). Used for the host check, Secure cookies, links in notifications and the MCP URL. Plain http only for localhost, 127.0.0.1 and [::1].',
  },
  {
    name: 'HANGAR_ALLOW_INSECURE_PANEL',
    kind: 'bool',
    default: 'false',
    group: 'Panel',
    doc: 'Allow a plain http:// panel address on another host (logins, cookies and the join command then travel unencrypted).',
  },
  {
    name: 'HANGAR_CORE_HOST',
    kind: 'string',
    default: '127.0.0.1',
    group: 'Panel',
    doc: 'Address the core listens on. Keep 127.0.0.1 behind the managed proxy.',
    check: ip,
  },
  {
    name: 'HANGAR_CORE_PORT',
    kind: 'int',
    default: '54000',
    min: 1,
    max: 65535,
    group: 'Panel',
    doc: 'Port the core (panel and API) listens on; the proxy forwards the panel domain to it.',
  },
  {
    name: 'HANGAR_TRUSTED_PROXIES',
    kind: 'string',
    default: '',
    group: 'Panel',
    doc: 'IPs or CIDR ranges of your own proxies in front of the core (comma-separated) whose X-Forwarded-For is believed. Needed with HANGAR_PROXY_MODE=none behind another proxy.',
  },
  {
    name: 'HANGAR_MANAGE_PANEL_SITE',
    kind: 'bool',
    default: 'true',
    group: 'Panel',
    doc: "The proxy also serves the panel's domain (https panel addresses only).",
  },
  {
    name: 'HANGAR_ORG_NAME',
    kind: 'string',
    default: 'Hangar',
    group: 'Panel',
    doc: 'Name shown in the panel and in emails.',
  },
  {
    name: 'HANGAR_PANEL_DIST',
    kind: 'string',
    group: 'Panel',
    doc: 'Built panel (SPA). Default: apps/panel/dist of this installation.',
    advanced: true,
    check: checks.absPath,
  },

  // Paths
  {
    name: 'HANGAR_DATA',
    kind: 'string',
    default: '/opt/hangar/data',
    group: 'Paths',
    doc: 'Core data: SQLite database, secret.key, uploads (compose mounts $HANGAR_HOME/data at /data).',
    check: checks.absPath,
  },
  {
    name: 'HANGAR_TEMPLATES',
    kind: 'string',
    group: 'Paths',
    doc: 'Compose, service and migration templates. Default: templates/ of this installation (/app/templates in the image).',
    advanced: true,
    check: checks.absPath,
  },

  // Core <-> agent
  {
    name: 'HANGAR_AGENT_SOCKET',
    kind: 'string',
    default: '/run/hangar/agent.sock',
    group: 'Core and agent',
    doc: 'Unix socket of the agent, or a TCP port number on 127.0.0.1 (development).',
    check: checks.socket,
  },
  {
    name: 'HANGAR_AGENT_TOKEN',
    kind: 'string',
    default: '',
    group: 'Core and agent',
    doc: 'Shared secret between core and agent (required; install.sh generates it with openssl rand -hex 32).',
    secret: true,
  },

  // Proxy
  {
    name: 'HANGAR_PROXY_MODE',
    kind: 'enum',
    values: ['nginx', 'caddy', 'none'],
    default: 'nginx',
    group: 'Proxy',
    doc: "nginx (the host's nginx, synced by a systemd path unit), caddy (Hangar's own, ports 80/443) or none.",
  },

  // Projects and domains
  {
    name: 'HANGAR_PORT_RANGE',
    kind: 'string',
    default: '54100-54999',
    group: 'Projects and domains',
    doc: 'Localhost ports for project gateways, apps and services (FROM-TO, above 1024).',
    check: (v) => {
      const m = /^(\d+)-(\d+)$/.exec(v);
      return m && Number(m[1]) > 1024 && Number(m[2]) > Number(m[1]) && Number(m[2]) <= 65535
        ? null
        : 'must look like 54100-54999 (above 1024, FROM below TO)';
    },
  },
  {
    name: 'HANGAR_DOMAIN_SUFFIX',
    kind: 'string',
    default: '',
    group: 'Projects and domains',
    doc: 'Suggested address for new resources: <slug>.<suffix> (empty = no suggestion).',
    check: (v) =>
      /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(v) ? null : 'must be a domain',
  },
  {
    name: 'HANGAR_DOMAIN_BLOCKLIST',
    kind: 'list',
    default: '',
    group: 'Projects and domains',
    doc: 'Names that have their own DNS records elsewhere, so a wildcard record does not cover them (comma-separated).',
  },
  {
    name: 'HANGAR_STUDIO_IDLE_MINUTES',
    kind: 'int',
    default: '20',
    min: 1,
    max: 10_080,
    group: 'Projects and domains',
    doc: "Stop a project's Supabase Studio after this many idle minutes.",
  },

  // Network
  {
    name: 'HANGAR_PUBLIC_IP',
    kind: 'string',
    default: '',
    group: 'Network',
    doc: 'Public IPv4 address for DNS records. Empty: detected automatically.',
    check: (v) => (net.isIPv4(v) ? null : 'must be an IPv4 address'),
  },
  {
    name: 'HANGAR_PUBLIC_IPV6',
    kind: 'string',
    default: '',
    group: 'Network',
    doc: 'Public IPv6 address for DNS records. Empty: detected automatically.',
    check: (v) => (net.isIPv6(v) ? null : 'must be an IPv6 address'),
  },
  {
    name: 'HANGAR_DNS_SERVERS',
    kind: 'list',
    default: '1.1.1.1,8.8.8.8',
    group: 'Network',
    doc: 'Resolvers used for DNS checks (comma-separated IPs, optionally IP:port).',
    check: resolver,
  },

  // Notifications
  {
    name: 'HANGAR_NOTIFY_ALLOW_PRIVATE',
    kind: 'string',
    default: '',
    group: 'Notifications',
    doc: 'Let webhook-type channels reach local or private addresses: true (any) or a comma-separated host list.',
  },
  {
    name: 'HANGAR_NOTIFY_TIMEOUT_MS',
    kind: 'int',
    default: '15000',
    min: 1000,
    max: 120_000,
    group: 'Notifications',
    doc: 'Delivery timeout per channel (milliseconds).',
    advanced: true,
  },
  {
    name: 'HANGAR_UPTIME_ALLOW_PRIVATE',
    kind: 'string',
    default: '',
    group: 'Uptime',
    doc: 'Let uptime monitors check local or private addresses: true (any) or a comma-separated host list.',
  },

  // Backups
  {
    name: 'HANGAR_BACKUP_TIME_UTC',
    kind: 'string',
    default: '00:30',
    group: 'Backups',
    doc: 'Nightly backup time (HH:MM, UTC). The panel setting wins.',
    check: checks.hhmm,
  },
  {
    name: 'HANGAR_BACKUP_PING_URL',
    kind: 'url',
    default: '',
    group: 'Backups',
    doc: 'Healthcheck URL pinged after the nightly backup (<url>/fail on errors), e.g. a healthchecks.io check.',
  },
  {
    name: 'HANGAR_RUNBOOK_URL',
    kind: 'url',
    default: 'https://hangar.borao.dev/docs/disaster-recovery',
    group: 'Backups',
    doc: 'Disaster-recovery runbook linked from restore-drill reports.',
  },

  // Reports
  {
    name: 'HANGAR_REPORT_TZ',
    kind: 'string',
    default: 'UTC',
    group: 'Reports',
    doc: 'Time zone of the weekly report (IANA name, e.g. Europe/Berlin). The panel setting wins.',
    check: checks.timeZone,
  },
  {
    name: 'HANGAR_REPORT_HOUR',
    kind: 'int',
    default: '9',
    min: 0,
    max: 23,
    group: 'Reports',
    doc: 'Hour of the weekly report on Mondays, in HANGAR_REPORT_TZ. The panel setting wins.',
  },

  // Updates
  {
    name: 'HANGAR_UPDATE_CHANNEL',
    kind: 'enum',
    values: ['stable', 'main'],
    group: 'Updates',
    doc: 'stable (published releases) or main (every commit). The panel setting wins. Unset: stable for new installs; installs made before this setting existed keep main.',
  },
  {
    name: 'HANGAR_BUILD_VERSION',
    kind: 'string',
    group: 'Updates',
    doc: 'Running version (set in the image; default: the VERSION file).',
    advanced: true,
  },
  {
    name: 'HANGAR_BUILD_COMMIT',
    kind: 'string',
    group: 'Updates',
    doc: 'Running commit (set in the image).',
    advanced: true,
  },
  {
    name: 'HANGAR_CORE_ON',
    kind: 'int',
    default: '0',
    min: 0,
    group: 'Core and agent',
    doc: 'Set by Hangar itself: the joined server that runs the panel while failover has moved it there.',
    advanced: true,
  },

  // Integrations
  {
    name: 'HANGAR_GITHUB_API',
    kind: 'url',
    default: 'https://api.github.com',
    group: 'Integrations',
    doc: 'GitHub API (GitHub App, update checks).',
    advanced: true,
  },
  {
    name: 'HANGAR_GITHUB_WEB',
    kind: 'url',
    default: 'https://github.com',
    group: 'Integrations',
    doc: 'GitHub web address (GitHub App setup, release links).',
    advanced: true,
  },
  {
    name: 'HANGAR_SUPABASE_API',
    kind: 'url',
    default: 'https://api.supabase.com',
    group: 'Integrations',
    doc: 'supabase.com Management API (import and export).',
    advanced: true,
  },
  {
    name: 'HANGAR_CLOUDFLARE_API',
    kind: 'url',
    default: 'https://api.cloudflare.com',
    group: 'Integrations',
    doc: 'Cloudflare API (DNS automation).',
    advanced: true,
  },
  {
    name: 'HANGAR_TELEGRAM_API',
    kind: 'url',
    default: 'https://api.telegram.org',
    group: 'Notifications',
    doc: 'Telegram Bot API base URL.',
    advanced: true,
  },

  // Tuning and test knobs
  {
    name: 'HANGAR_SERVER_GRACE_MS',
    kind: 'int',
    default: '180000',
    min: 0,
    group: 'Tuning',
    doc: 'How long a joined server may be offline before the "server unreachable" alert (ms).',
    advanced: true,
  },
  {
    name: 'HANGAR_CHECKS_POLL_MS',
    kind: 'int',
    default: '30000',
    min: 100,
    group: 'Tuning',
    doc: '"Deploy after GitHub checks": polling interval (ms).',
    advanced: true,
  },
  {
    name: 'HANGAR_CHECKS_GRACE_MS',
    kind: 'int',
    default: '120000',
    min: 0,
    group: 'Tuning',
    doc: '"Deploy after GitHub checks": wait this long for expected checks to appear (ms).',
    advanced: true,
  },
  {
    name: 'HANGAR_CHECKS_TIMEOUT_MS',
    kind: 'int',
    default: '3600000',
    min: 1000,
    group: 'Tuning',
    doc: '"Deploy after GitHub checks": give up after this long (ms).',
    advanced: true,
  },
  {
    name: 'HANGAR_SAVINGS_GRACE_DAYS',
    kind: 'int',
    default: '14',
    min: 0,
    group: 'Tuning',
    doc: 'Savings suggestions: minimum project age (days).',
    advanced: true,
  },
  {
    name: 'HANGAR_SAVINGS_MIN_REQUESTS',
    kind: 'int',
    default: '100',
    min: 0,
    group: 'Tuning',
    doc: 'Savings suggestions: minimum requests in the window before a project counts as used.',
    advanced: true,
  },
  {
    name: 'HANGAR_STATS_FORCE',
    kind: 'bool',
    default: 'false',
    group: 'Tuning',
    doc: 'Collect request statistics even when the proxy is not nginx (tests).',
    advanced: true,
  },
  {
    name: 'HANGAR_STATS_INTERVAL_MS',
    kind: 'int',
    default: '60000',
    min: 100,
    group: 'Tuning',
    doc: 'Request statistics collection interval (ms).',
    advanced: true,
  },
  {
    name: 'HANGAR_ERROR_ALERT_INTERVAL_MS',
    kind: 'int',
    default: '60000',
    min: 100,
    group: 'Tuning',
    doc: '5xx-spike check interval (ms).',
    advanced: true,
  },
  {
    name: 'HANGAR_LOG_ALERT_INTERVAL_MS',
    kind: 'int',
    default: '180000',
    min: 100,
    group: 'Tuning',
    doc: 'Log error-flood check interval (ms).',
    advanced: true,
  },
  {
    name: 'HANGAR_REPORT_CHECK_MS',
    kind: 'int',
    default: '900000',
    min: 100,
    group: 'Tuning',
    doc: 'Weekly report scheduler tick (ms).',
    advanced: true,
  },

  ...LOG_VARS,
];
