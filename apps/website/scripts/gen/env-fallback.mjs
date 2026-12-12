// Used only while the repository has no hangar.env.example: the variables
// of $HANGAR_HOME/hangar.env, checked against the core, the agent and the
// scripts. Once hangar.env.example exists it is the source and this file
// can be deleted.
export const FALLBACK_SOURCE = 'scripts/gen/env-fallback.mjs (no hangar.env.example yet)';

export const SECTIONS = [
  {
    title: 'Panel and network',
    vars: [
      [
        'HANGAR_PANEL_URL',
        'http://127.0.0.1:54000',
        'Public address of the panel. Must be https:// except on localhost. Used for the host check, secure cookies, the MCP URL and links in notifications. On a joined server: the panel it connects to.',
      ],
      [
        'HANGAR_ALLOW_INSECURE_PANEL',
        '',
        'Set to 1 to allow an http:// panel address that is not localhost (sign-ins and cookies then travel unencrypted).',
      ],
      [
        'HANGAR_PROXY_MODE',
        'nginx',
        'nginx (use the server’s nginx), caddy (Hangar’s own Caddy on 80/443) or none (your own proxy in front).',
      ],
      [
        'HANGAR_TRUSTED_PROXIES',
        '',
        'Comma-separated IPs or CIDRs of your own reverse proxy (mode none). The client address is then read from X-Forwarded-For.',
      ],
      ['HANGAR_CORE_HOST', '127.0.0.1', 'Address the core (panel and API) listens on.'],
      ['HANGAR_CORE_PORT', '54000', 'Port of the core on that address.'],
      ['HANGAR_PORT_RANGE', '54100-54999', 'Localhost ports for project gateways, apps and services.'],
      ['HANGAR_MANAGE_PANEL_SITE', 'true', 'The proxy also serves the panel’s own domain.'],
      ['HANGAR_ORG_NAME', 'Hangar', 'Name shown in the panel and in notifications.'],
    ],
  },
  {
    title: 'Domains and DNS',
    vars: [
      ['HANGAR_DOMAIN_SUFFIX', '', 'Suggested address for new resources: <slug>.<suffix>.'],
      [
        'HANGAR_DOMAIN_BLOCKLIST',
        '',
        'Comma-separated names that have their own DNS records elsewhere and must not be used.',
      ],
      ['HANGAR_PUBLIC_IP', 'detected', 'IPv4 address used for DNS records and checks.'],
      ['HANGAR_PUBLIC_IPV6', 'detected', 'IPv6 address used for DNS records and checks.'],
      ['HANGAR_DNS_SERVERS', '1.1.1.1,8.8.8.8', 'Resolvers used for DNS checks.'],
    ],
  },
  {
    title: 'nginx mode',
    vars: [
      ['HANGAR_NGINX_ACME_WEBROOT', '/var/www/letsencrypt', 'certbot webroot for HTTP-01 challenges.'],
      [
        'HANGAR_NGINX_EXTRA_INCLUDES',
        '',
        'Comma-separated files included in every vhost Hangar writes (for example a Cloudflare real-IP snippet).',
      ],
      ['HANGAR_NGINX_DEFAULT_SERVER', 'on', 'off: do not add the default server that refuses unknown host names.'],
      ['HANGAR_CERTBOT_EMAIL', '', 'E-mail for the Let’s Encrypt account.'],
    ],
  },
  {
    title: 'Caddy mode',
    vars: [
      ['HANGAR_CADDY_EMAIL', '', 'E-mail for the ACME account.'],
      [
        'HANGAR_CADDY_LOCAL_CERTS',
        'false',
        'true: certificates from Caddy’s internal CA (tests and private networks; browsers warn).',
      ],
      [
        'HANGAR_CADDY_TRUSTED_PROXIES',
        '',
        'Space-separated ranges of a CDN in front (for example Cloudflare’s), so the real client address is used.',
      ],
      ['HANGAR_CADDY_CONTAINER', 'hangar-caddy-1', 'Caddy container to reload.'],
    ],
  },
  {
    title: 'Supabase projects and apps',
    vars: [
      ['HANGAR_STUDIO_IDLE_MINUTES', '20', 'Stop Supabase Studio after this many idle minutes.'],
      ['HANGAR_META_IDLE_MS', '900000', 'Stop postgres-meta after this long without use (milliseconds).'],
      ['HANGAR_BUILD_MEMORY', '2g', 'Memory of the app image builder.'],
      [
        'HANGAR_APP_CAP_DROP',
        'NET_RAW,MKNOD,AUDIT_WRITE,SETFCAP,SETPCAP,SYS_CHROOT',
        'Linux capabilities removed from app, worker and job containers (none: remove nothing extra). Applies at the next deploy.',
      ],
    ],
  },
  {
    title: 'Backups',
    vars: [
      ['HANGAR_BACKUP_TIME_UTC', '00:30', 'Time of the first backup of the day, until it is changed in the panel.'],
      [
        'HANGAR_BACKUP_PING_URL',
        '',
        'Healthcheck URL pinged after each scheduled run (<url>/fail when something failed).',
      ],
      ['HANGAR_BACKUP_AGE_RECIPIENT', '', 'Older way to set the age public key; the key saved in the panel wins.'],
      ['HANGAR_DRILL_MEMORY', '2g', 'Memory limit of restore-drill containers.'],
      ['HANGAR_DRILL_CPUS', '1', 'CPU limit of restore-drill containers.'],
      ['HANGAR_RUNBOOK_URL', 'the disaster recovery docs', 'Link shown in restore-drill reports.'],
    ],
  },
  {
    title: 'Notifications, uptime and reports',
    vars: [
      [
        'HANGAR_NOTIFY_ALLOW_PRIVATE',
        '',
        'Let webhook-type channels reach private addresses: true, * or a comma-separated host list.',
      ],
      ['HANGAR_UPTIME_ALLOW_PRIVATE', '', 'Let uptime monitors reach private addresses (same format).'],
      ['HANGAR_NOTIFY_TIMEOUT_MS', '15000', 'Delivery timeout per channel.'],
      ['HANGAR_REPORT_TZ', 'UTC', 'Time zone of the weekly report.'],
      ['HANGAR_REPORT_HOUR', '9', 'Hour of the weekly report (Mondays).'],
      ['HANGAR_SERVER_GRACE_MS', '180000', 'How long a joined server may be offline before an alert.'],
      ['HANGAR_STATS_FORCE', '', 'Collect request statistics even when the proxy mode is not nginx.'],
      ['HANGAR_SAVINGS_GRACE_DAYS', '14', 'Days of data before suggesting to turn off unused Supabase components.'],
      ['HANGAR_SAVINGS_MIN_REQUESTS', '100', 'Requests a project needs before such a suggestion.'],
    ],
  },
  {
    title: 'Deploys after GitHub checks',
    vars: [
      ['HANGAR_CHECKS_POLL_MS', '30000', 'How often pending checks are polled.'],
      ['HANGAR_CHECKS_GRACE_MS', '120000', 'Wait this long for checks to appear before deploying anyway.'],
      ['HANGAR_CHECKS_TIMEOUT_MS', '3600000', 'Skip the deploy when checks are still pending after this long.'],
    ],
  },
  {
    title: 'Updates',
    vars: [
      [
        'HANGAR_UPDATE_CHANNEL',
        '',
        'stable (release tags) or main (every commit). The panel setting wins. Unset: stable for new installs.',
      ],
      ['HANGAR_UPDATE_BRANCH', 'main', 'Branch used by self-update.'],
      ['HANGAR_SRC', '$HANGAR_HOME/src', 'Checkout used by self-update.'],
      ['HANGAR_IMAGE_TAG', 'local', 'Tag of the Hangar image.'],
    ],
  },
  {
    title: 'Internal (set by the installer)',
    vars: [
      ['HANGAR_HOME', '/opt/hangar', 'Root of projects/, apps/, sites/, proxy/ and config/.'],
      ['HANGAR_DATA', '/opt/hangar/data', 'Registry database, encryption key and uploads.'],
      [
        'HANGAR_AGENT_TOKEN',
        'generated',
        'Shared secret between the core and the agent. The agent refuses to start without it.',
      ],
      ['HANGAR_AGENT_SOCKET', '/run/hangar/agent.sock', 'Unix socket between the core and the agent.'],
      ['HANGAR_ROLE', 'main', 'node on a joined server.'],
      ['HANGAR_NODE_TOKEN', '', 'A joined server’s token for the panel.'],
    ],
  },
];
