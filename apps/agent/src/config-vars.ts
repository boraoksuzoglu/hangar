// The agent's environment variables (hangar.env): the single list that
// config.ts reads and scripts/gen-env-example.ts documents. Pure data.

import net from 'node:net';
import { checks, type VarSpec } from './env.ts';
import { LOG_VARS } from './log.ts';

const memory = (v: string) => (/^\d+(\.\d+)?[kmg]?$/i.test(v) ? null : 'must look like 512m, 2g or 1.5g');
const cpus = (v: string) =>
  /^\d+(\.\d+)?$/.test(v) && Number(v) > 0 ? null : 'must be a number of cores, e.g. 1 or 0.5';

export const AGENT_VARS: readonly VarSpec[] = [
  // Paths
  {
    name: 'HANGAR_HOME',
    kind: 'string',
    default: '/opt/hangar',
    group: 'Paths',
    doc: 'Root of projects/, apps/, sites/, proxy/ and src/ on the host.',
    check: checks.absPath,
  },
  {
    name: 'HANGAR_TEMPLATES',
    kind: 'string',
    group: 'Paths',
    doc: 'Compose, service, migration and skill templates. Default: templates/ of this installation (/app/templates in the image).',
    advanced: true,
    check: checks.absPath,
  },
  {
    name: 'HANGAR_SRC',
    kind: 'string',
    group: 'Paths',
    doc: 'Git checkout used by self-update. Default: $HANGAR_HOME/src.',
    advanced: true,
    check: checks.absPath,
  },
  {
    name: 'HANGAR_SPLINTER_SQL',
    kind: 'string',
    group: 'Paths',
    doc: 'SQL of the database advisor lints. Default: templates/splinter/splinter.sql.',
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
  {
    name: 'HANGAR_SOCKET_GID',
    kind: 'int',
    default: '0',
    min: 0,
    max: 2147483647,
    group: 'Core and agent',
    doc: 'Group that owns the agent socket (compose sets 1000, the core user).',
    advanced: true,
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
    name: 'HANGAR_PANEL_URL',
    kind: 'url',
    default: '',
    group: 'Panel',
    doc: 'Public address of the panel. On a joined server: the panel this server connects to.',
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
  {
    name: 'HANGAR_NGINX_ACME_WEBROOT',
    kind: 'string',
    default: '/var/www/letsencrypt',
    group: 'Proxy',
    doc: 'nginx mode: certbot webroot for HTTP-01 challenges.',
    check: checks.absPath,
  },
  {
    name: 'HANGAR_NGINX_EXTRA_INCLUDES',
    kind: 'list',
    default: '',
    group: 'Proxy',
    doc: 'nginx mode: extra files included in every rendered vhost (comma-separated), e.g. a real-IP snippet.',
  },
  {
    name: 'HANGAR_NGINX_DEFAULT_SERVER',
    kind: 'bool',
    default: 'on',
    group: 'Proxy',
    doc: 'nginx mode: add a default server that refuses unknown host names.',
  },
  {
    name: 'HANGAR_CADDY_CONTAINER',
    kind: 'string',
    default: 'hangar-caddy-1',
    group: 'Proxy',
    doc: 'caddy mode: the Caddy container to reload.',
    advanced: true,
  },
  {
    name: 'HANGAR_CADDY_EMAIL',
    kind: 'string',
    default: '',
    group: 'Proxy',
    doc: "caddy mode: ACME account email for Let's Encrypt (empty = none).",
  },
  {
    name: 'HANGAR_CADDY_LOCAL_CERTS',
    kind: 'bool',
    default: 'false',
    group: 'Proxy',
    doc: "caddy mode: use Caddy's internal CA instead of Let's Encrypt (CI and local use).",
  },
  {
    name: 'HANGAR_CADDY_TRUSTED_PROXIES',
    kind: 'string',
    default: '',
    group: 'Proxy',
    doc: 'caddy mode: IP ranges of a CDN in front (space-separated) whose client-IP headers Caddy trusts.',
  },

  // Joined servers
  {
    name: 'HANGAR_NODE_TOKEN',
    kind: 'string',
    default: '',
    group: 'Joined servers',
    doc: "A joined server's token (set by the panel's join command); enables the link to the panel.",
    secret: true,
  },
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

  // Apps and builds
  {
    name: 'HANGAR_APP_CAP_DROP',
    kind: 'string',
    default: 'NET_RAW,MKNOD,AUDIT_WRITE,SETFCAP,SETPCAP,SYS_CHROOT',
    group: 'Apps and builds',
    doc: 'Linux capabilities dropped from app, worker and cron containers (comma-separated), or none.',
  },
  {
    name: 'HANGAR_BUILD_MEMORY',
    kind: 'string',
    default: '2g',
    group: 'Apps and builds',
    doc: 'Memory limit of the image builder (BuildKit).',
    check: memory,
  },

  // Backups
  {
    name: 'HANGAR_BACKUP_AGE_RECIPIENT',
    kind: 'string',
    default: '',
    group: 'Backups',
    doc: 'age public key (age1…) backups are encrypted to. BACKUP_AGE_RECIPIENT in backup.env (set from the panel) wins.',
    check: (v) => (/^age1[0-9a-z]{20,}$/.test(v) ? null : 'must be an age public key (age1…)'),
  },
  {
    name: 'HANGAR_DRILL_MEMORY',
    kind: 'string',
    default: '2g',
    group: 'Backups',
    doc: 'Memory limit of restore-drill containers.',
    check: memory,
  },
  {
    name: 'HANGAR_DRILL_CPUS',
    kind: 'string',
    default: '1',
    group: 'Backups',
    doc: 'CPU limit of restore-drill containers (cores).',
    check: cpus,
  },

  // Notifications
  {
    name: 'HANGAR_TELEGRAM_API',
    kind: 'url',
    default: 'https://api.telegram.org',
    group: 'Notifications',
    doc: 'Telegram Bot API base URL.',
    advanced: true,
  },
  {
    name: 'HANGAR_NOTIFY_ALLOW_PRIVATE',
    kind: 'string',
    default: '',
    group: 'Notifications',
    doc: 'Let webhook-type channels reach local or private addresses: true (any) or a comma-separated host list.',
  },
  {
    name: 'HANGAR_UPTIME_ALLOW_PRIVATE',
    kind: 'string',
    default: '',
    group: 'Uptime',
    doc: 'Let uptime monitors check local or private addresses: true (any) or a comma-separated host list.',
  },

  // Updates
  {
    name: 'HANGAR_UPDATE_BRANCH',
    kind: 'string',
    default: 'main',
    group: 'Updates',
    doc: 'Branch the "main" update channel follows.',
    check: (v) => (/^[A-Za-z0-9._/-]{1,100}$/.test(v) && !v.startsWith('-') ? null : 'must be a git branch name'),
  },
  {
    name: 'HANGAR_IMAGE_TAG',
    kind: 'string',
    default: 'local',
    group: 'Updates',
    doc: 'Tag of the Hangar image (also read by compose).',
    advanced: true,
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
    doc: 'Running commit (set in the image; default: .hangar-commit in the checkout).',
    advanced: true,
  },

  // Tuning
  {
    name: 'HANGAR_META_IDLE_MS',
    kind: 'int',
    default: '900000',
    min: 10_000,
    group: 'Tuning',
    doc: "Stop a project's postgres-meta after this many idle milliseconds.",
    advanced: true,
  },

  ...LOG_VARS,
];
