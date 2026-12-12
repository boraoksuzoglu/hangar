// Landing page and site chrome, English (the source of truth). Turkish is in
// tr.ts and must have the same shape (the type checker enforces it). Docs
// pages are MDX files in content/docs, not here.
export const en = {
  meta: {
    title: 'Hangar: run Supabase, apps and databases on your own servers',
    description:
      'Hangar is an open-source control panel for your own Linux servers. It runs Supabase projects, apps and databases, with encrypted backups, point-in-time recovery and one MCP connection for AI agents.',
    ogAlt: 'Hangar: self-hosted Supabase projects, apps and services',
    docsSuffix: 'Hangar docs',
  },
  nav: {
    label: 'Main',
    features: 'Features',
    how: 'How it works',
    mcp: 'MCP',
    backups: 'Backups',
    docs: 'Docs',
    github: 'GitHub',
    home: 'Hangar home',
    language: 'Language',
    theme: 'Toggle light or dark theme',
    skip: 'Skip to content',
  },
  hero: {
    eyebrow: 'Open source · Self-hosted · AGPL-3.0',
    titleA: 'Self-host your stack',
    titleB: 'in one calm hangar.',
    lead: 'Hangar runs Supabase projects, apps and databases on your own servers. One panel to deploy, route, back up and recover them, and one MCP connection that lets your AI agents do the same.',
    primary: 'Get started',
    secondary: 'View on GitHub',
    installLabel: 'Install on a Linux server',
    copy: 'Copy',
    copied: 'Copied',
    artLabel:
      'Illustration: a hangar seen from its open door. Inside, parked in numbered bays, a Supabase project, a Next.js app, a Postgres database, a Redis queue and an analytics app; a runway line leads out of the door.',
    running: 'running',
    bay: 'Bay',
  },
  craft: {
    eyebrow: 'What it runs',
    title: 'Four kinds of craft. One hangar.',
    lead: 'Everything runs in Docker on servers you own, behind the proxy Hangar manages. Each kind has its own page in the panel and its own tools for your AI agent.',
    items: [
      {
        key: 'supabase',
        title: 'Supabase projects',
        body: 'Each project is an isolated stack built from Supabase’s official self-hosting images: Postgres, Auth, Data API, Storage, Realtime and Edge Functions, with its own address and Studio behind your login.',
        tags: ['Studio', 'Edge Functions', 'Auth settings', 'Version upgrades'],
      },
      {
        key: 'apps',
        title: 'Apps',
        body: 'Deploy from a Git repository or uploaded source: Next.js, Node, Vite and static sites, or any Dockerfile. Zero-downtime deploys, rollback, workers and cron jobs. Static sites are served by the proxy, with no container at all.',
        tags: ['Push to deploy', 'Rollback', 'Cron and workers', 'Secret files'],
      },
      {
        key: 'services',
        title: 'Services',
        body: 'Postgres, MongoDB and Redis in one click, sized Small, Medium or Large with settings tuned to the memory limit. Link one to an app and the app gets its connection URL on a private network.',
        tags: ['Postgres', 'MongoDB', 'Redis', 'Private networks'],
      },
      {
        key: 'ready',
        title: 'Ready-made apps',
        body: 'Umami, Plausible and Uptime Kuma from their official images, each with its own address, size presets and the same encrypted backups as everything else.',
        tags: ['Umami', 'Plausible', 'Uptime Kuma'],
      },
    ],
  },
  how: {
    eyebrow: 'How it works',
    title: 'From a bare server to launch in three steps.',
    steps: [
      {
        title: 'Install',
        body: 'Run the installer on a Linux server with Docker. Hangar comes up behind its own Caddy, or next to the nginx you already run, and prints a one-time setup link for the first admin.',
      },
      {
        title: 'Join more servers',
        body: 'Add a server with one command. Its agent dials out to the panel, so it needs no open port, VPN or SSH. Move apps, services and projects between servers later.',
      },
      {
        title: 'Ship',
        body: 'Create a Supabase project, deploy an app, link a database, add a domain. Certificates come from Let’s Encrypt, and Cloudflare DNS records can be created for you.',
      },
    ],
    diagram: {
      servers: 'Your servers',
      main: 'main',
      joined: 'joined',
      dialOut: 'dials out · wss',
      core: 'core',
      coreSub: 'panel · API · MCP',
      coreNote: 'no Docker access',
      agent: 'agent',
      agentSub: 'Docker · builds · backups',
      agentNote: 'a fixed set of operations',
      proxy: 'proxy',
      proxySub: 'Caddy or nginx · TLS',
      craft: 'Craft',
      internet: 'your domains',
      label:
        'Diagram: Hangar’s core (panel, API and MCP, with no Docker access) talks to the agent, the only process with Docker access. The agent runs Supabase projects, apps and services. A proxy serves them on your domains. Joined servers run their own agent, which dials out to the panel.',
    },
    splitTitle: 'Privilege split by design',
    splitBody:
      'The panel and API run as an unprivileged user without the Docker socket. Only the agent can touch Docker, through a closed list of operations over a local socket, with every command run without a shell.',
  },
  showcase: {
    eyebrow: 'The panel',
    title: 'One control tower for every server.',
    lead: 'The same panel you see here runs on your server, in English or Turkish, light or dark.',
    soon: 'Screenshot coming soon',
    items: [
      {
        key: 'overview',
        title: 'Overview map',
        body: 'Every server at a glance: projects, apps and services orbit the server they run on, with live CPU, memory and disk.',
      },
      {
        key: 'project',
        title: 'Supabase projects',
        body: 'Components, keys, Auth settings, Edge Functions, version upgrades and Studio, project by project.',
      },
      {
        key: 'deploys',
        title: 'Deploys',
        body: 'Build logs, a health-checked switch-over, deploys that wait for GitHub checks, and one-click rollback.',
      },
      {
        key: 'domains',
        title: 'Domains',
        body: 'Every address in one list: redirects, path routes, DNS hints and certificate status.',
      },
      {
        key: 'backups',
        title: 'Backups',
        body: 'Schedules, point-in-time recovery, verification and restore drill reports.',
      },
      {
        key: 'groups',
        title: 'Group canvas',
        body: 'The architecture of a product as a canvas: which app uses which database, project and route.',
      },
    ],
  },
  mcp: {
    eyebrow: 'For AI agents',
    title: 'One MCP connection. Scoped by you.',
    lead: 'Hangar ships its own MCP server. Agents create Supabase projects, apply migrations, deploy apps, read logs and check URLs, with the same rules as the panel.',
    tools: (n: number) => `${n} tools`,
    familyLabels: {
      hangar_: 'servers, domains, groups, uptime',
      supabase_: 'projects, SQL, functions, PITR',
      app_: 'deploys, files, env, jobs',
      service_: 'databases and ready-made apps',
    } as Record<string, string>,
    scopesTitle: 'Every token is cut to size',
    scopes: ['Read only', 'One project only', 'Block deletion', 'Expires in 7 to 365 days'],
    clients: 'Works with Claude Code, Claude, Codex, Gemini, VS Code and any client that speaks Streamable HTTP.',
    askLabel: 'You ask',
    ask: 'Build a todo app with Supabase auth and put it on todo.example.com.',
    agentLabel: 'The agent calls',
    more: 'Client setup',
  },
  backups: {
    eyebrow: 'Backups and recovery',
    title: 'Backups you have actually opened.',
    lead: 'A backup only counts once it has been restored. Hangar encrypts everything before it leaves the server, and then keeps proving it can bring it back.',
    items: [
      {
        title: 'Encrypted at the source',
        body: 'Backups are encrypted with age to your public key and written to any S3-compatible bucket. Hangar never overwrites or deletes them; your bucket’s rules decide retention.',
      },
      {
        title: 'Point-in-time recovery',
        body: 'Write-ahead logs are shipped at least every five minutes. Pick a moment and Hangar restores it into a new project, next to the live one.',
      },
      {
        title: 'Verification and drills',
        body: 'Verification restores the newest backups into throwaway databases. A restore drill, by hand or every month, opens everything without touching live data and estimates how long a full recovery takes.',
      },
      {
        title: 'Whole-server recovery',
        body: 'One command brings a lost main server back, with users, projects, services and apps. A lost joined server is rebuilt from the panel.',
      },
    ],
    keyNote:
      'The private key stays with you. It is pasted only for a restore, unless you choose to store it for automatic verification.',
  },
  more: {
    eyebrow: 'Also on board',
    title: 'The rest of the flight deck.',
    items: [
      {
        icon: 'globe',
        title: 'Domains and routing',
        body: 'Redirects to any URL, path routes such as /api/ to another app, catch-all domains for SaaS, and automatic Cloudflare DNS.',
      },
      {
        icon: 'server',
        title: 'Several servers',
        body: 'Join servers with one command, move resources between them, and let servers watch each other and alert when one goes quiet.',
      },
      {
        icon: 'bell',
        title: 'Notifications',
        body: 'Telegram, e-mail, Discord, Slack, ntfy and signed webhooks. Each channel picks its events, from failed deploys to a weekly report.',
      },
      {
        icon: 'clock',
        title: 'Uptime and status page',
        body: 'HTTP checks from every server, alerts when an address is down or only partly reachable, and a public status page.',
      },
      {
        icon: 'shield',
        title: 'Users and security',
        body: 'Passkeys, authenticator codes, recovery codes, trusted networks, login alerts and an audit log of every change.',
      },
      {
        icon: 'user',
        title: 'Share a server',
        body: 'Invite members who see only their own resources, with quotas for count, memory, CPU, servers and domains.',
      },
      {
        icon: 'layers',
        title: 'Groups',
        body: 'Gather the apps, services and projects of one product, and see them as an architecture canvas.',
      },
      {
        icon: 'bolt',
        title: 'Updates',
        body: 'Hangar updates itself from main or from stable releases, and upgrades each Supabase project to a new version when you choose.',
      },
    ],
  },
  open: {
    eyebrow: 'Open source',
    title: 'Yours to run, read and change.',
    body: 'Hangar is free software under the GNU AGPL-3.0. It runs Supabase’s official self-hosting images unmodified, and keeps your data on servers you control.',
    github: 'Source on GitHub',
    license: 'License',
    security: 'Security policy',
    contributing: 'Contributing',
    disclaimer: 'Hangar is not affiliated with or endorsed by Supabase, Inc.',
  },
  quick: {
    eyebrow: 'Quick start',
    title: 'Ready for takeoff.',
    lead: 'You need a Linux server (amd64 or arm64) with Docker Engine and Compose 2.24 or newer, and a domain for the panel.',
    comment: '# then open the one-time setup link it prints',
    docs: 'Read the installation guide',
  },
  footer: {
    tagline: 'Self-hosted Supabase projects, apps and services.',
    product: 'Product',
    docs: 'Docs',
    project: 'Project',
    links: {
      introduction: 'Introduction',
      quickStart: 'Quick start',
      installation: 'Installation',
      mcp: 'MCP',
      api: 'API',
      changelog: 'Changelog',
      license: 'License (AGPL-3.0)',
      security: 'Security',
      contributing: 'Contributing',
      github: 'GitHub',
    },
    rights: 'Free software under the GNU AGPL-3.0.',
  },
  docs: {
    fallbackTitle: 'Not translated yet',
    fallback: 'This page has no translation in your language yet, so the English version is shown.',
    edit: 'Edit this page on GitHub',
  },
  redirect: {
    title: 'Hangar',
    choose: 'Choose a language',
  },
};

export type Messages = typeof en;
