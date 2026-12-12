// The texts of the landing page and the site chrome. Docs pages are MDX files
// in content/docs, not here.
/** A comparison cell's verdict: yes, partly, no, or a different model altogether. */
export type Mark = 'yes' | 'part' | 'no' | 'na';

export const t = {
  meta: {
    title: 'Hangar: run Supabase, apps and databases on your own servers',
    description:
      'Hangar is an open-source control panel for your own Linux servers. It runs Supabase projects, apps and databases, with encrypted backups, point-in-time recovery and one MCP connection for AI agents.',
    ogAlt: 'Hangar: self-hosted Supabase projects, apps and services',
    docsSuffix: 'Hangar docs',
  },
  nav: {
    label: 'Main',
    supabase: 'Supabase',
    features: 'Features',
    how: 'How it works',
    mcp: 'MCP',
    backups: 'Backups',
    docs: 'Docs',
    github: 'GitHub',
    home: 'Hangar home',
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
    // The "Install with AI" block under the install command; the prompts point
    // at content/docs/install-with-ai.mdx as Markdown.
    ai: {
      title: 'Or let your AI install it',
      tabsLabel: 'Kind of AI assistant',
      agent: {
        tab: 'Coding agent',
        hint: 'Claude Code, Codex, Cursor: it runs the steps on your server over SSH.',
        prompt:
          'Install Hangar on my server <user@host> with the panel at <hangar.your-domain>. Follow https://hangar.borao.dev/docs/install-with-ai.md exactly.',
      },
      chat: {
        tab: 'Chat assistant',
        hint: 'Claude, ChatGPT: it walks you through, one command at a time.',
        prompt:
          'Help me install Hangar on my Linux server with the panel at <hangar.your-domain>. Follow https://hangar.borao.dev/docs/install-with-ai.md exactly: give me one step at a time and wait for my output.',
      },
      openIn: 'Open in',
      note: 'It asks before every decision. You create the admin account yourself.',
      guide: 'What the agent does',
    },
  },
  supabase: {
    eyebrow: 'Supabase, many projects',
    title: 'The supabase.com experience, on servers you own.',
    lead: 'Self-hosted Supabase ships as one Docker Compose stack per project. Hangar runs many of them for you, on every server you own, from one panel.',
    before: {
      label: 'Self-hosted Supabase as shipped',
      lines: [
        'One Compose stack per project, set up by hand',
        'Secrets, reverse proxy and TLS are up to you',
        'Backups are up to you; no point-in-time recovery',
        'Each Studio sees only its own project',
      ],
    },
    after: {
      label: 'With Hangar',
      lines: [
        'A new project in one click, or from your AI assistant',
        'Secrets generated, certificates issued for you',
        'Encrypted backups, point-in-time recovery, restore drills',
        'Every project on every server, in one panel',
      ],
    },
    shotAlt:
      'Hangar’s page for a Supabase project: its address, Studio, the project URL and its publishable and anon keys.',
    table: {
      caption: 'How Hangar compares with Supabase’s own self-hosting setup and with Supabase Cloud',
      feature: 'Feature',
      cols: { self: 'Self-hosted Supabase', cloud: 'Supabase Cloud', hangar: 'Hangar' },
      colNotes: { self: 'official Docker Compose', cloud: 'supabase.com', hangar: 'on your servers' },
      marks: { yes: 'Yes', part: 'Partly', no: 'No', na: 'Different model' } as Record<Mark, string>,
      // The essentials; the full comparison is content/docs/supabase-comparison.mdx.
      rows: [
        {
          label: 'Many projects, one dashboard',
          self: ['no', 'Studio shows one project; every stack stands alone.'],
          cloud: ['yes', 'Organizations and projects in one dashboard.'],
          hangar: ['yes', 'Every project on every server, in one panel.'],
        },
        {
          label: 'Backups and point-in-time recovery',
          self: ['no', 'Up to you: no managed backups or PITR.'],
          cloud: ['yes', 'Daily backups on paid plans; PITR is a paid add-on.'],
          hangar: ['yes', 'Encrypted backups to your S3 bucket, PITR and restore drills.'],
        },
        {
          label: 'Custom domains and TLS',
          self: ['part', 'Bring your own reverse proxy, such as Caddy or nginx.'],
          cloud: ['yes', 'A paid add-on, per domain and project.'],
          hangar: ['yes', 'Any number per project; certificates are automatic.'],
        },
        {
          label: 'Where it runs',
          self: ['yes', 'Your server. Moving a stack is a dump and restore by hand.'],
          cloud: ['na', 'Supabase’s cloud, in a region you pick once.'],
          hangar: ['yes', 'Your servers. Move a project between them; the original is kept until you remove it.'],
        },
        {
          label: 'Cost',
          self: ['yes', 'Your hardware, no per-project fee.'],
          cloud: ['na', 'A plan plus compute per project. Free: two active projects, paused after a week idle.'],
          hangar: ['yes', 'Your hardware, no per-project fee. Free software under the AGPL-3.0.'],
        },
      ] as { label: string; self: [Mark, string]; cloud: [Mark, string]; hangar: [Mark, string] }[],
    },
    note: 'Checked against Supabase’s documentation and pricing page in December 2026. Supabase Cloud has features Hangar does not, such as branching and read replicas.',
    full: 'See the full comparison',
    docs: 'Supabase projects in Hangar',
  },
  light: {
    eyebrow: 'Light by design',
    title: 'Hangar keeps Supabase light.',
    lead: 'A project runs only the Supabase components it needs, and the tools you open now and then start when you use them. A small server fits more projects.',
    presetsLabel: 'Pick what a project runs',
    // Idle memory as measured and shown by the panel (apps/panel/src/SupabaseComponents.tsx).
    presets: [
      { name: 'Database only', runs: 'Postgres and the API gateway', mb: 140 },
      { name: 'Lite', runs: '+ Auth', mb: 155 },
      { name: 'Standard', runs: '+ Data API and Storage', mb: 370, tag: 'default' },
      { name: 'Full', runs: '+ Image transformations and Realtime', mb: 675 },
    ] as { name: string; runs: string; mb: number; tag?: string }[],
    mbNote:
      'Idle memory, measured on a running project: the same estimate the panel shows when you pick components. Add or remove a component later; its data is kept. Every container also has a memory limit.',
    onDemandLabel: 'On demand',
    studio: 'Studio starts when you open it and stops after 20 idle minutes.',
    others: [
      'The SQL tools (postgres-meta) start when needed and stop after 15 idle minutes once Studio is closed.',
      'The Edge Functions runtime runs only while the project has functions.',
    ],
    docs: 'How components work',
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
  // Checked against /docs/servers: one join command, moves of projects, apps
  // and services, and the Overview map with one hub per server.
  servers: {
    eyebrow: 'Several servers',
    title: 'Many servers. One map.',
    lead: 'Join a server with one command, move projects, apps and services between servers, and see all of it on one map in one panel.',
    hint: 'The panel’s Overview map, with made-up resources. Click or tap a server to zoom in, then anything on it for details. Escape, the background or All servers zooms out.',
    docs: 'How servers work',
    map: {
      label: 'Demo of the Overview map',
      description:
        'Three servers, main, eu-2 and edge, each a hub with its Supabase projects, apps, services and groups around it. Select a server to zoom in to it, and a resource for its details.',
      all: 'All servers',
      back: 'All servers',
      zoomIn: 'zoom in',
      close: 'Close',
      resources: '{n} resources',
      kinds: { group: 'Groups', supabase: 'Supabase', app: 'Apps', service: 'Services', other: 'Other' },
      kind: {
        group: 'Group',
        supabase: 'Supabase project',
        app: 'App',
        ready: 'Ready-made app',
        service: 'Service',
        other: 'Other system',
      },
      status: { running: 'Running', starting: 'Starting', stopped: 'Stopped' },
      core: { cpu: 'CPU', ram: 'RAM', disk: 'DISK', up: 'UP', days: '{n} days' },
      fields: {
        server: 'Server',
        address: 'Address',
        memory: 'Memory',
        links: 'Links',
        usedBy: 'Used by',
        members: 'Members',
      },
      private: 'Private network',
      noContainer: 'no container: the proxy serves it',
      stopped: 'stopped',
      legendLinked: 'linked',
      legendRunning: 'running',
      openCanvas: 'Open its canvas',
    },
  },
  // Checked against /docs/concepts#groups and apps/server/src/group-graph.ts:
  // members are apps, services (ready-made apps too) and Supabase projects;
  // the workers and cron jobs of member apps get cards of their own; arrows go
  // from each consumer to what it uses; the layout is saved on the group for
  // everyone. A group is only a label: nothing else (notifications, quotas)
  // works per group, so the copy claims nothing more.
  groups: {
    eyebrow: 'Groups',
    title: 'One product. One canvas.',
    lead: 'Put an app, its database and the ready-made apps around it in a group. Its canvas shows them with the app’s workers and cron jobs, draws what depends on what, and keeps one layout for everyone.',
    hint: 'The panel’s group canvas, with made-up resources. Drag the background to pan, scroll or pinch to zoom, drag a card to move it, and click it for details; on a phone, tap a card. A group is only a label: it changes nothing about how its members run.',
    docs: 'How groups work',
    canvas: {
      label: 'Demo of a group canvas',
      description:
        'One card per member of the group, and for each worker and cron job, with arrows from each consumer to what it uses. Select a card for its details.',
      keys: 'Arrow keys pan the canvas, or move the focused card. Plus and minus zoom, 0 fits, Escape closes the details.',
      groups: 'Example groups',
      resources: '{n} resources',
      servers: '{n} servers',
      wheel: 'Click the canvas first to zoom with the wheel',
      reset: 'Reset',
      resetLayout: 'Reset layout',
      resetTitle: 'Return the cards to the automatic layout',
      resetDisabled: 'The cards are in the automatic layout',
      zoomOut: 'Zoom out',
      zoomIn: 'Zoom in',
      fit: 'Fit to screen',
      moved: '{name} moved',
      status: { running: 'Running', scheduled: 'Scheduled', stopped: 'Stopped' },
      type: {
        app: 'App',
        service: 'Service',
        project: 'Supabase',
        worker: 'Worker',
        cron: 'Cron job',
        ready: 'Ready-made app',
      },
      card: {
        static: 'static',
        noDomain: 'no domain',
        supabaseProject: 'Supabase project',
        server: 'Server: {name}',
      },
      inspector: {
        label: '{name} details',
        readyEyebrow: '{name} · ready-made app',
        server: 'server: {name}',
        close: 'Close (Esc)',
        memory: 'Memory',
        cpu: 'CPU',
        memoryLimit: 'limit {limit}',
        schedule: 'Schedule',
        command: 'Command',
        lastRun: 'last run: {when}',
        nextRun: 'next: {when}',
        domains: 'Domains',
        noDomain: 'no domain',
        routeTitle: 'Path (on another app’s domain)',
        lastDeploy: 'Last deploy',
        containers: 'Containers',
        data: 'Data',
        links: 'Links',
      },
      deploy: { live: 'live' },
      link: {
        route: 'path {path}',
        jobApp: 'app',
        cron: 'cron job',
        worker: 'worker',
        supabase: 'Supabase',
        uses: 'uses',
        usedBy: 'used by',
      },
    },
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
    edit: 'Edit this page on GitHub',
  },
};

export type Messages = typeof t;
