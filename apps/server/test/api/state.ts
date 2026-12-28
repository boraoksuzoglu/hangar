// What the fake agent and the fake outside world know and were asked.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import http from 'node:http';
import { mailTemplateViews } from '../../../agent/src/supabase/mail-templates.ts';

export const CORE_PORT = 54980;

export const AGENT_PORT = 54981;

export const GITHUB_PORT = 54982;

export const PANEL = 'https://panel.example.com';

export const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-api-'));

export const ghKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

export const ghCalls: string[] = [];

// Fake GitHub checks per commit (deploy after checks), the app's and the
// installation's permissions, and commits whose checks the API refuses.
export const ghChecks = new Map<string, { runs?: unknown[]; statuses?: unknown[]; suites?: unknown[] }>();

export const ghForbidden = new Set<string>();

export const tgMessages: { chat_id: string; text: string }[] = [];

export const hookCalls: { path: string; body: any; headers: http.IncomingHttpHeaders }[] = [];

export const tgUpdates: unknown[] = [
  { message: { chat: { id: 4242, first_name: 'Ada', type: 'private' }, text: '/start' } },
];

export const agentCalls: string[] = [];
// the bucket of the Storage files
export const features = new Map<string, boolean>();
// fake agent: realtime per project
export const created = new Set<string>();

export const fakeServices = new Map<
  string,
  {
    template: string;
    port: number;
    public: boolean;
    url: string;
    size?: string | null;
    mode?: string | null;
    memory?: string;
    cpus?: string;
  }
>();

export const sizeCalls: { slug: string; body: any }[] = [];

// Fake agent: apps with a cron job container running (a move's write fence sees it).
export const agentJobsRunning = new Set<string>();

// Fake agent: services' .env texts (moves keep them) and staged ones.
export const mainEnv = new Map<string, string>();

export const mainStaged = new Map<string, string>();

const sizes = (main: string, mbs: number[]) =>
  ['small', 'medium', 'large'].map((id, i) => ({
    id,
    label: id,
    hint: id,
    containers: { [main]: mbs[i] },
    mb: mbs[i],
  }));

export const serviceTemplates = [
  {
    id: 'postgres',
    name: 'PostgreSQL',
    category: 'database',
    description: 'pg',
    main: 'postgres',
    tcp: { port: 5432 },
    memory: '256m',
    connection: { env: ['DATABASE_URL', 'POSTGRES_URL'] },
    sizes: [
      ...sizes('postgres', [256, 512, 1024]),
      { id: 'unlimited', label: 'unlimited', hint: '', containers: { postgres: 1024 }, mb: 0 },
    ],
    defaultSize: 'small',
    tuning: [],
    volumes: [{ name: 'data', service: 'postgres', path: '/var/lib/postgresql/data' }],
  },
  {
    id: 'redis',
    name: 'Redis',
    category: 'database',
    description: 'r',
    main: 'redis',
    tcp: { port: 6379 },
    memory: '128m',
    connection: { env: ['REDIS_URL'] },
    sizes: sizes('redis', [128, 256, 1024]),
    defaultSize: 'small',
    modes: [
      { id: 'data', label: 'd', hint: 'd' },
      { id: 'cache', label: 'c', hint: 'c' },
    ],
    defaultMode: 'data',
    tuning: [],
  },
  {
    id: 'umami',
    name: 'Umami',
    category: 'app',
    description: 'u',
    main: 'umami',
    web: { port: 3000 },
    memory: '512m',
    login: { user: 'admin' },
  },
];

export const fakeFns = new Map<
  string,
  { version: number; files: { name: string; content: string }[]; verify_jwt?: boolean; entrypoint: string }
>();

export const fakeSecrets = new Map<string, string>();

export const upgraded = new Set<string>();

export const incomplete = new Set<string>();

export const sqlCalls: { query: string; readOnly: boolean }[] = [];

export const domainCalls: { publicUrl: string; extraHosts: string[] }[] = [];

export const appDeploys: {
  deployId: number;
  repoUrl: string;
  hostPort: number;
  extraEnv: Record<string, string>;
  networks?: string[];
}[] = [];

export const appEnv: Record<string, Record<string, string>> = {};

export const proxyState: Record<string, { state: string; message: string; at: string; rev?: string }> = {};

// Domains whose new vhost the fake proxy refuses (nginx -t failed; the old one stays).
export const proxyRefuses = new Set<string>();

export const proxyStaleReads = new Map<string, number>();

export const logCleanups: unknown[] = [];

export const mailStores: Record<string, Parameters<typeof mailTemplateViews>[0]> = {};

export const settingsCalls: { slug: string; values: Record<string, string> }[] = [];

export const cloudCalls: { method: string; url: string; body: any }[] = [];

export const migrationCalls: { url: string; body: any }[] = [];

// What the fake agent's database load answers ('killed': psql died half-way).
export const compared = {
  moved: { policies: 2, triggers: 1, eventTriggers: 0, jobs: 1, secrets: 0, history: 3 },
  missing: { policies: [], triggers: [], eventTriggers: [], jobs: [], secrets: ['api_key'], history: [] },
  jobs: ['nightly'],
  oldAddress: ['function public.call_old'],
  grants: { extra: 2, missing: 0, sample: ['table public.notes: SELECT to anon'] },
};

// Registry backups (bodies sent to /backup/hangar) and, after restore-all,
// the joined servers' env files kept on the main server.
export const hangarBackups: any[] = [];

export const keptForgets: any[] = [];

// Restore drill: the calls the agents got, a gate that holds items, the
// disk answer and the level items come back with.
export const drillCalls: { url: string; body: any }[] = [];

export const serverEnvAsks: any[] = [];

export const drillItemLevel: 'ok' | 'error' = 'ok';

export const serviceBackupFails = new Set<string>();

// Services the fake bucket has no backups of, or these (newest first).
export const noServiceBackups = new Set<string>();

export const serviceBackupTimes = new Map<string, string[]>();

// Persistent folders the fake agent has per app, how its calls end, and what it was asked.
export const appFolderData = new Map<string, { path: string; bytes: number; used: boolean }[]>();

export const appFolderCalls: { slug: string; what: string; body: any }[] = [];

export const folderVerifies: { source: string; identity: string }[] = [];

export const serviceListFails = new Set<string>();
// fake agent: the bucket cannot be listed for these
// Project backups only the bucket has (no registry rows): slug -> times, newest first.
export const bucketOnly = new Map<string, string[]>();

export const drillResult = (level: 'ok' | 'error', extra: Record<string, unknown> = {}) => ({
  level,
  checks: [
    {
      name: 'database',
      level,
      detail: level === 'ok' ? 'restored into a temporary Postgres' : 'not restored: corrupt archive',
    },
  ],
  durations: { downloadMs: 1200, decryptMs: 300, restoreMs: 4500 },
  bytes: 5000,
  backupAt: '2026-12-10T00:30:00.000Z',
  live: true,
  ...extra,
});

export const workerSyncs: { slug: string; body: any }[] = [];

export const jobRuns: any[] = [];

export const sourceWrites: { slug: string; body: any }[] = [];

export const CLOUD_REF = 'abcdefghijklmnopqrst';

export const CF_TOKEN = 'cf_good_token_0123456789abcdefghijklmnop';

// Error alarms: extra request buckets (sent once) and app container logs.
export const extraBuckets: unknown[] = [];

export const fakeLogs: Record<string, string> = {};

// Static sites: proxy site lists sent to the agent, activate and prepare calls.
export const proxySyncs: any[][] = [];

export const activateCalls: { slug: string; body: any }[] = [];

export const staticPrepares: { slug: string; image: string }[] = [];

// Secret files sent to the agent before deploys and (re)starts; container actions.
export const secretFileWrites: { slug: string; files: { path: string; content: string }[] }[] = [];

export const containerActions: string[] = [];

// Moves: originals marked on the main server (agent receipts.ts) and removals by mark.
export const mainMarks = new Map<string, string>();

export const mainOriginDeletes: { path: string; body: any }[] = [];

// Moves: what service backups were asked for, and a service that will not start again.
export const serviceBackupBodies: { slug: string; body: any }[] = [];

export const projectBodies: { slug: string; body: any }[] = [];

// Hangar's own versions: the fake agent's checkout (null: /hangar/version is
// not found, as before), the bodies of update calls, and the fake GitHub
// repo's tags, CHANGELOG.md per ref and releases.
export const HEAD = 'a'.repeat(40);

export const hangarCalls: { path: string; body: any }[] = [];

export const hangarChangelogs: Record<string, string> = {};

// What tests change to make the fakes answer something else.
export const fake = {
  ghAppPerms: { contents: 'read', metadata: 'read' } as Record<string, string>,
  ghInstallPerms: { contents: 'read', metadata: 'read' } as Record<string, string>,
  // the bucket of the Storage files
  filesIn: '',
  studioUp: false,
  verifyJwt: false,
  upgradeFails: false as false | 'download' | 'start',
  // The fake proxy reports each site's revision; for these domains the next
  // status reads report a fresh "ok" of another revision (someone else's
  // change) before its own.
  proxyRev: 0,
  proxyStatusReads: 0,
  cloudFunctions: false,
  migrationLoad: { errors: 1, sample: ['ERROR:  role "x" already exists'], ...compared } as object | 'killed',
  backupTarget: null as Record<string, unknown> | null,
  keptEnv: { apps: {}, services: {} } as { apps: Record<string, string>; services: Record<string, string> },
  // Where the main agent says a lost joined server's uploaded code is (undefined:
  // an older agent / backups from before it existed), and extra marker paths
  // the registry drill reports (joined servers' uploaded code next to it).
  serverSources: undefined as Record<string, string[]> | undefined,
  drillSourceMarkers: [] as string[],
  drillDiskOk: true,
  drillGate: null as Promise<void> | null,
  backupConfigured: false,
  // The agent's /backup/status does not answer; services whose backup fails.
  backupStatusDown: false,
  // Set: the agent's /backup/status answers this instead (invalid settings, a garbled answer).
  backupStatusBody: null as unknown,
  appFoldersFail: null as 'backup' | 'restore' | null,
  // One request of the fake agent ("METHOD /path") answered only once `until`
  // resolves (what the core does meanwhile is tested).
  agentHold: null as { call: string; until: Promise<void> } | null,
  limits: {} as Record<string, string>,
  pitrOn: false,
  pitrStatusFails: false,
  cfRecords: [] as { id: string; type: string; name: string; content: string; proxied: boolean; comment?: string }[],
  cfSeq: 0,
  svcStartFails: false,
  // Quotas: disk use per resource the fake agent reports, and create bodies (CPU limits).
  disk: {} as Record<string, number>,
  hangar: null as { githubRepo: string; fetchError?: { error: string; code: string } } | null,
  hangarTags: [] as { name: string; commit: { sha: string } }[],
  hangarReleases: [] as unknown[],
};

// WireGuard: what the core asked for last (PUT /vpn), and the counters the server answers with.
export const vpnAsked = {
  now: null as Record<string, any> | null,
  peers: [] as { publicKey: string; handshake: number; down: number; up: number }[],
  broken: false,
  uses: [] as { device: string; address: string; port: number; ago: number }[],
};
