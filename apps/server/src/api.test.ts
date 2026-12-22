// API tests: the real core against a fake agent (no Docker needed).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { compareSemver, groupCommits, parseChangelog, sectionsBetween, stableReleases } from './releases.ts';
import { mailTemplateViews, mergeTemplates } from '../../agent/src/mail-templates.ts';
import type { AgentError } from '../../agent/src/projects.ts';

const CORE_PORT = 54980;
const AGENT_PORT = 54981;
const GITHUB_PORT = 54982;
const PANEL = 'https://panel.example.com';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-api-'));
let core: ChildProcess;
let coreEnv: NodeJS.ProcessEnv = {};
// The core's CLI (cli.ts) against the same registry and fake agent: output and exit code.
function cli(args: string[], input = ''): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/cli.ts', ...args], {
      cwd: path.resolve(import.meta.dirname, '..'),
      env: coreEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    c.stdout!.on('data', (d) => (out += d));
    c.stderr!.on('data', (d) => (out += d));
    c.on('close', (code) => resolve({ code, out }));
    c.stdin!.end(input);
  });
}
let fakeAgent: http.Server;
let fakeGithub: http.Server;
const ghKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const ghCalls: string[] = [];
// Fake GitHub checks per commit (deploy after checks), the app's and the
// installation's permissions, and commits whose checks the API refuses.
const ghChecks = new Map<string, { runs?: unknown[]; statuses?: unknown[]; suites?: unknown[] }>();
const ghForbidden = new Set<string>();
let ghAppPerms: Record<string, string> = { contents: 'read', metadata: 'read' };
let ghInstallPerms: Record<string, string> = { contents: 'read', metadata: 'read' };
const tgMessages: { chat_id: string; text: string }[] = [];
const hookCalls: { path: string; body: any; headers: http.IncomingHttpHeaders }[] = [];
const tgUpdates: unknown[] = [{ message: { chat: { id: 4242, first_name: 'Ada', type: 'private' }, text: '/start' } }];
const agentCalls: string[] = [];
let filesIn = ''; // the bucket of the Storage files
const features = new Map<string, boolean>(); // fake agent: realtime per project
const created = new Set<string>();
let studioUp = false;
const fakeServices = new Map<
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
const sizeCalls: { slug: string; body: any }[] = [];
// Fake agent: apps with a cron job container running (a move's write fence sees it).
const agentJobsRunning = new Set<string>();
// Fake agent: services' .env texts (moves keep them) and staged ones.
const mainEnv = new Map<string, string>();
const mainStaged = new Map<string, string>();
const sizes = (main: string, mbs: number[]) =>
  ['small', 'medium', 'large'].map((id, i) => ({
    id,
    label: id,
    hint: id,
    containers: { [main]: mbs[i] },
    mb: mbs[i],
  }));
const serviceTemplates = [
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
const fakeFns = new Map<
  string,
  { version: number; files: { name: string; content: string }[]; verify_jwt?: boolean; entrypoint: string }
>();
const fakeSecrets = new Map<string, string>();
let fakeVerifyJwt = false;
const upgraded = new Set<string>();
const incomplete = new Set<string>();
let upgradeFails: false | 'download' | 'start' = false;
const sqlCalls: { query: string; readOnly: boolean }[] = [];
const domainCalls: { publicUrl: string; extraHosts: string[] }[] = [];
const appDeploys: {
  deployId: number;
  repoUrl: string;
  hostPort: number;
  extraEnv: Record<string, string>;
  networks?: string[];
}[] = [];
const appEnv: Record<string, Record<string, string>> = {};
const proxyState: Record<string, { state: string; message: string; at: string; rev?: string }> = {};
// Domains whose new vhost the fake proxy refuses (nginx -t failed; the old one stays).
const proxyRefuses = new Set<string>();
// The fake proxy reports each site's revision; for these domains the next
// status reads report a fresh "ok" of another revision (someone else's
// change) before its own.
let proxyRev = 0;
const proxyStaleReads = new Map<string, number>();
let proxyStatusReads = 0;
let cloudFunctions = false;
const logCleanups: unknown[] = [];
const mailStores: Record<string, Parameters<typeof mailTemplateViews>[0]> = {};
const settingsCalls: { slug: string; values: Record<string, string> }[] = [];
const cloudCalls: { method: string; url: string; body: any }[] = [];
const migrationCalls: { url: string; body: any }[] = [];
// What the fake agent's database load answers ('killed': psql died half-way).
const compared = {
  moved: { policies: 2, triggers: 1, eventTriggers: 0, jobs: 1, secrets: 0, history: 3 },
  missing: { policies: [], triggers: [], eventTriggers: [], jobs: [], secrets: ['api_key'], history: [] },
  jobs: ['nightly'],
  oldAddress: ['function public.call_old'],
  grants: { extra: 2, missing: 0, sample: ['table public.notes: SELECT to anon'] },
};
let migrationLoad: object | 'killed' = { errors: 1, sample: ['ERROR:  role "x" already exists'], ...compared };
let backupTarget: Record<string, unknown> | null = null;
// Registry backups (bodies sent to /backup/hangar) and, after restore-all,
// the joined servers' env files kept on the main server.
const hangarBackups: any[] = [];
let keptEnv: { apps: Record<string, string>; services: Record<string, string> } = { apps: {}, services: {} };
const keptForgets: any[] = [];
// Restore drill: the calls the agents got, a gate that holds items, the
// disk answer and the level items come back with.
const drillCalls: { url: string; body: any }[] = [];
const serverEnvAsks: any[] = [];
// Where the main agent says a lost joined server's uploaded code is (undefined:
// an older agent / backups from before it existed), and extra marker paths
// the registry drill reports (joined servers' uploaded code next to it).
let serverSources: Record<string, string[]> | undefined = undefined;
let drillSourceMarkers: string[] = [];
let drillDiskOk = true;
let drillGate: Promise<void> | null = null;
const drillItemLevel: 'ok' | 'error' = 'ok';
let backupConfigured = false;
// The agent's /backup/status does not answer; services whose backup fails.
let backupStatusDown = false;
// Set: the agent's /backup/status answers this instead (invalid settings, a garbled answer).
let backupStatusBody: unknown = null;
const serviceBackupFails = new Set<string>();
// Services the fake bucket has no backups of, or these (newest first).
const noServiceBackups = new Set<string>();
const serviceBackupTimes = new Map<string, string[]>();
// Persistent folders the fake agent has per app, how its calls end, and what it was asked.
const appFolderData = new Map<string, { path: string; bytes: number; used: boolean }[]>();
let appFoldersFail: 'backup' | 'restore' | null = null;
const appFolderCalls: { slug: string; what: string; body: any }[] = [];
const folderVerifies: { source: string; identity: string }[] = [];
const serviceListFails = new Set<string>(); // fake agent: the bucket cannot be listed for these
// Project backups only the bucket has (no registry rows): slug -> times, newest first.
const bucketOnly = new Map<string, string[]>();
const drillResult = (level: 'ok' | 'error', extra: Record<string, unknown> = {}) => ({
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
const workerSyncs: { slug: string; body: any }[] = [];
// One request of the fake agent ("METHOD /path") answered only once `until`
// resolves (what the core does meanwhile is tested).
let agentHold: { call: string; until: Promise<void> } | null = null;
const jobRuns: any[] = [];
let fakeLimits: Record<string, string> = {};
let pitrOn = false;
let pitrStatusFails = false;
const sourceWrites: { slug: string; body: any }[] = [];
const CLOUD_REF = 'abcdefghijklmnopqrst';
const CF_TOKEN = 'cf_good_token_0123456789abcdefghijklmnop';
let cfRecords: { id: string; type: string; name: string; content: string; proxied: boolean; comment?: string }[] = [];
let cfSeq = 0;
// Error alarms: extra request buckets (sent once) and app container logs.
const extraBuckets: unknown[] = [];
const fakeLogs: Record<string, string> = {};
// Static sites: proxy site lists sent to the agent, activate and prepare calls.
const proxySyncs: any[][] = [];
const activateCalls: { slug: string; body: any }[] = [];
const staticPrepares: { slug: string; image: string }[] = [];
// Secret files sent to the agent before deploys and (re)starts; container actions.
const secretFileWrites: { slug: string; files: { path: string; content: string }[] }[] = [];
const containerActions: string[] = [];
// Moves: originals marked on the main server (agent receipts.ts) and removals by mark.
const mainMarks = new Map<string, string>();
const mainOriginDeletes: { path: string; body: any }[] = [];
// Moves: what service backups were asked for, and a service that will not start again.
const serviceBackupBodies: { slug: string; body: any }[] = [];
let svcStartFails = false;
// Quotas: disk use per resource the fake agent reports, and create bodies (CPU limits).
let fakeDisk: Record<string, number> = {};
const projectBodies: { slug: string; body: any }[] = [];
// Hangar's own versions: the fake agent's checkout (null: /hangar/version is
// not found, as before), the bodies of update calls, and the fake GitHub
// repo's tags, CHANGELOG.md per ref and releases.
const HEAD = 'a'.repeat(40);
let fakeHangar: { githubRepo: string; fetchError?: { error: string; code: string } } | null = null;
const hangarCalls: { path: string; body: any }[] = [];
let hangarTags: { name: string; commit: { sha: string } }[] = [];
const hangarChangelogs: Record<string, string> = {};
let hangarReleases: unknown[] = [];

before(async () => {
  fakeAgent = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const url = req.url ?? '';
    agentCalls.push(`${req.method} ${url}`);
    if (agentHold && agentHold.call === `${req.method} ${url}`) await agentHold.until;
    const send = (o: unknown, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    let m: RegExpExecArray | null;
    if (url === '/health') return send({ ok: true });
    if ((m = /^\/origins\/(apps|services|projects)\/([^/]+)$/.exec(url))) {
      mainMarks.set(`${m[1]}:${m[2]}`, body.mark);
      return send({ marked: body.mark });
    }
    if ((m = /^\/origins\/(apps|services|projects)\/([^/]+)\/verify$/.exec(url)))
      return mainMarks.get(`${m[1]}:${m[2]}`) === body.mark
        ? send({ verified: body.mark })
        : send({ error: 'this copy is not the original that move kept', code: 'MOVE_ORIGIN_MISMATCH' }, 409);
    // Removing a kept original: only the folder that carries that move's mark.
    if (
      req.method === 'DELETE' &&
      body.origin !== undefined &&
      (m = /^\/(apps|services|projects)\/([^/]+)$/.exec(url))
    ) {
      mainOriginDeletes.push({ path: url, body });
      if (mainMarks.get(`${m[1]}:${m[2]}`) !== body.origin)
        return send({ error: 'this copy is not the original that move kept', code: 'MOVE_ORIGIN_MISMATCH' }, 409);
      mainMarks.delete(`${m[1]}:${m[2]}`);
    }
    if (url === '/backups') return send({ slugs: [...bucketOnly.keys()] });
    if ((m = /^\/backups\/([^/]+)$/.exec(url)) && bucketOnly.has(m[1]))
      return send({
        backups: bucketOnly.get(m[1])!.map((t) => ({
          prefix: `${m![1]}/${t}`,
          complete: true,
          objects: { 'db.dump.age': 100, 'manifest.json': 1 },
        })),
      });
    if ((m = /^\/projects\/([^/]+)\/restore$/.exec(url)) && req.method === 'POST') {
      created.add(m[1]);
      return send({ slug: m[1], report: ['database restored'], warnings: '' });
    }
    if (url === '/disk/usage') return send({ bytes: fakeDisk, at: new Date().toISOString() });
    // A little slow, like a real check: concurrent creations overlap here.
    if (url.startsWith('/ports/')) return void setTimeout(() => send({ free: true }), 25);
    if (url === '/stats') return send({});
    const host = {
      cpuPercent: 12.5,
      cpus: 8,
      memTotal: 16e9,
      memUsed: 6e9,
      memAvailable: 10e9,
      swapTotal: 0,
      swapUsed: 0,
      load: [0.5, 0.4, 0.3],
      uptimeSeconds: 1000,
      diskTotal: 100e9,
      diskUsed: 30e9,
      diskFree: 70e9,
    };
    if (url === '/system/host') return send(host);
    if (fakeHangar && url.startsWith('/hangar/') && url !== '/hangar/source-bundle') {
      const v = {
        git: true,
        src: '/opt/hangar/src',
        branch: 'main',
        commit: HEAD,
        date: '2026-12-11T10:00:00Z',
        subject: 'Panel: x',
        version: '0.2.0',
        remote: `https://github.com/${fakeHangar.githubRepo}.git`,
        githubRepo: fakeHangar.githubRepo,
      };
      if (url === '/hangar/version') return send(v);
      hangarCalls.push({ path: url, body });
      const c = (n: number, subject: string) => ({
        commit: String(n).repeat(40).slice(0, 40),
        date: '2026-12-12T10:00:00Z',
        author: 'Ada',
        subject,
      });
      const behind = body.tag
        ? [c(9, `Release ${body.tag}`), c(8, 'Apps: something')]
        : [
            c(1, 'Panel: new Sistem page'),
            c(2, "Merge branch 'feature'"),
            c(3, 'Apps: faster deploys'),
            c(4, 'Fix a typo'),
            c(5, 'Panel: footer'),
          ];
      const target = {
        ref: body.tag ?? 'origin/main',
        commit: behind[0].commit,
        version: body.tag ? body.tag.slice(1) : '0.3.0',
      };
      if (url === '/hangar/update-check' && fakeHangar.fetchError) return send(fakeHangar.fetchError, 502);
      if (url === '/hangar/update-check')
        return send({
          ...v,
          target,
          behind,
          behindCount: behind.length + 70,
          ahead: 0,
          dirty: [],
          checkedAt: new Date().toISOString(),
        });
      if (url === '/hangar/update') return send({ started: true, to: behind[0], target });
    }
    if (url === '/hangar/source-bundle') {
      fs.mkdirSync(path.join(dir, 'nodes'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'nodes', 's.tgz'), 'tgz-bytes');
      return send({ file: 'nodes/s.tgz', commit: 'c'.repeat(40) });
    }
    if (url === '/system')
      return send({
        host,
        groups: [
          { type: 'other', name: 'other-stack', memBytes: 2e9, cpu: 3, containers: 8 },
          { type: 'hangar', name: 'Hangar', memBytes: 2e8, cpu: 1, containers: 2 },
        ],
      });
    if (url === '/containers') return send({ containers: [] });
    if (url === '/projects') return send({ projects: [...created] });
    if (url === '/proxy/sites') {
      proxySyncs.push(body.sites);
      const revisions: Record<string, string> = {};
      for (const site of body.sites) {
        revisions[site.domain] = (++proxyRev).toString(16).padStart(16, '0');
        proxyState[site.domain] = proxyRefuses.has(site.domain)
          ? { state: 'error', message: 'nginx -t failed: unknown directive', at: new Date().toISOString() }
          : { state: 'ok', message: 'active', at: new Date().toISOString(), rev: revisions[site.domain] };
      }
      for (const site of body.sites)
        if (site.catchAll)
          proxyState[`@catch-all:${site.slug}`] = { state: 'ok', message: 'active', at: new Date().toISOString() };
      return send({ requested: body.sites.map((s: { domain: string }) => s.domain), revisions });
    }
    if (url === '/proxy/status') {
      proxyStatusReads++;
      const out = { ...proxyState };
      for (const [d, n] of proxyStaleReads)
        if (n > 0) {
          proxyStaleReads.set(d, n - 1);
          out[d] = { state: 'ok', message: 'active', at: new Date().toISOString(), rev: 'ffffffffffffffff' };
        }
      return send(out);
    }
    if ((m = /^\/projects\/([^/]+)\/features$/.exec(url))) {
      if (req.method === 'PUT') features.set(m[1], body.realtime === true);
      return send({ realtime: features.get(m[1]) ?? false });
    }
    if ((m = /^\/projects\/([^/]+)\/storage(\/check|\/move|\/disk)?$/.exec(url))) {
      if (m[2] === '/check' && body.secretAccessKey === 'wrong')
        return send({ error: 'no', code: 'STORAGE_BUCKET_REFUSED', params: { detail: 'HTTP 403' } }, 400);
      if (m[2] === '/check') return send({ ok: true });
      if (m[2] === '/move') filesIn = body.bucket ?? '';
      return send({ backend: filesIn ? 'bucket' : 'disk', bucket: filesIn, left: 0, copied: 3, missing: 0 });
    }
    if ((m = /^\/projects\/([^/]+)$/.exec(url))) {
      if (req.method === 'POST') {
        created.add(m[1]);
        features.set(m[1], body.realtime === true);
        projectBodies.push({ slug: m[1], body });
      }
      if (req.method === 'DELETE') created.delete(m[1]);
      return send({ slug: m[1], exists: true, services: studioUp ? [{ service: 'studio', state: 'running' }] : [] });
    }
    if ((m = /^\/projects\/([^/]+)\/upgrade$/.exec(url))) {
      const slug = m[1];
      if (req.method === 'POST') {
        if (upgradeFails === 'download')
          return send({ error: 'NOT_STARTED: docker compose pull failed: manifest unknown' }, 500);
        if (upgradeFails === 'start') {
          incomplete.add(slug);
          return send({ error: 'STARTED: health check failed: storage: HTTP 502' }, 500);
        }
        incomplete.delete(slug);
        upgraded.add(slug);
      }
      const old = { version: '0.8.3', commit: 'a'.repeat(40), date: '2026-10-16' };
      const cur = { version: '0.8.6', commit: 'b'.repeat(40), date: '2026-11-30' };
      return send({
        slug,
        current: upgraded.has(slug) ? cur : old,
        available: cur,
        upToDate: upgraded.has(slug),
        incomplete: incomplete.has(slug),
        changes: upgraded.has(slug)
          ? []
          : [{ service: 'auth', from: 'supabase/gotrue:v2.190.0', to: 'supabase/gotrue:v2.199.0' }],
        envAdded: [],
        notes: upgraded.has(slug)
          ? []
          : [{ version: '0.8.5', breaking: false, requires: ['Realtime migrations are one-way.'], guide: null }],
        blocked: null,
        report: ['ok'],
      });
    }
    if (/^\/projects\/([^/]+)\/functions$/.test(url))
      return send({
        enabled: fakeFns.size > 0,
        runtime: { state: fakeFns.size ? 'running' : 'absent', status: '' },
        verifyJwt: fakeVerifyJwt,
        functions: [...fakeFns.entries()].map(([slug, f]) => ({
          slug,
          version: f.version,
          entrypoint: f.entrypoint,
          verify_jwt: f.verify_jwt,
          created_at: 1,
          updated_at: 2,
          files: f.files.length,
          bytes: 10,
        })),
        secrets: [...fakeSecrets.keys()],
      });
    if ((m = /^\/projects\/([^/]+)\/functions\/([^/]+)$/.exec(url))) {
      const name = decodeURIComponent(m[2]);
      if (req.method === 'PUT') {
        if (!fakeFns.size && body.verifyJwt !== false) fakeVerifyJwt = true;
        const v = (fakeFns.get(name)?.version ?? 0) + 1;
        fakeFns.set(name, {
          version: v,
          files: body.files,
          verify_jwt: body.verifyJwt,
          entrypoint: body.entrypoint ?? 'index.ts',
        });
        return send({
          slug: name,
          version: v,
          entrypoint: body.entrypoint ?? 'index.ts',
          created_at: 1,
          updated_at: 2,
          projectVerifyJwt: fakeVerifyJwt,
        });
      }
      if (req.method === 'DELETE') {
        fakeFns.delete(name);
        return send({ deleted: name });
      }
      const f = fakeFns.get(name);
      if (!f) return send({ error: 'function not found' }, 404);
      return send({
        slug: name,
        version: f.version,
        entrypoint: f.entrypoint,
        created_at: 1,
        updated_at: 2,
        files: f.files,
      });
    }
    if (/\/functions-secrets$/.test(url)) {
      for (const k of body.unset ?? []) fakeSecrets.delete(k);
      for (const [k, v] of Object.entries(body.set ?? {})) fakeSecrets.set(k, v as string);
      return send({ names: [...fakeSecrets.keys()] });
    }
    if (/\/functions-verify-jwt$/.test(url)) {
      fakeVerifyJwt = body.verifyJwt;
      return send({ verifyJwt: fakeVerifyJwt });
    }
    if (/\/functions-logs/.test(url)) return send({ text: 'booted\n' });
    if (url === '/service-templates') return send({ templates: serviceTemplates });
    if (url === '/services') return send({ services: [...fakeServices.keys()] });
    // A service's .env (its passwords) for a move; staged ones become the .env on create.
    if (url === '/backup/env-files' && req.method === 'POST')
      return send({
        apps: {},
        services: Object.fromEntries(
          ((body.services ?? []) as string[])
            .filter((x) => fakeServices.has(x))
            .map((x) => [x, mainEnv.get(x) ?? `POSTGRES_PASSWORD=pw-${x}\nHANGAR_PORT=${fakeServices.get(x)!.port}\n`]),
        ),
      });
    if (url === '/restore/env-files' && req.method === 'PUT') {
      for (const [x, text] of Object.entries((body.services ?? {}) as Record<string, string>)) mainStaged.set(x, text);
      return send({
        apps: {},
        services: Object.fromEntries(Object.keys(body.services ?? {}).map((x) => [x, 'staged'])),
      });
    }
    if ((m = /^\/services\/([^/]+)$/.exec(url))) {
      if (req.method === 'POST' && body.restoreEnv && mainStaged.has(m[1])) {
        mainEnv.set(m[1], mainStaged.get(m[1])!);
        mainStaged.delete(m[1]);
      }
      if (req.method === 'POST')
        fakeServices.set(m[1], {
          template: body.template,
          port: body.port,
          public: false,
          url: body.url,
          size: body.size ?? null,
          mode: body.mode ?? null,
          memory: body.memory,
          cpus: body.cpus,
        });
      if (req.method === 'DELETE') fakeServices.delete(m[1]);
      const f = fakeServices.get(m[1]);
      return send({
        slug: m[1],
        exists: !!f,
        containers: [{ service: 'main', state: 'running', health: 'healthy', status: 'Up' }],
        warnings: [],
        size: f?.size ?? null,
        mode: f?.mode ?? null,
        memory: f?.memory ?? null,
      });
    }
    if ((m = /^\/services\/([^/]+)\/connection$/.exec(url))) {
      const f = fakeServices.get(m[1])!;
      const scheme = f.template === 'redis' ? 'redis' : 'postgresql';
      const t = serviceTemplates.find((x) => x.id === f.template)!;
      return send({
        template: f.template,
        host: `hangar-svc-${m[1]}`,
        port: t.tcp?.port ?? t.web?.port,
        localPort: f.port,
        public: f.public,
        internalUrl: t.connection ? `${scheme}://u:secretpw@hangar-svc-${m[1]}:${t.tcp!.port}/app` : null,
        localUrl: t.connection ? `${scheme}://u:secretpw@127.0.0.1:${f.port}/app` : null,
        env: t.connection?.env ?? [],
        fields: {},
        login: t.login ? { user: 'admin', password: 'initialpw' } : null,
      });
    }
    if ((m = /^\/services\/([^/]+)\/public$/.exec(url))) {
      fakeServices.get(m[1])!.public = body.public;
      return send({ ok: true });
    }
    if ((m = /^\/services\/([^/]+)\/size$/.exec(url))) {
      sizeCalls.push({ slug: m[1], body });
      const f = fakeServices.get(m[1])!;
      const t = serviceTemplates.find((x) => x.id === f.template)!;
      Object.assign(f, {
        size: body.size,
        mode: body.mode ?? f.mode,
        memory: `${t.sizes!.find((p) => p.id === body.size)!.mb}m`,
      });
      return send({
        slug: m[1],
        exists: true,
        containers: [{ service: 'main', state: 'running', health: 'healthy', status: 'Up' }],
        size: f.size,
        mode: f.mode,
        memory: f.memory,
      });
    }
    if ((m = /^\/services\/([^/]+)\/url$/.exec(url))) {
      fakeServices.get(m[1])!.url = body.url;
      return send({ ok: true });
    }
    if (/^\/services\/[^/]+\/actions\/start$/.test(url) && svcStartFails)
      return send({ error: 'docker compose up failed: container unhealthy' }, 500);
    if (/^\/services\/[^/]+\/actions\//.test(url)) return send({ ok: true });
    if (/^\/services\/[^/]+\/restore$/.test(url)) return send({ report: ['dump.rdb: restored'] });
    if ((m = /^\/services\/([^/]+)\/backup$/.exec(url))) {
      serviceBackupBodies.push({ slug: m[1], body });
      if (serviceBackupFails.has(m[1])) return send({ error: 'storage unavailable' }, 502);
      return send({ prefix: `_services/${m[1]}/2026-12-09/010000Z`, objects: { 'db.dump.age': 1234 } });
    }
    if (url === '/projects/mvproj/backup')
      return send({ prefix: 'mvproj/2026-12-09/010000Z', objects: { 'db.dump.age': 1234 } });
    if (url === '/upgrades')
      return send(
        Object.fromEntries([...created].map((s) => [s, { upToDate: upgraded.has(s), blocked: null, current: null }])),
      );
    if ((m = /^\/projects\/([^/]+)\/actions\/(.+)$/.exec(url))) {
      if (m[2] === 'studio-start') studioUp = true;
      if (m[2] === 'studio-stop') studioUp = false;
      return send({ ok: true });
    }
    if (/^\/projects\/([^/]+)\/values$/.test(url))
      return send(
        Object.fromEntries(
          body.keys.map((k: string) => [k, k === 'SMTP_PASS' ? 'fake_mail_password' : `value-of-${k}`]),
        ),
      );
    if ((m = /^\/projects\/([^/]+)\/settings$/.exec(url))) {
      settingsCalls.push({ slug: m[1], values: body.values });
      return send({ ok: true });
    }
    if (url === '/maintenance/logs') {
      logCleanups.push(body);
      return send({ containers: 1, lines: 7, bytes: 1, otherDriver: 0, authEvents: 0, problems: [], at: 'now' });
    }
    // The agent's own checks and texts, without its files and containers.
    if ((m = /^\/projects\/([^/]+)\/mail-templates$/.exec(url))) {
      try {
        if (req.method === 'PUT') mailStores[m[1]] = mergeTemplates(mailStores[m[1]] ?? {}, body.templates);
      } catch (e) {
        const { message, code, params, status } = e as AgentError;
        return send({ error: message, code, params }, status);
      }
      return send(mailTemplateViews(mailStores[m[1]] ?? {}));
    }
    if (/^\/projects\/([^/]+)\/clone$/.test(url)) {
      created.add(body.target);
      return send({ slug: body.target, report: ['new keys', 'database copied (3 auth users)'] });
    }
    if (url === '/backup/target/file')
      return send({ content: 'BACKUP_S3_ENDPOINT=https://x.r2.cloudflarestorage.com\n' });
    if (url === '/restore/server-env/from-backup') {
      serverEnvAsks.push(body);
      return send({
        from: '_hangar/2026-12-09/010000Z',
        apps: { farapp: 'A=1\n', other: 'B=2\n' },
        services: { farsvc: 'REDIS_PASSWORD=pw\n' },
        ...(serverSources ? { sources: serverSources } : {}),
      });
    }
    if ((m = /^\/service-backups\/([^/]+)$/.exec(url)) && serviceListFails.has(m[1]))
      return send({ error: 'rclone: connection reset' }, 502);
    if ((m = /^\/service-backups\/([^/]+)$/.exec(url)) && noServiceBackups.has(m[1])) return send({ backups: [] });
    if ((m = /^\/service-backups\/([^/]+)$/.exec(url)) && serviceBackupTimes.has(m[1]))
      return send({
        backups: serviceBackupTimes
          .get(m[1])!
          .map((t) => ({ prefix: `_services/${m![1]}/${t}`, complete: true, objects: {} })),
      });
    if ((m = /^\/service-backups\/([^/]+)$/.exec(url)))
      return send({ backups: [{ prefix: `_services/${m[1]}/2026-12-09/010000Z`, complete: true, objects: {} }] });
    if (url === '/backup/status' && backupStatusDown) return send({ error: 'agent restarting' }, 503);
    if (url === '/backup/status' && backupStatusBody) return send(backupStatusBody);
    if (url === '/backup/status')
      return send({
        configured: backupConfigured,
        bucket: backupConfigured ? 'hangar-yedek' : null,
        hasRecipient: backupConfigured,
      });
    if (url.startsWith('/drill/')) {
      drillCalls.push({ url, body });
      if (url === '/drill/preflight')
        return send({
          ok: drillDiskOk,
          free: drillDiskOk ? 80e9 : 3e9,
          total: 100e9,
          needed: 6e9,
          reserve: 5e9,
          busy: false,
          docker: true,
          images: ['supabase/postgres:x'],
          missingImages: [],
        });
      if (url === '/drill/registry') {
        if (drillGate) await drillGate;
        // The backup's registry: the live one, minus an app added since.
        const summary = { ...body.live, apps: body.live.apps.filter((a: { slug: string }) => a.slug !== 'drillnew') };
        return send({
          ...drillResult('ok'),
          checks: [{ name: 'registry', level: 'ok', detail: 'opened' }],
          summary,
          files: [
            'data/registry-backup.db',
            'data/secret.key',
            'data/github-app.json',
            'hangar.env',
            'servers/node-2/services/farsvc/.env',
            ...drillSourceMarkers,
          ],
        });
      }
      if (url === '/drill/item') {
        if (drillGate) await drillGate;
        return send(drillResult(drillItemLevel));
      }
      return send({ ok: true });
    }
    if (url === '/backup/target') {
      if (req.method === 'PUT') {
        if (!String(body.bucket ?? '').length) return send({ error: 'bucket required' }, 400);
        backupTarget = {
          provider: body.provider,
          bucket: body.bucket,
          endpoint: body.endpoint,
          accessKeyId: 'AKIA…',
          hasSecret: true,
          recipient: body.recipient,
        };
      }
      return send(backupTarget ?? { configured: false });
    }
    if (url === '/backup/target/test') return send({ ok: true, objects: 3 });
    if (url === '/backup/hangar') {
      hangarBackups.push(body);
      return send({ prefix: '_hangar/2026-12-09/010000Z', bytes: 1000 });
    }
    if (url === '/restore/server-env') return send(keptEnv);
    if (url === '/restore/server-env/forget') {
      keptForgets.push(body);
      return send({ removed: 1 });
    }
    if ((m = /^\/apps\/([^/]+)\/source(\/archive)?$/.exec(url)) && req.method === 'PUT') {
      sourceWrites.push({ slug: m[1], body });
      if (m[2] && !fs.existsSync(path.join(dir, body.file))) return send({ error: 'upload missing' }, 400);
      return send({
        count: 3,
        bytes: 300,
        excluded: 1,
        written: (body.files ?? []).length,
        deleted: 0,
        skipped: (body.files ?? [])
          .filter((f: { path: string }) => f.path.startsWith('node_modules/'))
          .map((f: { path: string }) => f.path),
      });
    }
    if ((m = /^\/apps\/([^/]+)\/workers$/.exec(url))) {
      if (req.method === 'PUT') workerSyncs.push({ slug: m[1], body });
      return send({
        workers: (req.method === 'PUT' ? (body.workers ?? []) : []).map((w: { name: string }) => ({
          name: w.name,
          state: 'running',
          status: 'Up 1 second',
        })),
        jobs: agentJobsRunning.has(m[1]) ? [`hangar-job-${m[1]}-nightly-abc123`] : [],
      });
    }
    if (/^\/apps\/([^/]+)\/jobs\/run$/.test(url)) {
      jobRuns.push(body);
      return send({
        code: body.command.includes('fail') ? 1 : 0,
        output: `ran ${body.command}`,
        timedOut: false,
        durationMs: 5,
      });
    }
    if (/^\/projects\/([^/]+)\/limits$/.test(url)) {
      if (req.method === 'PUT') fakeLimits = { ...body.memory, cpus: body.cpus };
      return send({ memory: { db: { value: fakeLimits.db ?? '', default: '1g' } }, cpus: fakeLimits.cpus ?? '' });
    }
    if (url === '/stats/requests') {
      const ts = Math.floor(Date.now() / 60_000) * 60;
      return send({
        buckets: [
          { key: 'project-demo', ts, n: 10, e4: 2, e5: 0, bytes: 1000, api: { rest: 7, auth: 3 } },
          ...extraBuckets.splice(0),
        ],
      });
    }
    if (/^\/projects\/([^/]+)\/sizes$/.test(url)) return send({ db: 12_000_000, storage: 3_000_000 });
    if (/^\/projects\/([^/]+)\/pitr$/.test(url)) {
      if (pitrStatusFails && req.method === 'GET') return send({ error: 'agent busy' }, 500);
      if (req.method === 'PUT') pitrOn = !!body.enabled;
      return send({ enabled: pitrOn, pending: 0, range: { from: null, to: null, bases: 0 } });
    }
    if (url === '/images/digests')
      return send(Object.fromEntries((body.refs ?? []).map((r: string) => [r, 'sha256:new'])));
    if (url === '/migrations/check') return send({ version: '17.6' });
    if ((m = /^\/migrations\/([^/]+)\/(dump|load)$/.exec(url))) {
      migrationCalls.push({ url, body });
      if (m[2] === 'load' && migrationLoad === 'killed')
        return send({ error: 'the database load did not finish: psql exited 137: Killed' }, 502);
      return send(
        m[2] === 'dump' ? { sizes: { 'roles.sql': 10, 'schema.sql': 2000, 'data.sql': 5000 } } : migrationLoad,
      );
    }
    if (req.method === 'DELETE' && url.startsWith('/migrations/')) return send({ removed: true });
    if (/\/functions-secrets\/values$/.test(url)) return send(Object.fromEntries(fakeSecrets));
    if ((m = /^\/apps\/([^/]+)\/deploy$/.exec(url))) {
      appDeploys.push(body);
      // A pinned commit that the repository no longer has.
      if (body.commit && body.repoUrl.includes('gonecommit'))
        return send({ error: `git checkout ${body.commit.slice(0, 12)} failed: reference is not a tree` }, 422);
      if (body.source !== 'upload' && body.repoUrl.includes('broken'))
        return send({ error: 'build failed (see the build log)' }, 422);
      // A static build behind the proxy: files on disk, no container.
      if (body.source !== 'upload' && body.repoUrl.includes('static-site') && body.staticFiles)
        return send({
          image: `hangar-app/${m[1]}:${body.deployId}`,
          container: null,
          static: true,
          site: { spa: true, has404: false, redirects: 2, headers: 1, warnings: 0 },
          commit: 'def456',
          commitMessage: 'site',
          kind: 'static:vite',
          containerPort: null,
          baseImages: { 'caddy:2.11.9-alpine': 'sha256:x' },
        });
      return send({
        image: `hangar-app/${m[1]}:${body.deployId}`,
        container: `hangar-app-${m[1]}-${body.deployId}`,
        commit: body.commit ?? 'abc123',
        commitMessage: 'init',
        kind: 'node',
        containerPort: 3000,
        baseImages: { 'node:22-alpine': 'sha256:old' },
      });
    }
    if ((m = /^\/apps\/([^/]+)\/containers\/[^/]+\/logs/.exec(url))) return send({ text: fakeLogs[m[1]] ?? '' });
    if ((m = /^\/apps\/([^/]+)\/run-image$/.exec(url)))
      return send({ container: `hangar-app-${m[1]}-${body.deployId}` });
    if ((m = /^\/apps\/([^/]+)\/activate$/.exec(url))) {
      activateCalls.push({ slug: m[1], body });
      return send({ ok: true });
    }
    if ((m = /^\/apps\/([^/]+)\/static\/prepare$/.exec(url))) {
      staticPrepares.push({ slug: m[1], image: body.image });
      return send({ id: Number(body.image.split(':')[1]), extracted: true, spa: true });
    }
    if (url === '/builder/stop') return send({ stopped: true });
    if ((m = /^\/apps\/([^/]+)\/secret-files$/.exec(url))) {
      if (req.method === 'PUT') secretFileWrites.push({ slug: m[1], files: body.files });
      return send({ count: (body.files ?? []).length, hash: '' });
    }
    if ((m = /^\/apps\/([^/]+)\/containers\/[^/]+\/(stop|start|restart)$/.exec(url))) {
      containerActions.push(`${m[1]} ${m[2]}`);
      return send({ ok: true });
    }
    if ((m = /^\/apps\/([^/]+)\/env$/.exec(url))) {
      if (req.method === 'PUT') appEnv[m[1]] = body.values;
      return send({ values: appEnv[m[1]] ?? {} });
    }
    if ((m = /^\/apps\/([^/]+)\/folders(\/[a-z]+)?$/.exec(url))) {
      const what = `${req.method} ${m[2] ?? ''}`.trim();
      if (what !== 'GET') appFolderCalls.push({ slug: m[1], what, body });
      const have = appFolderData.get(m[1]) ?? [];
      if (what === 'GET') return send({ folders: have });
      if (what === 'DELETE') {
        appFolderData.set(
          m[1],
          have.filter((f) => f.path !== body.path),
        );
        return send({ deleted: body.path });
      }
      if (what === 'POST /backup') {
        if (appFoldersFail === 'backup') return send({ error: 'the bucket is full' }, 502);
        const objects = Object.fromEntries(have.map((f) => [f.path, f.bytes]));
        return send({ prefix: have.length ? `_apps/${m[1]}/2026-12-20/003000Z` : null, objects });
      }
      if (what === 'GET /backups')
        return send({
          backups: have.length ? [{ prefix: `_apps/${m[1]}/2026-12-20/003000Z`, complete: true, objects: {} }] : [],
        });
      if (appFoldersFail === 'restore') return send({ error: 'the backup is damaged; nothing was changed' }, 400);
      return send({ restored: body.folders, left: [] });
    }
    if (url === '/app-backup/verify') {
      folderVerifies.push(body);
      const checks = [{ name: '/data', ok: true, detail: 'opens, 3 entries' }];
      return send({ source: body.source, ok: true, checks, durationMs: 5, backupAt: null });
    }
    if (/^\/apps\/[^/]+\/builds\/\d+\/log/.test(url)) return send({ text: '[hangar] ok\n', offset: 12, size: 12 });
    if (req.method === 'DELETE' && /^\/apps\/[^/]+$/.test(url)) return send({ ok: true });
    if (/\/domains$/.test(url)) {
      domainCalls.push(body);
      return send({ ok: true });
    }
    if (/\/sql$/.test(url)) {
      if (String(body.query).includes('storage.objects')) return send({ rows: [] });
      sqlCalls.push(body);
      return send({ rows: [{ answer: 42 }] });
    }
    if (/\/lints$/.test(url))
      return send({
        rows: [
          { name: 'rls_disabled', categories: ['SECURITY'] },
          { name: 'unindexed_fk', categories: ['PERFORMANCE'] },
        ],
      });
    send({ error: 'not found' }, 404);
  });
  await new Promise<void>((r) => fakeAgent.listen(AGENT_PORT, '127.0.0.1', r));
  fakeGithub = http.createServer(async (req, res) => {
    const url = req.url ?? '';
    ghCalls.push(`${req.method} ${url} ${(req.headers.authorization ?? '').split(' ')[0]}`);
    const send = (o: unknown, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    if (url === '/ok') return send({ ok: true });
    // Notification channels: Discord, Slack, ntfy and webhooks land here.
    if (url.startsWith('/hooks/')) {
      let raw = '';
      for await (const c of req) raw += c;
      hookCalls.push({ path: url, body: JSON.parse(raw), headers: req.headers });
      if (url === '/hooks/broken') return send({ message: 'Unknown Webhook' }, 404);
      if (url === '/hooks/slow') await new Promise((r) => setTimeout(r, 4000));
      return url.startsWith('/hooks/discord') ? res.writeHead(204).end() : send({ ok: true });
    }
    if (url.startsWith('/client/v4/')) {
      let raw = '';
      for await (const c of req) raw += c;
      const body = raw ? JSON.parse(raw) : null;
      const ok = (result: unknown, extra = {}) => send({ success: true, errors: [], result, ...extra });
      if (req.headers.authorization !== `Bearer ${CF_TOKEN}`)
        return send({ success: false, errors: [{ code: 1000, message: 'Invalid API Token' }] }, 401);
      const u = new URL(url, 'http://x');
      const p = u.pathname.replace('/client/v4', '');
      if (p === '/zones')
        return ok([{ id: 'z1', name: 'example.org', account: { name: 'Ada' } }], { result_info: { total_pages: 1 } });
      if (p === '/zones/z1/dns_records' && req.method === 'GET')
        return ok(cfRecords.filter((r) => r.name === u.searchParams.get('name')));
      if (p === '/zones/z1/dns_records' && req.method === 'POST') {
        const r = { id: `r${++cfSeq}`, ...body };
        cfRecords.push(r);
        return ok(r);
      }
      const rm = /^\/zones\/z1\/dns_records\/(.+)$/.exec(p);
      if (rm && req.method === 'DELETE') {
        cfRecords = cfRecords.filter((r) => r.id !== rm[1]);
        return ok({ id: rm[1] });
      }
      if (rm && req.method === 'PATCH') {
        const r = cfRecords.find((x) => x.id === rm[1])!;
        Object.assign(r, body);
        return ok(r);
      }
      return send({ success: false, errors: [{ message: 'not found' }] }, 404);
    }
    if (url.startsWith('/v1/')) {
      let raw = '';
      for await (const c of req) raw += c;
      cloudCalls.push({ method: req.method ?? 'GET', url, body: raw ? JSON.parse(raw) : null });
      if (req.headers.authorization !== 'Bearer sbp_goodtoken_0123456789abcdef')
        return send({ message: 'Unauthorized' }, 401);
      const P = `/v1/projects/${CLOUD_REF}`;
      if (url === '/v1/projects')
        return send([
          {
            id: CLOUD_REF,
            name: 'Cloud App',
            region: 'eu-central-1',
            status: 'ACTIVE_HEALTHY',
            created_at: '2026-01-01',
            database: { version: '17.6.1.054' },
          },
        ]);
      if (url === `${P}/config/database/pooler`)
        return send([
          {
            database_type: 'PRIMARY',
            db_host: 'aws-0-eu-central-1.pooler.supabase.com',
            db_port: 6543,
            db_user: `postgres.${CLOUD_REF}`,
            db_name: 'postgres',
          },
        ]);
      if (url.startsWith(`${P}/api-keys`))
        return send([
          { name: 'anon', type: 'legacy', api_key: 'anon' },
          { name: 'service_role', type: 'legacy', api_key: 'svc' },
        ]);
      const FN = {
        id: 'dac60a76-857e-4175-b90a-84c1be629e2f',
        slug: 'hello',
        name: 'hello',
        version: 9,
        status: 'ACTIVE',
      };
      const fnMeta = {
        ...FN,
        verify_jwt: true,
        entrypoint_path: `file:///tmp/user_fn_${CLOUD_REF}_${FN.id}_9/source/supabase/functions/hello/index.ts`,
      };
      if (url === `${P}/functions`) return send(cloudFunctions ? [fnMeta, { ...fnMeta, slug: 'lost' }] : []);
      if (url === `${P}/functions/hello`) return send(fnMeta);
      if (url === `${P}/functions/hello/body`) {
        const file = (name: string, text: string) =>
          `--b0\r\ncontent-disposition: form-data; name="file"; filename="/tmp/user_fn_${CLOUD_REF}_${FN.id}_8/source/supabase/functions/${name}"\r\ncontent-type: text/plain\r\n\r\n${text}\r\n`;
        res.writeHead(200, { 'content-type': 'multipart/form-data; boundary=b0' });
        return void res.end(`${file('hello/index.ts', 'serve()')}${file('_shared/cors.ts', 'cors')}--b0--\r\n`);
      }
      if (url === `${P}/secrets`)
        return send(req.method === 'GET' ? [{ name: 'SUPABASE_URL' }, { name: 'STRIPE_KEY' }] : {});
      if (url === `${P}/config/auth`)
        return send(
          req.method === 'GET'
            ? {
                site_url: 'https://app.example.org',
                disable_signup: false,
                jwt_exp: 3600,
                external_google_enabled: true,
                external_google_client_id: 'gid',
                external_google_additional_client_ids: 'gid-ios,gid-android',
                external_google_skip_nonce_check: true,
                // Native sign-in only: no secret to ask for.
                external_apple_enabled: true,
                external_apple_client_id: 'com.example.app',
                external_apple_secret: '',
                security_manual_linking_enabled: true,
                mailer_otp_exp: 3600,
                mailer_otp_length: 6,
                rate_limit_verify: 60,
                rate_limit_email_sent: 2,
                mailer_subjects_confirmation: 'Welcome to Example',
                mailer_templates_confirmation_content: '<p>{{ .Token }}</p>',
                mailer_templates_recovery_content: '<a href="{{ .Nope }}">x</a>',
                mailer_notifications_identity_linked_enabled: true,
                mailer_templates_identity_linked_notification_content: '<p>{{ .Provider }}</p>',
                smtp_host: null,
              }
            : {},
        );
      if (url === `${P}/database/query`) return send([{ users: 0, tables: 0, objects: 0 }]);
      return send({ message: 'not found' }, 404);
    }
    // App JWTs must verify with the app's public key.
    const auth = req.headers.authorization ?? '';
    if (auth.startsWith('Bearer ')) {
      const [h, p, sig] = auth.slice(7).split('.');
      if (!crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), ghKeys.publicKey, Buffer.from(sig, 'base64url')))
        return send({ message: 'bad jwt' }, 401);
    }
    if (req.method === 'POST' && url === '/app-manifests/goodcode123/conversions')
      return send({
        id: 123,
        slug: 'hangar-test',
        name: 'Hangar test',
        html_url: 'https://github.com/apps/hangar-test',
        pem: ghKeys.privateKey.export({ type: 'pkcs1', format: 'pem' }),
        webhook_secret: 'whsec-test',
        client_id: 'cid',
        owner: { login: 'example-org' },
      });
    const tgm = /^\/bot(\d+:[\w-]+)\/(\w+)$/.exec(url);
    if (tgm) {
      let raw = '';
      for await (const c of req) raw += c;
      if (tgm[1] !== '123456:ABCdefGHIjklMNOpqrSTUvwxYZ0123456789')
        return send({ ok: false, description: 'Unauthorized' }, 401);
      if (tgm[2] === 'getMe') return send({ ok: true, result: { username: 'hangar_test_bot' } });
      if (tgm[2] === 'getUpdates') return send({ ok: true, result: tgUpdates });
      if (tgm[2] === 'sendMessage') {
        tgMessages.push(JSON.parse(raw));
        return send({ ok: true, result: {} });
      }
    }
    // Hangar's own repo: public (acme/hangar, no token) or private (example-org/private-site, the installation token).
    const hr =
      /^\/repos\/(acme\/hangar|example-org\/private-site)\/(tags|releases|contents\/CHANGELOG\.md)\?(.*)$/.exec(url);
    if (hr) {
      if (hr[1] === 'example-org/private-site' && req.headers.authorization !== 'token ghs_testtoken')
        return send({ message: 'Not Found' }, 404);
      if (hr[2] === 'tags') return send(new URLSearchParams(hr[3]).get('page') === '1' ? hangarTags : []);
      if (hr[2] === 'releases') return send(hangarReleases);
      const md = hangarChangelogs[new URLSearchParams(hr[3]).get('ref') ?? ''];
      return md === undefined
        ? send({ message: 'Not Found' }, 404)
        : send({ content: Buffer.from(md).toString('base64'), encoding: 'base64' });
    }
    if (url === '/app/installations')
      return send([
        { id: 77, account: { login: 'example-org' }, repository_selection: 'selected', permissions: ghInstallPerms },
      ]);
    if (url === '/app')
      return send({
        id: 123,
        slug: 'hangar-test',
        owner: { login: 'example-org', type: 'User' },
        permissions: ghAppPerms,
        events: ghAppPerms.checks ? ['push', 'check_run', 'check_suite', 'status'] : ['push'],
      });
    const ck = /^\/repos\/example-org\/private-site\/commits\/([0-9a-f]{40})\/(check-runs|status|check-suites)\?/.exec(
      url,
    );
    if (ck) {
      if (req.headers.authorization !== 'token ghs_testtoken') return send({ message: 'Bad credentials' }, 401);
      if (ghForbidden.has(ck[1])) return send({ message: 'Resource not accessible by integration' }, 403);
      const c = ghChecks.get(ck[1]) ?? {};
      if (ck[2] === 'check-runs') return send({ total_count: (c.runs ?? []).length, check_runs: c.runs ?? [] });
      if (ck[2] === 'check-suites') return send({ total_count: (c.suites ?? []).length, check_suites: c.suites ?? [] });
      return send({ state: 'pending', sha: ck[1], statuses: c.statuses ?? [] });
    }
    if (url === '/app/installations/77/access_tokens')
      return send({ token: 'ghs_testtoken', expires_at: new Date(Date.now() + 3600_000).toISOString() });
    if (url.startsWith('/installation/repositories'))
      return send({
        repositories: [
          {
            full_name: 'example-org/private-site',
            private: true,
            default_branch: 'main',
            pushed_at: '2026-12-08T10:00:00Z',
          },
        ],
      });
    if (url.startsWith('/repos/example-org/private-site/branches')) return send([{ name: 'main' }, { name: 'dev' }]);
    send({ message: 'not found' }, 404);
  });
  await new Promise<void>((r) => fakeGithub.listen(GITHUB_PORT, '127.0.0.1', r));
  // Notification settings from before channels (one Telegram chat, one
  // webhook, event switches): they become channels on first use.
  fs.writeFileSync(
    path.join(dir, 'notify.json'),
    JSON.stringify({
      telegram: {
        token: '123456:ABCdefGHIjklMNOpqrSTUvwxYZ0123456789',
        botName: 'hangar_test_bot',
        chatId: '4242',
        chatName: 'Ada',
      },
      webhook: { url: `http://127.0.0.1:${GITHUB_PORT}/hooks/legacy` },
      events: { deploy_ok: true, quota: false },
    }),
    { mode: 0o600 },
  );
  coreEnv = {
    ...process.env,
    HANGAR_DATA: dir,
    HANGAR_CORE_PORT: String(CORE_PORT),
    HANGAR_AGENT_SOCKET: String(AGENT_PORT),
    HANGAR_PANEL_URL: PANEL,
    HANGAR_PROXY_MODE: 'nginx',
    HANGAR_DOMAIN_BLOCKLIST: 'www.example.com,api.example.com',
    HANGAR_GITHUB_API: `http://127.0.0.1:${GITHUB_PORT}`,
    HANGAR_TELEGRAM_API: `http://127.0.0.1:${GITHUB_PORT}`,
    // The fake Discord / Slack / ntfy / webhook endpoints run on this machine.
    HANGAR_NOTIFY_ALLOW_PRIVATE: '127.0.0.1',
    // So is the monitored test site.
    HANGAR_UPTIME_ALLOW_PRIVATE: '127.0.0.1',
    HANGAR_NOTIFY_TIMEOUT_MS: '1500',
    HANGAR_SUPABASE_API: `http://127.0.0.1:${GITHUB_PORT}`,
    HANGAR_CLOUDFLARE_API: `http://127.0.0.1:${GITHUB_PORT}`,
    HANGAR_PUBLIC_IP: '203.0.113.7',
    HANGAR_STATS_INTERVAL_MS: '2000',
    HANGAR_SERVER_GRACE_MS: '2500',
    HANGAR_ERROR_ALERT_INTERVAL_MS: '500',
    HANGAR_LOG_ALERT_INTERVAL_MS: '500',
    HANGAR_DNS_SERVERS: '127.0.0.1:53999',
    HANGAR_PANEL_DIST: path.join(dir, 'nope'),
    HANGAR_CHECKS_POLL_MS: '300',
    HANGAR_CHECKS_GRACE_MS: '1500',
    HANGAR_CHECKS_TIMEOUT_MS: '6000',
    // The version and commit baked into the image (./hangar passes them).
    HANGAR_BUILD_VERSION: '0.2.0',
    HANGAR_BUILD_COMMIT: HEAD,
  };
  await startCore();
});

async function startCore() {
  core = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/main.ts'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: coreEnv,
    stdio: process.env.CORE_LOG ? 'inherit' : 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`http://127.0.0.1:${CORE_PORT}/api/state`, { headers: { 'x-forwarded-host': 'panel.example.com' } });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error('core did not start');
}
// docker stop: SIGTERM, then wait until the process is gone.
async function stopCore() {
  const c = core;
  if (c.exitCode !== null || c.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    c.once('exit', () => resolve());
    c.kill('SIGTERM');
  });
}

after(() => {
  core?.kill();
  fakeAgent?.close();
  fakeGithub?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

type Opts = { method?: string; body?: unknown; cookie?: string; host?: string; noCsrf?: boolean; ip?: string };
async function call(p: string, o: Opts = {}) {
  // fetch() cannot set Host; the core reads X-Forwarded-Host (set by nginx).
  const headers: Record<string, string> = {
    'x-forwarded-host': o.host ?? 'panel.example.com',
    'content-type': 'application/json',
  };
  if (!o.noCsrf) headers['x-hangar'] = '1';
  if (o.cookie) headers.cookie = o.cookie;
  if (o.ip) headers['x-real-ip'] = o.ip;
  const res = await fetch(`http://127.0.0.1:${CORE_PORT}${p}`, {
    method: o.method ?? 'GET',
    headers,
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
    redirect: 'manual',
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  const setCookie = res.headers.get('set-cookie') ?? '';
  return {
    status: res.status,
    json,
    text,
    setCookie,
    location: res.headers.get('location') ?? '',
    headers: res.headers,
  };
}
const cookieOf = (setCookie: string) => setCookie.split(';')[0];
const cookiesOf = (setCookie: string) =>
  Object.fromEntries(
    setCookie
      .split(/,(?=\s*[^;=]+=)/)
      .map((x) => x.trim().split(';')[0])
      .map((kv) => [kv.split('=')[0], kv]),
  );

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function totp(secret: string, offset = 0) {
  let bits = 0,
    val = 0;
  const bytes: number[] = [];
  for (const ch of secret) {
    val = (val << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((val >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offset));
  const h = crypto.createHmac('sha1', Buffer.from(bytes)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

let admin = '';
let member = '';

test('first-run setup', async () => {
  assert.equal((await call('/api/state')).json.needsSetup, true);
  const token = fs.readFileSync(path.join(dir, 'setup-url.txt'), 'utf8').trim().split('#token=')[1];
  assert.equal(
    (
      await call('/api/setup', {
        method: 'POST',
        body: { token: 'wrong', email: 'a@example.com', password: '0123456789' },
      })
    ).status,
    403,
  );
  assert.equal(
    (await call('/api/setup', { method: 'POST', body: { token, email: 'a@example.com', password: 'short' } })).status,
    400,
  );
  const ok = await call('/api/setup', {
    method: 'POST',
    body: { token, email: 'admin@example.com', password: 'admin-password-1' },
  });
  assert.equal(ok.status, 200);
  assert.match(ok.setCookie, /^__Host-hangar_session=/);
  assert.match(ok.setCookie, /; Secure/);
  assert.match(ok.setCookie, /; HttpOnly/);
  admin = cookieOf(ok.setCookie);
  assert.equal(fs.existsSync(path.join(dir, 'setup-url.txt')), false, 'setup link must be removed');
  assert.equal(
    (await call('/api/setup', { method: 'POST', body: { token, email: 'b@example.com', password: '0123456789' } }))
      .status,
    409,
  );
});

let recovery: string[] = [];

test('2-step login: admin must enrol, TOTP, recovery codes, trusted IP', async () => {
  // HSTS on every panel response (the panel URL is https); none on a project domain.
  const st0 = await call('/api/state');
  assert.equal(st0.headers.get('strict-transport-security'), 'max-age=31536000');
  assert.equal(st0.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(
    (await call('/__hangar/studio-auth', { host: 'demo.example.com' })).headers.get('strict-transport-security'),
    null,
  );
  const blocked = await call('/api/projects', { cookie: admin });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.code, 'TWO_FACTOR_SETUP_REQUIRED');
  assert.equal((await call('/api/state', { cookie: admin })).json.twoFactor.setupRequired, true);
  // The archive upload (registered before the session middleware) has the same gate.
  const upload = await call('/api/apps/anything/source/archive', { method: 'PUT', cookie: admin, body: 'x' });
  assert.equal(upload.status, 403);
  assert.equal(upload.json.code, 'TWO_FACTOR_SETUP_REQUIRED');

  const start = (await call('/api/me/2fa/totp/start', { method: 'POST', cookie: admin })).json;
  assert.match(start.otpauthUrl, /^otpauth:\/\/totp\/Hangar%3Aadmin%40example\.com\?secret=[A-Z2-7]+&issuer=Hangar/);
  assert.equal(
    (await call('/api/me/2fa/totp/confirm', { method: 'POST', cookie: admin, body: { code: '000000' } })).status,
    400,
  );
  const code = totp(start.secret);
  const conf = await call('/api/me/2fa/totp/confirm', { method: 'POST', cookie: admin, body: { code } });
  assert.equal(conf.status, 200, conf.text);
  recovery = conf.json.recoveryCodes;
  assert.equal(recovery.length, 10);
  assert.equal((await call('/api/projects', { cookie: admin })).status, 200);

  // Password alone is not enough any more.
  await call('/api/logout', { method: 'POST', cookie: admin });
  const login = await call('/api/login', {
    method: 'POST',
    body: { email: 'admin@example.com', password: 'admin-password-1' },
  });
  assert.equal(login.json.needs2fa, true);
  assert.equal(login.json.methods.totp, true);
  const pending = cookiesOf(login.setCookie)['__Host-hangar_2fa'];
  assert.ok(pending, 'pending cookie');
  assert.equal(cookiesOf(login.setCookie)['__Host-hangar_session'], undefined, 'no session before the second step');
  assert.equal(
    (await call('/api/login/2fa', { method: 'POST', cookie: pending, body: { method: 'totp', code: '123456' } }))
      .status,
    401,
  );
  // The code used during enrolment cannot be used again (that code: 30 seconds later there is a new one, which may).
  assert.equal(
    (await call('/api/login/2fa', { method: 'POST', cookie: pending, body: { method: 'totp', code } })).status,
    401,
  );
  const ok = await call('/api/login/2fa', {
    method: 'POST',
    cookie: pending,
    body: { method: 'recovery', code: recovery[0] },
  });
  assert.equal(ok.status, 200, ok.text);
  admin = cookiesOf(ok.setCookie)['__Host-hangar_session'];
  assert.ok(admin);
  // A recovery code works once.
  const again = await call('/api/login', {
    method: 'POST',
    body: { email: 'admin@example.com', password: 'admin-password-1' },
  });
  const pending2 = cookiesOf(again.setCookie)['__Host-hangar_2fa'];
  assert.equal(
    (
      await call('/api/login/2fa', {
        method: 'POST',
        cookie: pending2,
        body: { method: 'recovery', code: recovery[0] },
      })
    ).status,
    401,
  );
  assert.equal((await call('/api/me/security', { cookie: admin })).json.methods.recovery, 9);

  // Trusted IP: password is enough from there.
  assert.equal(
    (await call('/api/security', { method: 'PUT', cookie: admin, body: { trustedIps: ['10.0.0.0/8'] } })).status,
    400,
    'too wide',
  );
  assert.equal(
    (await call('/api/security', { method: 'PUT', cookie: admin, body: { trustedIps: ['203.0.113.7'] } })).status,
    200,
  );
  const home = await call('/api/login', {
    method: 'POST',
    ip: '203.0.113.7',
    body: { email: 'admin@example.com', password: 'admin-password-1' },
  });
  assert.equal(home.json.ok, true);
  assert.ok(cookiesOf(home.setCookie)['__Host-hangar_session']);
  const away = await call('/api/login', {
    method: 'POST',
    ip: '198.51.100.9',
    body: { email: 'admin@example.com', password: 'admin-password-1' },
  });
  assert.equal(away.json.needs2fa, true);
  // nginx mode, peer on loopback (the live setup): X-Real-IP is the client; without it, the socket address.
  assert.equal((await call('/api/security', { cookie: admin, ip: '203.0.113.7' })).json.yourIp, '203.0.113.7');
  assert.equal((await call('/api/security', { cookie: admin })).json.yourIp, '127.0.0.1');
  await call('/api/security', { method: 'PUT', cookie: admin, body: { trustedIps: [] } });

  // Passkey options carry the panel's host as the relying party.
  const po = (await call('/api/me/passkeys/options', { method: 'POST', cookie: admin })).json;
  assert.equal(po.options.rp.id, 'panel.example.com');
  assert.equal(po.options.attestation, 'none');
});

test('other hosts cannot reach the API', async () => {
  assert.equal((await call('/api/state', { host: 'evil.example.com' })).status, 404);
});

test('csrf protection', async () => {
  assert.equal((await call('/api/logout', { method: 'POST', cookie: admin, noCsrf: true })).status, 403);
});

test('invite a member and accept', async () => {
  const inv = await call('/api/users/invite', { method: 'POST', cookie: admin, body: { email: 'member@example.com' } });
  assert.equal(inv.status, 200);
  const token = inv.json.url.split('#token=')[1];
  assert.equal((await call(`/api/invites/${token}`)).json.email, 'member@example.com');
  const acc = await call('/api/invites/accept', { method: 'POST', body: { token, password: 'member-password-1' } });
  assert.equal(acc.status, 200);
  member = cookieOf(acc.setCookie);
  assert.equal(
    (await call('/api/invites/accept', { method: 'POST', body: { token, password: 'member-password-1' } })).status,
    400,
    'invite is single-use',
  );
  assert.equal((await call('/api/users', { cookie: member })).status, 403, 'members are not admins');
});

test('login rate limit', async () => {
  for (let i = 0; i < 5; i++)
    assert.equal(
      (await call('/api/login', { method: 'POST', body: { email: 'member@example.com', password: 'nope-nope-nope' } }))
        .status,
      401,
    );
  assert.equal(
    (await call('/api/login', { method: 'POST', body: { email: 'member@example.com', password: 'member-password-1' } }))
      .status,
    429,
  );
});

test('projects: create, isolation between users, keys, settings', async () => {
  const bad = await call('/api/projects', {
    method: 'POST',
    cookie: member,
    body: { name: 'X', slug: 'Bad Slug', domain: 'x.example.com' },
  });
  assert.equal(bad.status, 400);
  const taken = await call('/api/projects', {
    method: 'POST',
    cookie: member,
    body: { name: 'W', slug: 'www', domain: 'www.example.com' },
  });
  assert.equal(taken.status, 400);
  const c1 = await call('/api/projects', {
    method: 'POST',
    cookie: member,
    body: { name: 'Demo', slug: 'demo', domain: 'demo.example.com' },
  });
  assert.equal(c1.status, 201);
  assert.equal(c1.json.project.url, 'https://demo.example.com');
  const dup = await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Demo2', slug: 'demo2', domain: 'demo.example.com' },
  });
  assert.equal(dup.status, 409);
  await new Promise((r) => setTimeout(r, 300));
  const demo = (await call('/api/projects/demo', { cookie: member })).json.project;
  assert.equal(demo.status, 'running');
  // Where its gateway listens on its server (for a proxy of your own, proxy mode none).
  assert.match(demo.localAddress, /^127\.0\.0\.1:\d+$/);
  assert.ok(agentCalls.includes('PUT /proxy/sites'));

  const c2 = await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Admin', slug: 'adminproj', domain: 'adm.example.com' },
  });
  assert.equal(c2.status, 201);
  const memberList = (await call('/api/projects', { cookie: member })).json.projects.map(
    (p: { slug: string }) => p.slug,
  );
  assert.deepEqual(memberList, ['demo']);
  assert.equal((await call('/api/projects/adminproj', { cookie: member })).status, 404);
  const adminList = (await call('/api/projects', { cookie: admin })).json.projects.map((p: { slug: string }) => p.slug);
  assert.deepEqual(adminList.sort(), ['adminproj', 'demo']);

  const keys = await call('/api/projects/demo/keys', { cookie: member });
  assert.equal(keys.json.publishable, 'value-of-SUPABASE_PUBLISHABLE_KEY');
  assert.equal(keys.json.secret, undefined);
  const settings = await call('/api/projects/demo/settings', { cookie: member });
  assert.equal(settings.json.settings.SMTP_PASS, false, 'write-only values are never returned');
  assert.equal(settings.json.callbackUrl, 'https://demo.example.com/auth/v1/callback');
  assert.equal(
    (await call('/api/projects/demo/settings', { method: 'PATCH', cookie: member, body: { POSTGRES_PASSWORD: 'x' } }))
      .status,
    400,
  );
  assert.equal(
    (await call('/api/projects/demo/settings', { method: 'PATCH', cookie: member, body: { DISABLE_SIGNUP: true } }))
      .status,
    200,
  );

  // The stored SMTP password goes only to the server it was given for (the fake agent has SMTP_HOST=value-of-SMTP_HOST).
  const lastSettings = () => settingsCalls.filter((x) => x.slug === 'demo').at(-1)!.values;
  const patch = (body: object) => call('/api/projects/demo/settings', { method: 'PATCH', cookie: member, body });
  assert.equal((await patch({ SMTP_HOST: 'smtp.attacker.example' })).status, 200);
  assert.deepEqual(
    lastSettings(),
    { SMTP_HOST: 'smtp.attacker.example', SMTP_PASS: '' },
    'a new host without a password clears it',
  );
  await patch({ SMTP_PORT: '2525', SMTP_PASS: '' });
  assert.deepEqual(
    lastSettings(),
    { SMTP_PORT: '2525', SMTP_PASS: '' },
    'a new port too (an empty password field is "not given")',
  );
  await patch({ SMTP_USER: 'someone-else' });
  assert.equal(lastSettings().SMTP_PASS, '', 'and a new user');
  await patch({ SMTP_HOST: 'smtp.attacker.example', SMTP_PASS: 'their-own' });
  assert.deepEqual(
    lastSettings(),
    { SMTP_HOST: 'smtp.attacker.example', SMTP_PASS: 'their-own' },
    'a password given with the change is used',
  );
  await patch({ SMTP_HOST: 'VALUE-of-SMTP_HOST', SMTP_SENDER_NAME: 'Demo' });
  assert.deepEqual(
    lastSettings(),
    { SMTP_HOST: 'VALUE-of-SMTP_HOST', SMTP_SENDER_NAME: 'Demo' },
    'same account: the password stays',
  );
  await patch({ SMTP_SENDER_NAME: 'Demo 2' });
  assert.deepEqual(lastSettings(), { SMTP_SENDER_NAME: 'Demo 2' });

  // Account linking, and several client IDs written with spaces.
  await patch({ ENABLE_MANUAL_LINKING: true, GOOGLE_CLIENT_ID: ' web-id, ios-id ,' });
  assert.deepEqual(lastSettings(), { ENABLE_MANUAL_LINKING: 'true', GOOGLE_CLIENT_ID: 'web-id,ios-id' });
});

test('log retention: off by default, admins set it, every server is cleaned at once', async () => {
  const days = async () => (await call('/api/system', { cookie: admin })).json.logDays;
  const put = (d: unknown, cookie = admin) =>
    call('/api/system/log-retention', { method: 'PUT', cookie, body: { days: d } });
  assert.equal(await days(), 0);
  assert.equal((await put(30, member)).status, 403);
  for (const bad of [-1, 1.5, '30', 3651, null]) {
    const r = await put(bad);
    assert.equal(r.status, 400, String(bad));
    assert.equal(r.json.code, 'LOG_RETENTION_DAYS_INVALID');
  }
  assert.ok(!agentCalls.includes('POST /maintenance/logs'), 'nothing is deleted without a limit');
  assert.equal((await put(30)).status, 200);
  assert.equal(await days(), 30);
  await waitFor(() => logCleanups.length === 1);
  assert.deepEqual(logCleanups, [{ days: 30 }]);
  await waitFor(async () => (await call('/api/system', { cookie: admin })).json.logs?.lines === 7);
  // Changed while a clean-up is running: it is done once more with the new number.
  let go = () => {};
  agentHold = { call: 'POST /maintenance/logs', until: new Promise<void>((r) => (go = r)) };
  await put(60);
  await waitFor(() => agentCalls.filter((c) => c === 'POST /maintenance/logs').length === 2);
  await put(7);
  agentHold = null;
  go();
  await waitFor(() => logCleanups.length === 3);
  assert.deepEqual(logCleanups, [{ days: 30 }, { days: 60 }, { days: 7 }]);
  // Keeping everything again deletes nothing.
  assert.equal((await put(0)).status, 200);
  assert.equal(await days(), 0);
  assert.equal(logCleanups.length, 3);
});

test('Auth e-mail templates: read, change, refuse a mistake, MCP, not for others', async () => {
  const path = '/api/projects/demo/mail-templates';
  const put = (templates: unknown) => call(path, { method: 'PUT', cookie: member, body: { templates } });
  const first = (await call(path, { cookie: member })).json.templates;
  assert.equal(first.length, 13);
  assert.ok(first.every((t: { customized: boolean }) => !t.customized));

  const ok = await put({ confirmation: { subject: 'Welcome', body: '<p>{{ .Token }}</p>' } });
  assert.equal(ok.status, 200, ok.text);
  const conf = ok.json.templates.find((t: { type: string }) => t.type === 'confirmation');
  assert.equal(conf.customized, true);
  assert.equal(conf.subject, 'Welcome');

  const bad = await put({ confirmation: { body: '<a href="{{ .ConfirmationUrl }}">' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'MAIL_TEMPLATE_UNKNOWN_VARIABLE', bad.text);
  assert.match(bad.json.message, /\{\{ \.ConfirmationUrl \}\}.*\{\{ \.ConfirmationURL \}\}/);
  assert.equal((await put({})).json.code, 'MAIL_TEMPLATES_REQUIRED');

  assert.notEqual((await call('/api/projects/adminproj/mail-templates', { cookie: member })).status, 200);

  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'mails' } })).json.token;
  const tool = async (name: string, args: object) => {
    const r = (await mcp(tok, 'tools/call', { name, arguments: { project: 'demo', ...args } })).json.result;
    return { error: r.isError === true, text: r.content[0].text as string };
  };
  const one = await tool('supabase_get_email_templates', { type: 'confirmation' });
  assert.equal(JSON.parse(one.text).templates[0].subject, 'Welcome');
  assert.doesNotMatch(one.text, /default_body/);
  const set = await tool('supabase_update_email_templates', {
    templates: { confirmation: { subject: '', body: '' }, identity_linked: { enabled: true } },
  });
  assert.ok(!set.error, set.text);
  assert.deepEqual(
    JSON.parse(set.text).templates.map((t: { type: string; customized: boolean; enabled?: boolean }) => [
      t.type,
      t.customized,
      t.enabled,
    ]),
    [
      ['confirmation', false, undefined],
      ['identity_linked', false, true],
    ],
  );
  assert.ok((await tool('supabase_update_email_templates', { templates: { confirmation: { body: '{{' } } })).error);
});

test('studio gate', async () => {
  // No cookie: nginx's auth_request gets 401.
  assert.equal((await call('/__hangar/studio-auth', { host: 'demo.example.com' })).status, 401);
  const open = await call('/api/projects/demo/studio', { method: 'POST', cookie: member });
  assert.equal(open.status, 200);
  const url = new URL(open.json.url);
  assert.equal(url.host, 'demo.example.com');
  // A ticket for demo does not work on another project's domain.
  const wrongHost = await call(`${url.pathname}${url.search}`, { host: 'adm.example.com' });
  assert.equal(wrongHost.status, 302);
  assert.equal(wrongHost.setCookie, '');
  // ...and it was single-use, so get a new one.
  const open2 = await call('/api/projects/demo/studio', { method: 'POST', cookie: member });
  const u2 = new URL(open2.json.url);
  const login = await call(`${u2.pathname}${u2.search}`, { host: 'demo.example.com' });
  assert.equal(login.status, 302);
  assert.equal(login.location, '/project/default');
  assert.match(login.setCookie, /^__Host-hangar_studio=/);
  assert.match(login.setCookie, /; Secure/);
  assert.match(login.setCookie, /; HttpOnly/);
  const studioCookie = cookieOf(login.setCookie);
  const auth = await fetch(`http://127.0.0.1:${CORE_PORT}/__hangar/studio-auth`, {
    headers: { 'x-forwarded-host': 'demo.example.com', cookie: studioCookie },
  });
  assert.equal(auth.status, 204);
  assert.match(auth.headers.get('x-hangar-studio-auth') ?? '', /^Basic /);
  // Same cookie on another project's domain: refused.
  const other = await fetch(`http://127.0.0.1:${CORE_PORT}/__hangar/studio-auth`, {
    headers: { 'x-forwarded-host': 'adm.example.com', cookie: studioCookie },
  });
  assert.equal(other.status, 401);
  // The member cannot open Studio for the admin's project.
  assert.equal((await call('/api/projects/adminproj/studio', { method: 'POST', cookie: member })).status, 404);
});

async function mcp(token: string, method: string, params: unknown = {}, query = '') {
  const res = await fetch(`http://127.0.0.1:${CORE_PORT}/mcp${query}`, {
    method: 'POST',
    headers: {
      'x-forwarded-host': 'panel.example.com',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(method === 'initialize' ? {} : { 'mcp-protocol-version': '2025-06-18' }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  const dataLine = text.split('\n').find((l) => l.startsWith('data: '));
  let json: any = null;
  try {
    json = JSON.parse(dataLine ? dataLine.slice(6) : text);
  } catch {}
  return { status: res.status, json, text };
}

test('mcp: tokens, scope and tools', async () => {
  assert.equal((await mcp('nope', 'tools/list')).status, 401);
  const all = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'claude' } })).json.token;
  assert.match(all, /^hgr_/);
  const init = await mcp(all, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(init.status, 200, init.text);
  assert.equal(init.json.result.protocolVersion, '2025-06-18', init.text);
  const tools = await mcp(all, 'tools/list');
  const names = tools.json.result.tools.map((t: { name: string }) => t.name);
  for (const n of [
    'hangar_status',
    'supabase_list_projects',
    'supabase_execute_sql',
    'supabase_apply_migration',
    'supabase_list_tables',
    'supabase_list_migrations',
    'supabase_generate_types',
    'supabase_get_project',
    'supabase_get_advisors',
    'supabase_get_logs',
    'supabase_update_auth_config',
    'supabase_create_project',
    'app_create',
    'service_create',
  ])
    assert.ok(names.includes(n), `missing tool ${n}: ${names.join(',')}`);

  const lp = await mcp(all, 'tools/call', { name: 'supabase_list_projects', arguments: {} });
  const text = lp.json.result.content[0].text;
  assert.match(text, /demo/);
  assert.doesNotMatch(text, /adminproj/, 'member token must not see admin projects');
  const gp = JSON.parse(
    (await mcp(all, 'tools/call', { name: 'supabase_get_project', arguments: { project: 'demo' } })).json.result
      .content[0].text,
  );
  assert.equal(gp.local_address, (await call('/api/projects/demo', { cookie: member })).json.project.localAddress);

  const sqlRes = await mcp(all, 'tools/call', {
    name: 'supabase_execute_sql',
    arguments: { project: 'demo', query: 'select 42 as answer' },
  });
  assert.match(JSON.stringify(sqlRes.json), /42/);
  assert.equal(sqlCalls.at(-1)?.readOnly, false);
  const denied = await mcp(all, 'tools/call', {
    name: 'supabase_execute_sql',
    arguments: { project: 'adminproj', query: 'select 1' },
  });
  assert.match(JSON.stringify(denied.json), /not found/i);

  // read_only=true on the URL: SQL goes to the read-only role.
  await mcp(
    all,
    'tools/call',
    { name: 'supabase_execute_sql', arguments: { project: 'demo', query: 'select 1' } },
    '?read_only=true',
  );
  assert.equal(sqlCalls.at(-1)?.readOnly, true);

  // A token limited to one project and read-only.
  const ro = (
    await call('/api/mcp/tokens', {
      method: 'POST',
      cookie: member,
      body: { name: 'ro', projectSlug: 'demo', readOnly: true },
    })
  ).json.token;
  assert.equal((await mcp(ro, 'tools/list', {}, '?project_ref=adminproj')).status, 403);
  const roTools = (await mcp(ro, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  assert.ok(
    !roTools.includes('app_list') &&
      !roTools.includes('supabase_create_project') &&
      roTools.includes('supabase_get_project'),
    'scoped token: only project tools',
  );
  await mcp(ro, 'tools/call', { name: 'supabase_execute_sql', arguments: { query: 'select 1' } });
  assert.equal(sqlCalls.at(-1)?.readOnly, true);
  const adv = await mcp(ro, 'tools/call', { name: 'supabase_get_advisors', arguments: { type: 'security' } });
  assert.match(JSON.stringify(adv.json), /rls_disabled/);
  assert.doesNotMatch(JSON.stringify(adv.json), /unindexed_fk/);

  // Revoke.
  const list = (await call('/api/mcp/tokens', { cookie: member })).json.tokens;
  for (const t of list) await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
  assert.equal((await mcp(all, 'tools/list')).status, 401);
});

test('domains: add, Studio on the extra domain, change primary, remove', async () => {
  assert.equal(
    (await call('/api/projects/demo/domains', { method: 'POST', cookie: member, body: { domain: 'adm.example.com' } }))
      .status,
    409,
  );
  assert.equal(
    (await call('/api/projects/demo/domains', { method: 'POST', cookie: member, body: { domain: 'www.example.com' } }))
      .status,
    400,
  );
  assert.equal(
    (
      await call('/api/projects/demo/domains', {
        method: 'POST',
        cookie: member,
        body: { domain: 'extra.example.com' },
      })
    ).status,
    201,
  );
  assert.deepEqual(domainCalls.at(-1), { publicUrl: 'https://demo.example.com', extraHosts: ['extra.example.com'] });
  assert.equal(
    (await call('/__hangar/studio-login', { host: 'extra.example.com' })).location,
    'https://panel.example.com/projects/demo',
  );

  assert.equal(
    (
      await call('/api/projects/demo/domains/primary', {
        method: 'PUT',
        cookie: member,
        body: { domain: 'new.example.com' },
      })
    ).status,
    200,
  );
  assert.deepEqual(domainCalls.at(-1), {
    publicUrl: 'https://new.example.com',
    extraHosts: ['demo.example.com', 'extra.example.com'],
  });
  const d = (await call('/api/projects/demo/domains', { cookie: member })).json;
  assert.equal(d.primary, 'new.example.com');
  assert.equal(d.domains.length, 3);
  assert.equal((await call('/api/projects/demo/keys', { cookie: member })).json.url, 'https://new.example.com');

  // Promote an extra domain back, dropping the old primary.
  assert.equal(
    (
      await call('/api/projects/demo/domains/primary', {
        method: 'PUT',
        cookie: member,
        body: { domain: 'demo.example.com', keepOld: false },
      })
    ).status,
    200,
  );
  assert.deepEqual(domainCalls.at(-1), { publicUrl: 'https://demo.example.com', extraHosts: ['extra.example.com'] });
  assert.equal(
    (await call('/api/projects/demo/domains/extra.example.com', { method: 'DELETE', cookie: member })).status,
    200,
  );
  assert.deepEqual(domainCalls.at(-1)?.extraHosts, []);
  // Another user's project cannot be touched.
  assert.equal(
    (
      await call('/api/projects/adminproj/domains', {
        method: 'POST',
        cookie: member,
        body: { domain: 'x.example.com' },
      })
    ).status,
    404,
  );
});

async function waitApp(slug: string, cookie: string, pred: (j: any) => boolean) {
  for (let i = 0; i < 50; i++) {
    const j = (await call(`/api/apps/${slug}`, { cookie })).json;
    if (pred(j)) return j;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(
    `app ${slug} did not reach the expected state: ${JSON.stringify((await call(`/api/apps/${slug}`, { cookie })).json).slice(0, 600)}`,
  );
}

test('apps: create -> deployed, env, Supabase link, rollback, delete', async () => {
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'Web', slug: 'web', repoUrl: 'ftp://x' },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'Web', slug: 'demo', repoUrl: 'acme/web' },
      })
    ).status,
    409,
    'slug of a project',
  );
  const c = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'Web', slug: 'web', repoUrl: 'acme/web', domain: 'web.example.com', supabaseProject: 'demo' },
  });
  assert.equal(c.status, 201, c.text);
  const live = await waitApp('web', member, (j) => j.app.status === 'live' && j.deployments[0].status === 'live');
  assert.equal(live.app.url, 'https://web.example.com');
  assert.equal(appDeploys[0].repoUrl, 'https://github.com/acme/web');
  assert.equal(appDeploys[0].extraEnv.NEXT_PUBLIC_SUPABASE_URL, 'https://demo.example.com');
  assert.equal(appDeploys[0].extraEnv.SUPABASE_SECRET_KEY, undefined, 'secret key only when asked');
  assert.equal(live.deployments[0].status, 'live');
  const firstPort = appDeploys[0].hostPort;

  // Linking someone else's project is refused.
  assert.equal(
    (await call('/api/apps/web', { method: 'PATCH', cookie: member, body: { supabaseProject: 'adminproj' } })).status,
    400,
  );
  // Domain conflicts with a project.
  assert.equal(
    (await call('/api/apps/web', { method: 'PATCH', cookie: member, body: { domain: 'adm.example.com' } })).status,
    409,
  );

  assert.equal(
    (await call('/api/apps/web/env', { method: 'PUT', cookie: member, body: { values: { 'BAD-NAME': 'x' } } })).status,
    400,
  );
  assert.equal(
    (
      await call('/api/apps/web/env', {
        method: 'PUT',
        cookie: member,
        body: { values: { GREETING: 'hi' }, redeploy: true },
      })
    ).status,
    200,
  );
  assert.deepEqual((await call('/api/apps/web/env', { cookie: member })).json.values, { GREETING: 'hi' });
  const second = await waitApp('web', member, (j) => j.deployments.length === 2 && j.deployments[0].status === 'live');
  assert.notEqual(appDeploys[1].hostPort, firstPort, 'new version on the other port');
  assert.equal(second.deployments[1].status, 'superseded');

  // A failing build keeps the live version.
  await call('/api/apps/web', { method: 'PATCH', cookie: member, body: { repoUrl: 'https://github.com/acme/broken' } });
  await call('/api/apps/web/deploy', { method: 'POST', cookie: member });
  const failed = await waitApp(
    'web',
    member,
    (j) => j.deployments[0].status === 'failed' && j.app.status !== 'building',
  );
  assert.equal(failed.app.status, 'live');
  assert.equal(failed.app.liveDeploymentId, second.deployments[0].id);

  // A healthy new version the proxy refuses (nginx kept the old vhost): the
  // old version stays live and running, the new one is stopped, not committed.
  await call('/api/apps/web', { method: 'PATCH', cookie: member, body: { repoUrl: 'https://github.com/acme/web' } });
  proxyRefuses.add('web.example.com');
  const activatedBefore = activateCalls.length;
  containerActions.length = 0;
  await call('/api/apps/web/deploy', { method: 'POST', cookie: member });
  const refused = await waitApp(
    'web',
    member,
    (j) => j.deployments[0].status === 'failed' && j.app.status !== 'building',
  );
  proxyRefuses.delete('web.example.com');
  assert.match(refused.deployments[0].error, /proxy did not take the new version: nginx -t failed/);
  assert.equal(refused.app.status, 'live');
  assert.equal(refused.app.liveDeploymentId, second.deployments[0].id, 'the old version is still the live one');
  assert.equal(refused.deployments.find((x: { id: number }) => x.id === second.deployments[0].id).status, 'live');
  assert.equal(activateCalls.length, activatedBefore, 'the old container was not removed');
  assert.deepEqual(containerActions, ['web start', 'web stop'], 'old one (re)started, new one stopped');
  const site = proxySyncs.at(-1)!.find((x: { domain: string }) => x.domain === 'web.example.com');
  assert.equal(site.port, appDeploys[1].hostPort, 'the proxy points at the old version again');

  // A fresh "ok" for another revision of the site (someone else's change)
  // does not confirm this cutover: it waits for its own revision.
  proxyStaleReads.set('web.example.com', 2);
  const readsBefore = proxyStatusReads;
  await call('/api/apps/web/deploy', { method: 'POST', cookie: member });
  let own: any;
  for (let i = 0; i < 200; i++) {
    own = (await call('/api/apps/web', { cookie: member })).json;
    if (!['queued', 'building'].includes(own.deployments[0].status)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(own.deployments[0].status, 'live', own.deployments[0].error);
  assert.equal(proxyStaleReads.get('web.example.com'), 0);
  assert.ok(proxyStatusReads - readsBefore >= 3, 'two stale reports were waited past');
  proxyStaleReads.delete('web.example.com');

  // Roll back to the first version.
  const firstId = second.deployments[1].id;
  assert.equal((await call(`/api/apps/web/rollback/${firstId}`, { method: 'POST', cookie: member })).status, 202);
  const rolled = await waitApp(
    'web',
    member,
    (j) => j.deployments[0].trigger === 'rollback' && j.deployments[0].status === 'live',
  );
  assert.equal(rolled.deployments[0].image, `hangar-app/web:${firstId}`);

  // Single instance: only then does the agent get `single` (it stops the old version first).
  assert.equal((appDeploys[0] as any).single, undefined);
  // Likewise the command before going live; the app's address goes along for frameworks that need it.
  assert.equal((appDeploys[0] as any).releaseCommand, undefined);
  assert.equal((appDeploys[0] as any).url, 'https://web.example.com');
  assert.equal(
    (await call('/api/apps/web', { method: 'PATCH', cookie: member, body: { deployStrategy: 'both' } })).status,
    400,
  );
  const single = await call('/api/apps/web', {
    method: 'PATCH',
    cookie: member,
    body: {
      deployStrategy: 'single',
      repoUrl: 'https://github.com/acme/web',
      buildType: 'php',
      releaseCommand: ' php artisan migrate --force ',
    },
  });
  assert.equal(single.json.app.deployStrategy, 'single', single.text);
  assert.deepEqual([single.json.app.buildType, single.json.app.releaseCommand], ['php', 'php artisan migrate --force']);
  const twoLines = await call('/api/apps/web', {
    method: 'PATCH',
    cookie: member,
    body: { releaseCommand: 'a\nb' },
  });
  assert.deepEqual([twoLines.status, twoLines.json.code], [400, 'APP_RELEASE_COMMAND_INVALID'], twoLines.text);
  await call('/api/apps/web/deploy', { method: 'POST', cookie: member });
  await waitApp('web', member, (j) => j.deployments[0].trigger !== 'rollback' && j.deployments[0].status === 'live');
  assert.equal((appDeploys.at(-1) as any).single, true);
  assert.equal((appDeploys.at(-1) as any).releaseCommand, 'php artisan migrate --force');
  assert.equal((appDeploys.at(-1) as any).buildType, 'php');

  assert.equal((await call('/api/apps/web/deployments/1/log', { cookie: member })).status, 200);
  assert.equal((await call('/api/apps/web', { cookie: admin })).status, 200, 'admin sees all apps');
  assert.equal(
    (await call('/api/apps/web', { method: 'DELETE', cookie: member, body: { confirm: 'nope' } })).status,
    400,
  );
  assert.equal(
    (await call('/api/apps/web', { method: 'DELETE', cookie: member, body: { confirm: 'web' } })).status,
    200,
  );
  assert.equal((await call('/api/apps/web', { cookie: member })).status, 404);
});

test('static sites: no container, proxy rules, settings, redirect domains, stop, rollback', async () => {
  const sitesOf = (domain: string) => proxySyncs.at(-1)!.filter((x: any) => x.domain === domain);
  const c = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: {
      name: 'Site',
      slug: 'site',
      repoUrl: 'acme/static-site',
      domain: 'site.example.com',
      redirectDomains: ['www.site.example.com'],
    },
  });
  assert.equal(c.status, 201, c.text);
  const live = await waitApp('site', member, (j) => j.app.status === 'live' && j.deployments[0].status === 'live');
  const first = live.deployments[0];
  assert.equal(appDeploys.at(-1)!.repoUrl, 'https://github.com/acme/static-site');
  assert.equal((appDeploys.at(-1) as any).staticFiles, true, 'a static build with a domain is served from files');
  assert.equal(live.app.static, true);
  assert.equal(live.app.memBytes, 0);
  assert.deepEqual(live.app.site, { spa: true, has404: false, redirects: 2, headers: 1, warnings: 0 });
  assert.deepEqual(live.app.redirectDomains, ['www.site.example.com']);
  assert.equal(live.app.cleanUrls, true);
  assert.equal(live.app.spa, 'auto');
  assert.equal(first.static, 1);
  assert.equal(first.container, null);
  assert.equal(first.host_port, null);
  assert.ok(live.redirectStatus['www.site.example.com'], 'redirect domain status is shown');
  // The proxy serves the files of this deploy; the redirect domain points at the main one.
  assert.deepEqual(sitesOf('site.example.com'), [
    {
      domain: 'site.example.com',
      kind: 'static',
      slug: 'site',
      deploy: first.id,
      cleanUrls: true,
      spa: 'auto',
      stopped: false,
    },
  ]);
  assert.deepEqual(sitesOf('www.site.example.com'), [
    { domain: 'www.site.example.com', kind: 'redirect', target: 'site.example.com' },
  ]);
  // No container to keep: any older container version goes; the files of kept images stay.
  const act = activateCalls.filter((x) => x.slug === 'site').at(-1)!;
  assert.equal(act.body.container, '');
  assert.deepEqual(act.body.keepSites, [first.id]);

  // Settings: clean URLs, SPA; they reach the proxy at once.
  assert.equal(
    (await call('/api/apps/site', { method: 'PATCH', cookie: member, body: { spa: 'sometimes' } })).status,
    400,
  );
  const upd = await call('/api/apps/site', { method: 'PATCH', cookie: member, body: { cleanUrls: false, spa: 'on' } });
  assert.equal(upd.status, 200, upd.text);
  assert.equal(upd.json.app.cleanUrls, false);
  assert.deepEqual(sitesOf('site.example.com')[0], {
    domain: 'site.example.com',
    kind: 'static',
    slug: 'site',
    deploy: first.id,
    cleanUrls: false,
    spa: 'on',
    stopped: false,
  });

  // Redirect domains: validated, unique across Hangar, at most 10.
  assert.equal(
    (await call('/api/apps/site', { method: 'PATCH', cookie: member, body: { redirectDomains: ['site.example.com'] } }))
      .status,
    400,
    'main domain',
  );
  assert.equal(
    (await call('/api/apps/site', { method: 'PATCH', cookie: member, body: { redirectDomains: ['demo.example.com'] } }))
      .status,
    409,
    'a project uses it',
  );
  assert.equal(
    (await call('/api/apps/site', { method: 'PATCH', cookie: member, body: { redirectDomains: ['bad domain'] } }))
      .status,
    400,
  );
  assert.equal(
    (
      await call('/api/apps/site', {
        method: 'PATCH',
        cookie: member,
        body: { redirectDomains: Array.from({ length: 11 }, (_, i) => `r${i}.example.com`) },
      })
    ).status,
    400,
  );
  // JSON text works too (some MCP clients send arrays that way).
  const json = await call('/api/apps/site', {
    method: 'PATCH',
    cookie: member,
    body: { redirectDomains: '["www.site.example.com"]' },
  });
  assert.deepEqual(json.json.app.redirectDomains, ['www.site.example.com']);
  const two = await call('/api/apps/site', {
    method: 'PATCH',
    cookie: member,
    body: { redirectDomains: 'www.site.example.com, old-site.example.com' },
  });
  assert.deepEqual(two.json.app.redirectDomains, ['old-site.example.com', 'www.site.example.com']);
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'X', slug: 'xsite', repoUrl: 'acme/web', domain: 'old-site.example.com' },
      })
    ).status,
    409,
    'taken by a redirect',
  );
  assert.equal(sitesOf('old-site.example.com')[0].kind, 'redirect');

  // Jobs and workers make no sense without a runtime.
  assert.equal(
    (
      await call('/api/apps/site/jobs', {
        method: 'POST',
        cookie: member,
        body: { kind: 'cron', name: 'gece', command: 'x', schedule: '0 3 * * *' },
      })
    ).status,
    400,
  );
  assert.equal((await call('/api/apps/site/logs', { cookie: member })).json.text, '');

  // Stop: the proxy answers 503; start: served again. Nothing to restart.
  assert.equal((await call('/api/apps/site/actions/stop', { method: 'POST', cookie: member })).status, 200);
  assert.equal(sitesOf('site.example.com')[0].stopped, true);
  assert.equal((await call('/api/apps/site', { cookie: member })).json.app.status, 'stopped');
  assert.equal((await call('/api/apps/site/actions/start', { method: 'POST', cookie: member })).status, 200);
  assert.equal(sitesOf('site.example.com')[0].stopped, false);
  assert.equal((await call('/api/apps/site/actions/restart', { method: 'POST', cookie: member })).status, 200);

  // A new deploy, then back to the first: its files are prepared again (from the kept image if pruned).
  await call('/api/apps/site/deploy', { method: 'POST', cookie: member });
  const second = await waitApp('site', member, (j) => j.deployments.length === 2 && j.deployments[0].status === 'live');
  assert.equal(sitesOf('site.example.com')[0].deploy, second.deployments[0].id);
  assert.equal((await call(`/api/apps/site/rollback/${first.id}`, { method: 'POST', cookie: member })).status, 202);
  const rolled = await waitApp(
    'site',
    member,
    (j) => j.deployments[0].trigger === 'rollback' && j.deployments[0].status === 'live',
  );
  assert.deepEqual(staticPrepares.at(-1), { slug: 'site', image: `hangar-app/site:${first.id}` });
  assert.equal(rolled.deployments[0].static, 1);
  assert.equal(rolled.deployments[0].image, `hangar-app/site:${first.id}`);
  assert.equal(sitesOf('site.example.com')[0].deploy, first.id, 'the files of the first deploy are served again');

  // A monitor tied to the app follows its address (the chosen path is kept).
  const mon = await call('/api/uptime', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Site', url: 'https://site.example.com/health?x=1', target: 'app:site' },
  });
  assert.equal(mon.status, 201, mon.text);

  // Swap: a redirect domain becomes the main one; the old main one redirects.
  const swap = await call('/api/apps/site', {
    method: 'PATCH',
    cookie: member,
    body: { domain: 'www.site.example.com', redirectDomains: ['site.example.com'] },
  });
  assert.equal(swap.status, 200, swap.text);
  await waitFor(async () =>
    (await call('/api/uptime', { cookie: admin })).json.monitors.some(
      (m: { url: string }) => m.url === 'https://www.site.example.com/health?x=1',
    ),
  );
  await call(`/api/uptime/${mon.json.monitor.id}`, { method: 'DELETE', cookie: admin });
  assert.deepEqual(swap.json.app.redirectDomains, ['site.example.com']);
  assert.equal(sitesOf('www.site.example.com')[0].kind, 'static');
  assert.deepEqual(sitesOf('site.example.com'), [
    { domain: 'site.example.com', kind: 'redirect', target: 'www.site.example.com' },
  ]);
  // Making a redirect domain the main one without a list drops it from the list.
  const back = await call('/api/apps/site', { method: 'PATCH', cookie: member, body: { domain: 'site.example.com' } });
  assert.equal(back.status, 200, back.text);
  assert.deepEqual(back.json.app.redirectDomains, []);

  // Redirect domains work for container apps too (via MCP).
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'static' } })).json.token;
  await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'Box', slug: 'boxapp', repoUrl: 'acme/web', domain: 'box.example.com' },
  });
  await waitApp('boxapp', member, (j) => j.app.status === 'live');
  const r = await mcp(tok, 'tools/call', {
    name: 'app_update',
    arguments: { app: 'boxapp', redirect_domains: ['www.box.example.com'], clean_urls: true },
  });
  const info = JSON.parse(r.json.result.content[0].text);
  assert.deepEqual(info.redirect_domains, ['www.box.example.com']);
  assert.equal(info.served_as, 'container');
  // Where the live container listens, in MCP and the API alike.
  assert.match(info.local_address, /^127\.0\.0\.1:\d+$/);
  // Deploys alternate between two ports: the live one is one of them.
  assert.equal(info.local_addresses.length, 2);
  assert.ok(info.local_addresses.includes(info.local_address));
  const boxView = (await call('/api/apps/boxapp', { cookie: admin })).json.app;
  assert.equal(boxView.localAddress, info.local_address);
  assert.deepEqual(boxView.localAddresses, info.local_addresses);
  // ./hangar status: projects, apps and services from the registry, with their server.
  const st = await cli(['status']);
  assert.equal(st.code, 0, st.out);
  assert.match(st.out, /^KIND +NAME +SERVER +STATUS$/m);
  assert.match(st.out, /^supabase +demo +main +running$/m);
  assert.match(st.out, /^app +boxapp +main +\S+$/m);
  assert.equal(sitesOf('box.example.com')[0].kind, 'app');
  assert.deepEqual(sitesOf('www.box.example.com'), [
    { domain: 'www.box.example.com', kind: 'redirect', target: 'box.example.com' },
  ]);
  const siteInfo = JSON.parse(
    (await mcp(tok, 'tools/call', { name: 'app_get', arguments: { app: 'site' } })).json.result.content[0].text,
  );
  assert.equal(siteInfo.served_as, 'static files (no container)');
  assert.equal(siteInfo.local_address, null, 'the proxy serves its files: nothing listens');
  assert.equal(siteInfo.local_addresses, null);
  assert.deepEqual(siteInfo.static_site, {
    clean_urls: false,
    spa: 'on',
    spa_detected: true,
    has_404_page: false,
    redirect_rules: 2,
    header_rules: 1,
  });

  // Delete: the redirect domains go with the app.
  for (const s of ['site', 'boxapp'])
    assert.equal(
      (await call(`/api/apps/${s}`, { method: 'DELETE', cookie: member, body: { confirm: s } })).status,
      200,
    );
  assert.equal(sitesOf('www.box.example.com').length, 0);
  assert.equal(sitesOf('site.example.com').length, 0);
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
});

test('apps: secret files, path routes, proxy timeout', async () => {
  const sitesOf = (domain: string) => proxySyncs.at(-1)!.filter((x: any) => x.domain === domain);
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'extras' } })).json.token;
  const ro = (
    await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'extras-ro', readOnly: true } })
  ).json.token;
  const tool = async (t: string, name: string, args: Record<string, unknown>) => {
    const r = await mcp(t, 'tools/call', { name, arguments: args });
    const res = r.json.result;
    return {
      error: res.isError === true,
      text: res.content[0].text as string,
      json: res.isError ? null : JSON.parse(res.content[0].text),
    };
  };

  // ---- secret files ----
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'Push', slug: 'pushsvc', repoUrl: 'acme/web', domain: 'pushsvc.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('pushsvc', member, (j) => j.app.status === 'live');
  assert.deepEqual((await call('/api/apps/pushsvc/files', { cookie: member })).json.files, []);
  const put = (body: unknown) => call('/api/apps/pushsvc/files', { method: 'PUT', cookie: member, body });
  for (const p of [
    '/etc/hosts',
    '/etc/resolv.conf',
    'relative/key.p8',
    '/a/../b',
    '/proc/self/x',
    '/sys/x',
    '/dev/x',
    '/',
    '/a b',
    '/a,b',
    '/a:b',
    '/etc',
    '/x\ny',
    `/${'k'.repeat(260)}`,
  ])
    assert.equal((await put({ path: p, content: 'x' })).status, 400, p);
  assert.equal((await put({ path: '/k', content: 'x'.repeat(256 * 1024 + 1) })).status, 400, 'over 256 KB');
  assert.equal((await put({ path: '/k', content: '' })).status, 400, 'empty');
  assert.equal((await put({ path: '/k', content: 'not base64!', encoding: 'base64' })).status, 400);
  const P8 =
    '-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg-secret-p8\n-----END PRIVATE KEY-----\n';
  const set1 = await put({ path: '/run/secrets/apple.p8', content: P8 });
  assert.equal(set1.status, 200, set1.text);
  assert.match(set1.json.message, /next deploy/);
  assert.doesNotMatch(set1.text, /secret-p8/, 'content is never returned');
  const sa = Buffer.from('{"type":"service_account","private_key":"sa-secret"}').toString('base64');
  assert.equal((await put({ path: '/app/keys/sa.json', content: sa, encoding: 'base64' })).status, 200);
  assert.equal((await put({ path: '/app/keys/sa.json/inner', content: 'x' })).status, 400, 'nested in another file');
  const listed = (await call('/api/apps/pushsvc/files', { cookie: member })).json;
  assert.deepEqual(
    listed.files.map((f: any) => [f.path, f.size, f.sha256.length]),
    [
      ['/app/keys/sa.json', 52, 12],
      ['/run/secrets/apple.p8', P8.length, 12],
    ],
  );
  assert.equal(listed.pending, true, 'the live version does not have them yet');
  assert.doesNotMatch(JSON.stringify(listed), /secret-p8|sa-secret/);
  assert.equal((await call('/api/apps/pushsvc', { cookie: member })).json.app.secretFilesPending, true);
  // Stored encrypted.
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { readOnly: true, timeout: 10_000 });
  const stored = rdb.prepare('SELECT content_enc FROM app_secret_files').all() as { content_enc: string }[];
  assert.equal(stored.length, 2);
  for (const r of stored)
    assert.ok(
      r.content_enc.startsWith('v1.') &&
        !r.content_enc.includes('secret') &&
        !r.content_enc.includes(Buffer.from(P8).toString('base64').slice(0, 20)),
    );
  // At most 20 per app.
  for (let i = 0; i < 18; i++) assert.equal((await put({ path: `/f/${i}`, content: 'x' })).status, 200);
  assert.equal((await put({ path: '/f/extra', content: 'x' })).status, 400, 'max 20');
  assert.equal((await put({ path: '/f/0', content: 'replaced' })).status, 200, 'replacing is fine at the limit');
  for (let i = 0; i < 18; i++)
    assert.equal(
      (
        await call(`/api/apps/pushsvc/files?path=${encodeURIComponent(`/f/${i}`)}`, {
          method: 'DELETE',
          cookie: member,
        })
      ).status,
      200,
    );
  assert.equal((await call('/api/apps/pushsvc/files?path=/nope', { method: 'DELETE', cookie: member })).status, 404);
  // A deploy sends them to the app's server first; then nothing is pending.
  const writes = secretFileWrites.length;
  await call('/api/apps/pushsvc/deploy', { method: 'POST', cookie: member });
  await waitApp('pushsvc', member, (j) => j.deployments[0].status === 'live' && j.deployments.length === 2);
  const w = secretFileWrites
    .slice(writes)
    .filter((x) => x.slug === 'pushsvc')
    .at(-1)!;
  assert.deepEqual(
    w.files.map((f) => f.path),
    ['/app/keys/sa.json', '/run/secrets/apple.p8'],
  );
  assert.equal(Buffer.from(w.files[1].content, 'base64').toString(), P8);
  assert.equal(w.files[0].content, sa);
  assert.equal((await call('/api/apps/pushsvc/files', { cookie: member })).json.pending, false);
  // A restart sends them too (new content of an existing path).
  const before = secretFileWrites.length;
  assert.equal((await call('/api/apps/pushsvc/actions/restart', { method: 'POST', cookie: member })).status, 200);
  assert.ok(secretFileWrites.length > before);
  assert.ok(containerActions.includes('pushsvc restart'));
  // MCP: list / set / delete; read-only tokens may only list.
  const ml = await tool(tok, 'app_secret_files', { app: 'pushsvc', action: 'list' });
  assert.deepEqual(
    ml.json.files.map((f: any) => f.path),
    ['/app/keys/sa.json', '/run/secrets/apple.p8'],
  );
  assert.doesNotMatch(ml.text, /secret-p8|sa-secret/);
  const ms = await tool(tok, 'app_secret_files', {
    app: 'pushsvc',
    action: 'set',
    path: '/run/secrets/apple.p8',
    content: 'new-key',
  });
  assert.ok(!ms.error, ms.text);
  assert.equal(ms.json.restartEnough, true);
  assert.ok(
    (await tool(tok, 'app_secret_files', { app: 'pushsvc', action: 'set', path: '/etc/hosts', content: 'x' })).error,
  );
  assert.ok(!(await tool(ro, 'app_secret_files', { app: 'pushsvc', action: 'list' })).error);
  assert.match(
    (await tool(ro, 'app_secret_files', { app: 'pushsvc', action: 'set', path: '/x', content: 'y' })).text,
    /read-only/,
  );
  assert.ok(
    !(await tool(tok, 'app_secret_files', { app: 'pushsvc', action: 'delete', path: '/app/keys/sa.json' })).error,
  );
  assert.deepEqual(
    JSON.parse(
      (await mcp(tok, 'tools/call', { name: 'app_get', arguments: { app: 'pushsvc' } })).json.result.content[0].text,
    ).secret_files,
    ['/run/secrets/apple.p8'],
  );
  // Audit: what and where, never the content.
  const audits = rdb.prepare(`SELECT action, detail FROM audit WHERE action LIKE '%secret_file%'`).all() as {
    action: string;
    detail: string;
  }[];
  assert.ok(audits.some((x) => x.action === 'app.secret_file.set' && x.detail.startsWith('/run/secrets/apple.p8')));
  assert.ok(audits.some((x) => x.action === 'app.secret_file.delete'));
  assert.ok(audits.every((x) => !/secret-p8|sa-secret|new-key/.test(x.detail)));

  // ---- path routes ----
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: {
          name: 'Root',
          slug: 'rootsite',
          repoUrl: 'acme/static-site',
          domain: 'rootsite.example.com',
          redirectDomains: ['www.rootsite.example.com'],
        },
      })
    ).status,
    201,
  );
  await waitApp('rootsite', member, (j) => j.app.status === 'live');
  const routes = (list: unknown, slug = 'pushsvc', cookie = member) =>
    call(`/api/apps/${slug}/routes`, { method: 'PUT', cookie, body: { routes: list } });
  const r1 = await routes([
    { domain: 'rootsite.example.com', pathPrefix: '/api/', stripPrefix: true, timeoutS: 120 },
    { domain: 'rootsite.example.com', pathPrefix: 'socket.io', timeoutS: 86400 },
  ]);
  assert.equal(r1.status, 200, r1.text);
  assert.deepEqual(
    r1.json.routes.map((r: any) => [r.domain, r.pathPrefix, r.stripPrefix, r.timeoutS, r.state]),
    [
      ['rootsite.example.com', '/api/', true, 120, 'ok'],
      ['rootsite.example.com', '/socket.io/', false, 86400, 'ok'],
    ],
  );
  const port = (await call('/api/apps/pushsvc', { cookie: member })).json.deployments[0].host_port;
  assert.ok(port > 0);
  assert.deepEqual(sitesOf('rootsite.example.com')[0].routes, [
    { prefix: '/api/', strip: true, port, timeout: 120, slug: 'pushsvc' },
    { prefix: '/socket.io/', strip: false, port, timeout: 86400, slug: 'pushsvc' },
  ]);
  assert.equal(sitesOf('pushsvc.example.com')[0].routes, undefined, 'its own site is unchanged');
  assert.equal(sitesOf('www.rootsite.example.com')[0].routes, undefined);
  // Validation: prefixes go into proxy config.
  for (const pathPrefix of [
    '/',
    '/a b/',
    '/a;b/',
    '/${x}/',
    '/a{b}/',
    '/a"b/',
    '/a*/',
    '/(a)/',
    '/../',
    '/a/./b/',
    `/${'x'.repeat(101)}/`,
  ])
    assert.equal((await routes([{ domain: 'rootsite.example.com', pathPrefix }])).status, 400, pathPrefix);
  for (const timeoutS of [9, 86401, 1.5, 'x'])
    assert.equal(
      (await routes([{ domain: 'rootsite.example.com', pathPrefix: '/api/', timeoutS }])).status,
      400,
      String(timeoutS),
    );
  assert.equal(
    (await routes([{ domain: 'demo.example.com', pathPrefix: '/api/' }])).json.code,
    'ROUTE_DOMAIN_NOT_APP_MAIN',
    'a Supabase project',
  );
  assert.equal(
    (await routes([{ domain: 'www.rootsite.example.com', pathPrefix: '/api/' }])).json.code,
    'ROUTE_DOMAIN_NOT_APP_MAIN',
    'a redirect domain',
  );
  assert.equal(
    (await routes([{ domain: 'pushsvc.example.com', pathPrefix: '/api/' }])).json.code,
    'ROUTE_DOMAIN_IS_OWN',
  );
  assert.equal(
    (
      await routes([
        { domain: 'rootsite.example.com', pathPrefix: '/api/' },
        { domain: 'rootsite.example.com', pathPrefix: '/api' },
      ])
    ).status,
    400,
    'twice',
  );
  assert.equal(
    (await routes(Array.from({ length: 21 }, (_, i) => ({ domain: 'rootsite.example.com', pathPrefix: `/p${i}/` }))))
      .status,
    400,
    'max 20',
  );
  assert.equal((await routes('not a list')).status, 400);
  // The routes are unchanged after the refusals.
  assert.equal(sitesOf('rootsite.example.com')[0].routes.length, 2);
  // Prefixes are unique per domain.
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'Push 2', slug: 'pushtwo', repoUrl: 'acme/web', domain: 'pushtwo.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('pushtwo', member, (j) => j.app.status === 'live');
  const taken = await routes([{ domain: 'rootsite.example.com', pathPrefix: '/api/' }], 'pushtwo');
  assert.equal(taken.status, 409);
  assert.equal(taken.json.code, 'ROUTE_TAKEN');
  assert.equal(taken.json.params.app, 'pushsvc');
  assert.equal(
    (await routes([{ domain: 'rootsite.example.com', pathPrefix: '/api/v2/' }], 'pushtwo')).status,
    200,
    'a longer prefix is another route',
  );
  // Someone else's app: as if it were not there. A static site cannot serve a route.
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: admin,
        body: { name: 'Adm site', slug: 'admsite', repoUrl: 'acme/web', domain: 'admsite.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('admsite', admin, (j) => j.app.status === 'live');
  assert.equal(
    (await routes([{ domain: 'admsite.example.com', pathPrefix: '/api/' }])).json.code,
    'ROUTE_DOMAIN_NOT_APP_MAIN',
  );
  assert.equal(
    (await routes([{ domain: 'pushsvc.example.com', pathPrefix: '/docs/' }], 'rootsite')).json.code,
    'ROUTE_STATIC_SITE',
  );
  // The owner's page lists them (read-only).
  const inc = (await call('/api/apps/rootsite/routes', { cookie: member })).json;
  assert.deepEqual(
    inc.incoming.map((r: any) => [r.app, r.pathPrefix, r.state]),
    [
      ['pushsvc', '/api/', 'ok'],
      ['pushtwo', '/api/v2/', 'ok'],
      ['pushsvc', '/socket.io/', 'ok'],
    ],
  );
  assert.deepEqual(inc.routes, []);
  // A stopped route app answers 503 (no port); started again it is served.
  assert.equal((await call('/api/apps/pushsvc/actions/stop', { method: 'POST', cookie: member })).status, 200);
  assert.deepEqual(
    sitesOf('rootsite.example.com')[0]
      .routes.filter((r: any) => r.slug === 'pushsvc')
      .map((r: any) => r.port),
    [null, null],
  );
  assert.equal((await call('/api/apps/pushsvc/routes', { cookie: member })).json.routes[0].state, 'app_not_live');
  assert.equal((await call('/api/apps/pushsvc/actions/start', { method: 'POST', cookie: member })).status, 200);
  assert.deepEqual(
    sitesOf('rootsite.example.com')[0]
      .routes.filter((r: any) => r.slug === 'pushsvc')
      .map((r: any) => r.port),
    [port, port],
  );
  // The owner takes another domain: the routes stop and the route app's page says why; back again, they return.
  assert.equal(
    (await call('/api/apps/rootsite', { method: 'PATCH', cookie: member, body: { domain: 'rootsite2.example.com' } }))
      .status,
    200,
  );
  assert.equal(sitesOf('rootsite2.example.com')[0].routes, undefined);
  const off = (await call('/api/apps/pushsvc/routes', { cookie: member })).json.routes[0];
  assert.equal(off.state, 'owner_missing');
  assert.match(off.message, /rootsite/);
  const viaMcp = await tool(tok, 'app_routes', { app: 'pushsvc', action: 'list' });
  assert.equal(viaMcp.json.routes[0].state, 'owner_missing');
  assert.equal(
    (await call('/api/apps/rootsite', { method: 'PATCH', cookie: member, body: { domain: 'rootsite.example.com' } }))
      .status,
    200,
  );
  assert.equal(sitesOf('rootsite.example.com')[0].routes.length, 3);
  // MCP: set replaces the list.
  const ms2 = await tool(tok, 'app_routes', {
    app: 'pushsvc',
    action: 'set',
    routes: [{ domain: 'rootsite.example.com', path_prefix: '/api/', strip_prefix: true }],
  });
  assert.ok(!ms2.error, ms2.text);
  assert.deepEqual(
    ms2.json.routes.map((r: any) => [r.path_prefix, r.strip_prefix, r.timeout_s, r.state]),
    [['/api/', true, 60, 'ok']],
  );
  assert.match((await tool(ro, 'app_routes', { app: 'pushsvc', action: 'set', routes: [] })).text, /read-only/);
  assert.equal(
    (
      await tool(tok, 'app_routes', {
        app: 'pushsvc',
        action: 'set',
        routes: [{ domain: 'rootsite.example.com', path_prefix: '/a b/' }],
      })
    ).error,
    true,
  );

  // ---- proxy timeout of the app's own domain ----
  for (const proxyTimeout of [5, 86401, 'soon'])
    assert.equal(
      (await call('/api/apps/pushsvc', { method: 'PATCH', cookie: member, body: { proxyTimeout } })).status,
      400,
      String(proxyTimeout),
    );
  const pt = await call('/api/apps/pushsvc', { method: 'PATCH', cookie: member, body: { proxyTimeout: 7200 } });
  assert.equal(pt.json.app.proxyTimeout, 7200);
  assert.equal(sitesOf('pushsvc.example.com')[0].timeout, 7200);
  const mt = await tool(tok, 'app_update', { app: 'pushsvc', proxy_timeout: null });
  assert.equal(mt.json.proxy_timeout, null);
  assert.equal(sitesOf('pushsvc.example.com')[0].timeout, undefined);

  // Deleting the owner: the routes stay, stop rendering and say why. Deleting
  // the route app: its routes and secret files go.
  assert.equal(
    (await call('/api/apps/rootsite', { method: 'DELETE', cookie: member, body: { confirm: 'rootsite' } })).status,
    200,
  );
  assert.equal((await call('/api/apps/pushsvc/routes', { cookie: member })).json.routes[0].state, 'owner_missing');
  assert.match(
    (await call('/api/apps/pushsvc/routes', { cookie: member })).json.routes[0].message,
    /its owner was deleted/,
  );
  for (const [s, c] of [
    ['pushsvc', member],
    ['pushtwo', member],
    ['admsite', admin],
  ] as const)
    assert.equal((await call(`/api/apps/${s}`, { method: 'DELETE', cookie: c, body: { confirm: s } })).status, 200);
  assert.equal((rdb.prepare('SELECT COUNT(*) AS n FROM app_secret_files').get() as { n: number }).n, 0);
  assert.equal((rdb.prepare('SELECT COUNT(*) AS n FROM app_routes').get() as { n: number }).n, 0);
  rdb.close();
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
});

test('mcp: app tools', async () => {
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'apps' } })).json.token;
  const names = (await mcp(tok, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  for (const n of [
    'app_list',
    'app_get',
    'app_create',
    'app_update',
    'app_deploy',
    'app_get_deployment',
    'app_logs',
    'app_list_env',
    'app_set_env',
    'app_rollback',
    'app_manage',
    'app_delete',
    'app_save_job',
    'supabase_execute_sql',
  ])
    assert.ok(names.includes(n), `missing tool ${n}`);
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await mcp(tok, 'tools/call', { name, arguments: args });
    assert.equal(r.status, 200, r.text);
    const res = r.json.result;
    return {
      error: res.isError === true,
      text: res.content[0].text as string,
      json: res.isError ? null : JSON.parse(res.content[0].text),
    };
  };

  const created = await tool('app_create', {
    slug: 'mcpweb',
    repo_url: 'acme/web',
    domain: 'mcpweb.example.com',
    supabase_project: 'demo',
  });
  assert.ok(!created.error, created.text);
  assert.ok(created.json.deployment_id > 0);
  await waitApp('mcpweb', member, (j) => j.app.status === 'live');
  const dep = await tool('app_get_deployment', { app: 'mcpweb' });
  assert.equal(dep.json.status, 'live');
  assert.match(dep.json.build_log, /ok/);
  assert.equal(
    (await tool('app_list', {})).json.some((a: { slug: string }) => a.slug === 'mcpweb'),
    true,
  );

  const env = await tool('app_set_env', { app: 'mcpweb', set: { A: '1', B: '2' } });
  assert.deepEqual(env.json.names, ['A', 'B']);
  await tool('app_set_env', { app: 'mcpweb', unset: ['A'], set: { C: '3' } });
  assert.deepEqual((await call('/api/apps/mcpweb/env', { cookie: member })).json.values, { B: '2', C: '3' });
  const listed = await tool('app_list_env', { app: 'mcpweb' });
  assert.deepEqual(listed.json.names, ['B', 'C']);
  assert.ok(listed.json.from_supabase.includes('SUPABASE_URL'));
  assert.doesNotMatch(listed.text, /"2"/, 'values are not returned');
  assert.ok((await tool('app_set_env', { app: 'mcpweb', set: { 'BAD-NAME': 'x' } })).error);

  const d2 = await tool('app_deploy', { app: 'mcpweb' });
  await waitApp(
    'mcpweb',
    member,
    (j) => j.deployments[0].id === d2.json.deployment_id && j.deployments[0].status === 'live',
  );
  const firstId = created.json.deployment_id;
  const rb = await tool('app_rollback', { app: 'mcpweb', deployment_id: firstId });
  assert.ok(!rb.error, rb.text);
  await waitApp('mcpweb', member, (j) => j.deployments[0].trigger === 'rollback' && j.deployments[0].status === 'live');
  assert.ok((await tool('app_update', { app: 'mcpweb', memory: '1g' })).json.memory === '1g');

  // Other users' apps are invisible.
  await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Adm', slug: 'admapp', repoUrl: 'acme/web', domain: 'admapp.example.com' },
  });
  assert.match((await tool('app_get', { app: 'admapp' })).text, /\[APP_NOT_FOUND\]/);
  assert.equal(
    (await tool('app_list', {})).json.some((a: { slug: string }) => a.slug === 'admapp'),
    false,
  );

  // Read-only tokens: no write tools. Project-scoped tokens: no app tools.
  const ro = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'ro', readOnly: true } }))
    .json.token;
  const roNames = (await mcp(ro, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  assert.ok(
    roNames.includes('app_get_deployment') && !roNames.includes('app_deploy') && !roNames.includes('app_set_env'),
  );
  const roCall = await mcp(ro, 'tools/call', { name: 'app_deploy', arguments: { app: 'mcpweb' } });
  assert.doesNotMatch(JSON.stringify(roCall.json), /deployment_id/);
  const scoped = (
    await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'one', projectSlug: 'demo' } })
  ).json.token;
  assert.ok(!(await mcp(scoped, 'tools/list')).json.result.tools.some((t: { name: string }) => t.name === 'app_list'));

  await waitApp(
    'admapp',
    admin,
    (j) =>
      j.app.status !== 'building' && j.deployments[0].status !== 'queued' && j.deployments[0].status !== 'building',
  );
  await call('/api/apps/admapp', { method: 'DELETE', cookie: admin, body: { confirm: 'admapp' } });
  await call('/api/apps/mcpweb', { method: 'DELETE', cookie: member, body: { confirm: 'mcpweb' } });
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
});

test('services: create, connection, link to an app, public port, backup, delete', async () => {
  const tpl = (await call('/api/service-templates', { cookie: member })).json.templates;
  assert.deepEqual(
    tpl.map((t: { id: string }) => t.id),
    ['postgres', 'redis', 'umami'],
  );
  assert.equal(
    (await call('/api/services', { method: 'POST', cookie: member, body: { template: 'nope', slug: 'x1x' } })).status,
    400,
  );
  assert.equal(
    (await call('/api/services', { method: 'POST', cookie: member, body: { template: 'postgres', slug: 'demo' } }))
      .status,
    409,
    'slug of a project',
  );
  // Sizes: checked against the template; Redis also takes a mode.
  assert.equal(
    (
      await call('/api/services', {
        method: 'POST',
        cookie: member,
        body: { template: 'postgres', slug: 'bigdb', size: 'huge' },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call('/api/services', {
        method: 'POST',
        cookie: member,
        body: { template: 'postgres', slug: 'bigdb', mode: 'cache' },
      })
    ).status,
    400,
    'no modes for postgres',
  );
  assert.equal(
    (
      await call('/api/services', {
        method: 'POST',
        cookie: member,
        body: { template: 'umami', slug: 'bigdb', domain: 'b.example.com', size: 'small' },
      })
    ).status,
    400,
    'umami has no sizes here',
  );
  const c = await call('/api/services', {
    method: 'POST',
    cookie: member,
    body: { template: 'postgres', slug: 'maindb', name: 'Main DB', size: 'medium' },
  });
  assert.equal(c.status, 201, c.text);
  assert.equal(c.json.service?.domain, null, 'databases get no address');
  await call('/api/services', {
    method: 'POST',
    cookie: member,
    body: { template: 'redis', slug: 'cache', mode: 'cache' },
  });
  const web = await call('/api/services', {
    method: 'POST',
    cookie: member,
    body: { template: 'umami', slug: 'stats', domain: 'stats.example.com' },
  });
  assert.equal(web.json.service?.domain, 'stats.example.com', web.text);
  // Umami is a ready-made web app (category app; the panel lists it with the apps, under /apps/ready/<slug>).
  assert.equal(web.json.service.category, 'app');
  assert.equal(c.json.service.category, 'database');
  assert.equal(
    (
      await call('/api/services', {
        method: 'POST',
        cookie: member,
        body: { template: 'umami', slug: 'ready', domain: 'r.example.com' },
      })
    ).status,
    409,
    '"ready" is kept for the panel route',
  );
  const waitSvc = async (slug: string) => {
    for (let i = 0; i < 50; i++) {
      const j = (await call(`/api/services/${slug}`, { cookie: member })).json;
      if (j.service.status === 'running') return j;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`service ${slug} did not start`);
  };
  const maindb = await waitSvc('maindb');
  await waitSvc('cache');
  const stats = await waitSvc('stats');
  // The size reaches the agent (with the main container's limit, for agents that do not know sizes).
  assert.deepEqual([fakeServices.get('maindb')!.size, fakeServices.get('maindb')!.memory], ['medium', '512m']);
  assert.deepEqual(maindb.size, { size: 'medium', mode: null, memory: '512m' });
  assert.deepEqual(
    [fakeServices.get('cache')!.size, fakeServices.get('cache')!.mode, fakeServices.get('cache')!.memory],
    ['small', 'cache', '128m'],
    'default size: small',
  );
  assert.equal(fakeServices.get('stats')!.size, null, 'templates without sizes get none');
  assert.equal(fakeServices.get('stats')!.memory, '512m');

  // Change the size later (data kept: the agent recreates the containers).
  assert.equal((await call('/api/services/maindb/size', { method: 'PUT', cookie: member, body: {} })).status, 400);
  assert.equal(
    (await call('/api/services/maindb/size', { method: 'PUT', cookie: member, body: { size: 'xl' } })).status,
    400,
  );
  assert.equal(
    (await call('/api/services/stats/size', { method: 'PUT', cookie: member, body: { size: 'large' } })).status,
    400,
  );
  const rs = await call('/api/services/maindb/size', { method: 'PUT', cookie: member, body: { size: 'large' } });
  assert.equal(rs.status, 202, rs.text);
  const resized = await waitSvc('maindb');
  assert.deepEqual(sizeCalls.at(-1), { slug: 'maindb', body: { size: 'large' } });
  assert.deepEqual(resized.size, { size: 'large', mode: null, memory: '1024m' });
  assert.match(resized.service.statusMessage, /Size: large/);
  assert.equal(
    (await call('/api/services/cache/size', { method: 'PUT', cookie: member, body: { size: 'medium', mode: 'data' } }))
      .status,
    202,
  );
  await waitSvc('cache');
  assert.deepEqual(sizeCalls.at(-1), { slug: 'cache', body: { size: 'medium', mode: 'data' } });
  assert.equal(fakeServices.get('cache')!.mode, 'data');
  // MCP: types list their sizes; create and resize with size / mode.
  const st = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'svc' } })).json.token;
  const types = JSON.parse(
    (await mcp(st, 'tools/call', { name: 'service_list_types', arguments: {} })).json.result.content[0].text,
  );
  assert.deepEqual(
    types
      .find((x: { type: string }) => x.type === 'redis')
      .sizes.map((x: { size: string; ram_limit_mb: number }) => `${x.size}:${x.ram_limit_mb}`),
    ['small:128', 'medium:256', 'large:1024'],
  );
  assert.equal(types.find((x: { type: string }) => x.type === 'redis').default_mode, 'data');
  const mc = await mcp(st, 'tools/call', {
    name: 'service_create',
    arguments: { type: 'redis', slug: 'mcpcache', size: 'large', mode: 'cache' },
  });
  assert.ok(!mc.json.result.isError, mc.text);
  await waitSvc('mcpcache');
  assert.deepEqual(
    [fakeServices.get('mcpcache')!.size, fakeServices.get('mcpcache')!.mode, fakeServices.get('mcpcache')!.memory],
    ['large', 'cache', '1024m'],
  );
  const mu = await mcp(st, 'tools/call', { name: 'service_update', arguments: { service: 'mcpcache', size: 'small' } });
  assert.ok(!mu.json.result.isError, mu.text);
  assert.deepEqual(sizeCalls.at(-1), { slug: 'mcpcache', body: { size: 'small' } });
  const mg = JSON.parse(
    (await mcp(st, 'tools/call', { name: 'service_get', arguments: { service: 'mcpcache' } })).json.result.content[0]
      .text,
  );
  assert.deepEqual([mg.size, mg.mode], ['small', 'cache'], 'the mode is kept');
  // An older caller's memory limit becomes the preset that fits it.
  await call('/api/services', {
    method: 'POST',
    cookie: member,
    body: { template: 'postgres', slug: 'memdb', memory: '400m' },
  });
  await waitSvc('memdb');
  assert.deepEqual([fakeServices.get('memdb')!.size, fakeServices.get('memdb')!.memory], ['medium', '512m']);
  for (const slug of ['mcpcache', 'memdb'])
    await call(`/api/services/${slug}`, { method: 'DELETE', cookie: member, body: { confirm: slug } });
  for (let i = 0; i < 50 && (fakeServices.has('mcpcache') || fakeServices.has('memdb')); i++)
    await new Promise((r) => setTimeout(r, 50));
  await call(
    `/api/mcp/tokens/${(await call('/api/mcp/tokens', { cookie: member })).json.tokens.find((t: { name: string }) => t.name === 'svc').id}`,
    { method: 'DELETE', cookie: member },
  );

  assert.equal(stats.service.url, 'https://stats.example.com');
  assert.equal(proxyState['stats.example.com']?.state, 'ok', 'web services get a proxy site');
  assert.equal(fakeServices.get('stats')!.url, 'https://stats.example.com');
  assert.equal((await call('/api/services/maindb', { cookie: admin })).status, 200, 'admin sees all');

  const conn = (await call('/api/services/maindb/connection', { cookie: member })).json;
  assert.match(conn.internalUrl, /hangar-svc-maindb:5432/);
  assert.equal((await call('/api/services/stats/connection', { cookie: member })).json.login.user, 'admin');

  // Link to an app: env and networks reach the deploy.
  const before = appDeploys.length;
  const a = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { slug: 'svcapp', repoUrl: 'acme/web', domain: 'svcapp.example.com', services: ['maindb', 'cache'] },
  });
  assert.equal(a.status, 201, a.text);
  await waitApp('svcapp', member, (j) => j.app.status === 'live');
  const dep = appDeploys[before];
  assert.deepEqual(dep.networks!.sort(), ['hangar-svc-cache', 'hangar-svc-maindb']);
  assert.match(dep.extraEnv.DATABASE_URL, /hangar-svc-maindb/);
  assert.match(dep.extraEnv.REDIS_URL, /hangar-svc-cache/);
  assert.match(dep.extraEnv.MAINDB_URL, /hangar-svc-maindb/);
  const envNames = (await call('/api/apps/svcapp/env', { cookie: member })).json.generated;
  for (const n of ['DATABASE_URL', 'POSTGRES_URL', 'MAINDB_URL', 'REDIS_URL', 'CACHE_URL'])
    assert.ok(envNames.includes(n), n);
  // Where each comes from (names only, never values).
  const envSources = (await call('/api/apps/svcapp/env', { cookie: member })).json.sources;
  assert.deepEqual(envSources, [
    {
      kind: 'service',
      slug: 'maindb',
      name: envSources[0].name,
      names: ['MAINDB_URL', 'DATABASE_URL', 'POSTGRES_URL'],
    },
    { kind: 'service', slug: 'cache', name: envSources[1].name, names: ['CACHE_URL', 'REDIS_URL'] },
  ]);
  assert.ok(!JSON.stringify(envSources).includes('hangar-svc'), 'no connection URLs');
  assert.equal(
    (await call('/api/apps/svcapp', { method: 'PATCH', cookie: member, body: { services: ['stats'] } })).status,
    400,
    'web services cannot be linked',
  );
  assert.deepEqual(
    (await call('/api/services/maindb', { cookie: member })).json.linkedApps.map((x: { slug: string }) => x.slug),
    ['svcapp'],
  );

  // Linked services cannot be deleted.
  const del = await call('/api/services/maindb', { method: 'DELETE', cookie: member, body: { confirm: 'maindb' } });
  assert.equal(del.status, 409);
  await call('/api/apps/svcapp', { method: 'PATCH', cookie: member, body: { services: [] } });

  // Public port toggle (databases only).
  assert.equal(
    (await call('/api/services/maindb/public', { method: 'PUT', cookie: member, body: { public: true } })).json.service
      .public,
    true,
  );
  assert.equal(fakeServices.get('maindb')!.public, true);
  assert.equal(
    (await call('/api/services/stats/public', { method: 'PUT', cookie: member, body: { public: true } })).status,
    400,
  );

  const b = await call('/api/services/maindb/backups', { method: 'POST', cookie: member });
  assert.equal(b.json.backup.status, 'ok', b.text);
  assert.equal((await call('/api/services/maindb/backups', { cookie: member })).json.history[0].trigger, 'manual');

  // Overview counts them; the projects' restore list does not show them.
  assert.equal((await call('/api/overview', { cookie: admin })).json.counts.services, 3);
  for (const slug of ['maindb', 'cache', 'stats']) {
    assert.equal(
      (await call(`/api/services/${slug}`, { method: 'DELETE', cookie: member, body: { confirm: slug } })).status,
      200,
    );
  }
  for (let i = 0; i < 50 && fakeServices.size; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(fakeServices.size, 0);
  assert.equal((await call('/api/services/maindb', { cookie: member })).status, 404);
  await call('/api/apps/svcapp', { method: 'DELETE', cookie: member, body: { confirm: 'svcapp' } });
});

test('services: a retried delete still takes the last backup; skipping it is explicit; unknown status stops it', async () => {
  backupConfigured = true;
  const make = async (slug: string) => {
    const r = await call('/api/services', { method: 'POST', cookie: member, body: { template: 'redis', slug } });
    assert.equal(r.status, 201, r.text);
    await waitFor(() => fakeServices.has(slug));
    await waitFor(
      async () => (await call(`/api/services/${slug}`, { cookie: member })).json.service?.status === 'running',
    );
  };
  const status = async (slug: string) => (await call(`/api/services/${slug}`, { cookie: member })).json.service;
  const del = (slug: string, body: Record<string, unknown> = {}) =>
    call(`/api/services/${slug}`, { method: 'DELETE', cookie: member, body: { confirm: slug, ...body } });
  const backupsOf = (slug: string) => agentCalls.filter((c) => c === `POST /services/${slug}/backup`).length;
  try {
    await make('keepdb');
    serviceBackupFails.add('keepdb');
    assert.equal((await del('keepdb')).status, 200);
    await waitFor(async () => (await status('keepdb'))?.status === 'error');
    assert.match((await status('keepdb')).statusMessage, /last backup failed/);
    assert.equal(backupsOf('keepdb'), 1);
    // The retry of an errored service tries the backup again and keeps the data.
    assert.equal((await del('keepdb')).status, 200);
    await waitFor(() => backupsOf('keepdb') === 2);
    await waitFor(async () => (await status('keepdb'))?.status === 'error');
    assert.ok(fakeServices.has('keepdb'), 'not deleted without its last backup');
    assert.ok(!agentCalls.includes('DELETE /services/keepdb'));
    // The last backup stops its app first; not deleted, it is started again, each time.
    assert.deepEqual(serviceBackupBodies.at(-1), { slug: 'keepdb', body: { freeze: true } });
    assert.equal(agentCalls.filter((c) => c === 'POST /services/keepdb/actions/start').length, 2);
    // Once the backup works, the retry deletes it after the backup.
    serviceBackupFails.delete('keepdb');
    assert.equal((await del('keepdb')).status, 200);
    await waitFor(() => !fakeServices.has('keepdb'));
    assert.equal(backupsOf('keepdb'), 3);

    // Explicitly without a last backup: no backup call, and the audit log says so.
    await make('brokendb');
    serviceBackupFails.add('brokendb');
    await del('brokendb');
    await waitFor(async () => (await status('brokendb'))?.status === 'error');
    assert.equal((await del('brokendb', { skipBackup: true })).status, 200);
    await waitFor(() => !fakeServices.has('brokendb'));
    assert.equal(backupsOf('brokendb'), 1);
    const rows = (await call('/api/audit?limit=200', { cookie: admin })).json.entries as {
      action: string;
      target: string;
      detail: string;
    }[];
    assert.ok(
      rows.some(
        (r) => r.action === 'service.delete' && r.target === 'brokendb' && /without a last backup/.test(r.detail),
      ),
    );

    // The agent cannot say whether backups are set up: nothing is deleted.
    await make('unsuredb');
    backupStatusDown = true;
    assert.equal((await del('unsuredb')).status, 200);
    await waitFor(async () => (await status('unsuredb'))?.status === 'error');
    const st = await status('unsuredb');
    assert.match(st.statusMessage, /Could not read whether backups are set up/);
    assert.ok(fakeServices.has('unsuredb'));
    assert.equal(backupsOf('unsuredb'), 0);
    backupStatusDown = false;
    await del('unsuredb');
    await waitFor(() => !fakeServices.has('unsuredb'));
    assert.equal(backupsOf('unsuredb'), 1);

    // Settings that are there but cannot be used (an incomplete storage
    // configuration, a malformed key), or an answer that is not understood:
    // nothing is deleted, as when the status cannot be read.
    for (const [slug, body, msg] of [
      [
        'halfdb',
        {
          configured: false,
          state: 'invalid',
          problem: 'the storage settings are incomplete (BACKUP_S3_SECRET_ACCESS_KEY not set)',
          bucket: null,
        },
        /cannot be used \(the storage settings are incomplete \(BACKUP_S3_SECRET_ACCESS_KEY not set\)\)/,
      ],
      ['oddanswerdb', { configured: 'yes' }, /Could not read whether backups are set up/],
    ] as const) {
      await make(slug);
      backupStatusBody = body;
      assert.equal((await del(slug)).status, 200);
      await waitFor(async () => (await status(slug))?.status === 'error');
      assert.match((await status(slug)).statusMessage, msg);
      assert.ok(fakeServices.has(slug));
      assert.equal(backupsOf(slug), 0);
      // Explicitly without a last backup: it goes.
      assert.equal((await del(slug, { skipBackup: true })).status, 200);
      await waitFor(() => !fakeServices.has(slug));
      backupStatusBody = null;
    }
  } finally {
    backupConfigured = false;
    backupStatusDown = false;
    backupStatusBody = null;
    serviceBackupFails.clear();
  }
});

// What the agent's install step leaves for dr apply (recover.ts): without
// it, dr apply refuses (there is no staged restore to apply).
const drMarker = (rdb: DatabaseSync) =>
  rdb
    .prepare(
      `INSERT INTO kv (key, value) VALUES ('restore_all', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(JSON.stringify({ since: new Date().toISOString() }));

test('restore-all: a service without a backup is created empty but not counted as restored', async () => {
  for (const slug of ['drkept', 'drlost']) {
    assert.equal(
      (await call('/api/services', { method: 'POST', cookie: member, body: { template: 'redis', slug } })).status,
      201,
    );
    await waitFor(
      async () => (await call(`/api/services/${slug}`, { cookie: member })).json.service?.status === 'running',
    );
  }
  // As after the agent's install step: the main server's rows are "restoring".
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb.prepare(`UPDATE services SET status = 'restoring' WHERE slug IN ('drkept', 'drlost')`).run();
  drMarker(rdb);
  rdb.close();
  noServiceBackups.add('drlost');
  try {
    const r = await cli(['dr', 'apply'], 'AGE-SECRET-KEY-1DRTEST\n');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /service drkept: ok from _services\/drkept\//);
    assert.match(r.out, /service drlost: NO BACKUP, created EMPTY and stopped \(not counted as restored\)/);
    assert.match(r.out, /services 1\/2 \(1 without a backup, created empty\)/);
    const lost = (await call('/api/services/drlost', { cookie: member })).json.service;
    assert.equal(lost.status, 'error', 'kept out of the scheduled backups until someone looks');
    assert.match(lost.statusMessage, /created EMPTY/);
    assert.equal((await call('/api/services/drkept', { cookie: member })).json.service.status, 'running');
  } finally {
    noServiceBackups.clear();
    for (const slug of ['drkept', 'drlost']) {
      await call(`/api/services/${slug}`, { method: 'DELETE', cookie: member, body: { confirm: slug } });
      await waitFor(() => !fakeServices.has(slug));
    }
  }
});

test('without the registry backup: admins see and restore project backups only the bucket has', async () => {
  bucketOnly.set('lostproj', ['2026-12-11/003000Z', '2026-12-10/003000Z']);
  try {
    const sources = (await call('/api/backups/sources', { cookie: admin })).json.sources;
    assert.deepEqual(
      sources.find((x: { slug: string }) => x.slug === 'lostproj'),
      { slug: 'lostproj', n: 2, last: '2026-12-11 00:30:00', bucket: true },
    );
    assert.ok(
      !(await call('/api/backups/sources', { cookie: member })).json.sources.some(
        (x: { slug: string }) => x.slug === 'lostproj',
      ),
      'admins only',
    );
    assert.equal((await call('/api/backups/source/lostproj', { cookie: member })).status, 404);
    const list = (await call('/api/backups/source/lostproj', { cookie: admin })).json.backups;
    assert.deepEqual(
      list.map((b: { prefix: string; trigger: string; bytes: number }) => [b.prefix, b.trigger, b.bytes]),
      [
        ['lostproj/2026-12-11/003000Z', 'bucket', 101],
        ['lostproj/2026-12-10/003000Z', 'bucket', 101],
      ],
    );
    // A backup the bucket does not have is still refused.
    const missing = await cli(
      ['backup', 'restore', 'admin', 'lostproj/2026-12-01/003000Z', 'Lost', 'lostback', 'lost.example.com'],
      'AGE-SECRET-KEY-1LOST\n',
    );
    assert.equal(missing.code, 1, missing.out);
    assert.match(missing.out, /backup not found/i);
    const r = await cli(
      ['backup', 'restore', 'admin', 'lostproj/2026-12-10/003000Z', 'Lost', 'lostback', 'lost.example.com'],
      'AGE-SECRET-KEY-1LOST\n',
    );
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /project lostback: running/);
  } finally {
    bucketOnly.clear();
    await call('/api/projects/lostback', { method: 'DELETE', cookie: admin, body: { confirm: 'lostback' } });
  }
});

test('restore-all: one failure never stops the rest; the staged plan is used; apps wait for what they need', async () => {
  for (const slug of ['drfail', 'drok', 'drplan']) {
    assert.equal(
      (await call('/api/services', { method: 'POST', cookie: member, body: { template: 'redis', slug } })).status,
      201,
    );
    await waitFor(
      async () => (await call(`/api/services/${slug}`, { cookie: member })).json.service?.status === 'running',
    );
  }
  const c = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'drdep', slug: 'drdep', repoUrl: 'acme/drdep', domain: 'drdep.example.com', services: ['drfail'] },
  });
  assert.equal(c.status, 201, c.text);
  await waitApp('drdep', member, (j) => j.app.status === 'live');
  // As after the agent's install step: rows "restoring", the plan chosen at
  // stage time and what was stopped, in the restore_all marker.
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb.prepare(`UPDATE services SET status = 'restoring' WHERE slug IN ('drfail', 'drok', 'drplan')`).run();
  rdb
    .prepare(`UPDATE apps SET status = 'restoring', active_port = NULL, live_deployment_id = NULL WHERE slug = 'drdep'`)
    .run();
  rdb
    .prepare(
      `INSERT INTO kv (key, value) VALUES ('restore_all', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(
      JSON.stringify({
        since: new Date().toISOString(),
        booted: new Date().toISOString(),
        plan: { projects: {}, services: { drplan: '_services/drplan/2026-12-01/000000Z' } },
        stopped: { services: ['drok'] },
      }),
    );
  rdb.close();
  serviceListFails.add('drfail');
  const calls = agentCalls.length;
  const deploys = appDeploys.length;
  try {
    const r = await cli(['dr', 'apply'], 'AGE-SECRET-KEY-1DRTEST\n');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /service drfail: FAILED, its backups could not be listed/);
    assert.match(r.out, /service drok: ok from _services\/drok\//, 'the next one went on');
    assert.match(r.out, /service drplan: ok from _services\/drplan\/2026-12-01\/000000Z/, 'the staged choice');
    assert.match(r.out, /app drdep: NOT STARTED, waiting for service drfail \(error\)/);
    const mine = agentCalls.slice(calls);
    assert.ok(!mine.includes('POST /services/drfail'), 'not created before its backup is known');
    assert.ok(!mine.includes('GET /service-backups/drplan'), 'the bucket is not listed again');
    assert.ok(mine.includes('POST /services/drok/actions/stop'), 'stopped before the disaster: stopped again');
    assert.equal(appDeploys.length, deploys, 'the app is not deployed');
    const svc = async (slug: string) => (await call(`/api/services/${slug}`, { cookie: member })).json.service;
    assert.equal((await svc('drfail')).status, 'error');
    assert.match((await svc('drfail')).statusMessage, /could not be listed.*not created/);
    assert.equal((await svc('drok')).status, 'stopped');
    assert.equal((await svc('drplan')).status, 'running');
    const app = (await call('/api/apps/drdep', { cookie: member })).json;
    assert.equal(app.app.status, 'failed');
  } finally {
    serviceListFails.clear();
    await call('/api/apps/drdep', { method: 'DELETE', cookie: member, body: { confirm: 'drdep' } });
    for (const slug of ['drfail', 'drok', 'drplan']) {
      await call(`/api/services/${slug}`, {
        method: 'DELETE',
        cookie: member,
        body: { confirm: slug, skipBackup: true },
      });
      await waitFor(() => !fakeServices.has(slug));
    }
  }
});

test('restore-all: databases stay on 127.0.0.1 until their data is back; no deploy starts against one that is not', async () => {
  for (const slug of ['drpub', 'drpubempty']) {
    assert.equal(
      (await call('/api/services', { method: 'POST', cookie: member, body: { template: 'postgres', slug } })).status,
      201,
    );
    await waitFor(
      async () => (await call(`/api/services/${slug}`, { cookie: member })).json.service?.status === 'running',
    );
  }
  const c = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'drgate', slug: 'drgate', repoUrl: 'acme/drgate', domain: 'drgate.example.com', services: ['drpub'] },
  });
  assert.equal(c.status, 201, c.text);
  await waitApp('drgate', member, (j) => j.app.status === 'live');
  // As after the install step: both were open to the internet.
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb.prepare(`UPDATE services SET status = 'restoring', public = 1 WHERE slug IN ('drpub', 'drpubempty')`).run();
  drMarker(rdb);
  rdb.close();
  noServiceBackups.add('drpubempty');
  const calls = agentCalls.length;
  try {
    // A deploy while its service is being restored does not start.
    const deploys = appDeploys.length;
    const d = await call('/api/apps/drgate/deploy', { method: 'POST', cookie: member });
    assert.equal(d.status, 202, d.text);
    const j = await waitApp('drgate', member, (x) => x.deployments[0].status === 'cancelled');
    assert.match(j.deployments[0].error, /service drpub \(restoring\) is not back yet/);
    assert.equal(appDeploys.length, deploys);

    const r = await cli(['dr', 'apply'], 'AGE-SECRET-KEY-1DRTEST\n');
    assert.match(r.out, /service drpub: open to the internet again/);
    assert.match(r.out, /service drpubempty: was open to the internet; kept on 127\.0\.0\.1/);
    const mine = agentCalls.slice(calls);
    const idx = (x: string) => mine.indexOf(x);
    assert.ok(idx('POST /services/drpub/restore') >= 0);
    assert.ok(
      idx('PUT /services/drpub/public') > idx('POST /services/drpub/restore'),
      'opened only after its data is back',
    );
    assert.ok(!mine.includes('PUT /services/drpubempty/public'), 'an empty one stays private');
    const svc = async (slug: string) => (await call(`/api/services/${slug}`, { cookie: member })).json.service;
    assert.equal((await svc('drpub')).public, true);
    assert.equal((await svc('drpubempty')).public, false, 'the registry says what is true');
  } finally {
    noServiceBackups.clear();
    await call('/api/apps/drgate', { method: 'DELETE', cookie: member, body: { confirm: 'drgate' } });
    for (const slug of ['drpub', 'drpubempty']) {
      await call(`/api/services/${slug}`, {
        method: 'DELETE',
        cookie: member,
        body: { confirm: slug, skipBackup: true },
      });
      await waitFor(() => !fakeServices.has(slug));
    }
  }
});

test('restore-all: what did not come back is held: no proxy route, not opened, no deploy or job until accepted', async () => {
  for (const [template, slug, domain] of [
    ['postgres', 'drholddb', undefined],
    ['umami', 'drholdweb', 'drholdweb.example.com'],
  ]) {
    const r = await call('/api/services', { method: 'POST', cookie: member, body: { template, slug, domain } });
    assert.equal(r.status, 201, r.text);
    await waitFor(
      async () => (await call(`/api/services/${slug}`, { cookie: member })).json.service?.status === 'running',
    );
  }
  const c = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: {
      name: 'drholdapp',
      slug: 'drholdapp',
      repoUrl: 'acme/web',
      domain: 'drholdapp.example.com',
      services: ['drholddb'],
    },
  });
  assert.equal(c.status, 201, c.text);
  await waitApp('drholdapp', member, (j) => j.app.status === 'live');
  const job = await call('/api/apps/drholdapp/jobs', {
    method: 'POST',
    cookie: member,
    body: { kind: 'cron', name: 'nightly', command: 'npm run cleanup', schedule: '0 3 * * *' },
  });
  assert.equal(job.status, 201, job.text);
  const jobId = (await call('/api/apps/drholdapp/jobs', { cookie: member })).json.jobs[0].id;
  // Restored by restore-all, but neither has a backup: created empty.
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb.prepare(`UPDATE services SET status = 'restoring', public = 1 WHERE slug = 'drholddb'`).run();
  rdb.prepare(`UPDATE services SET status = 'restoring' WHERE slug = 'drholdweb'`).run();
  drMarker(rdb);
  rdb.close();
  noServiceBackups.add('drholddb');
  noServiceBackups.add('drholdweb');
  const svc = async (slug: string) => (await call(`/api/services/${slug}`, { cookie: member })).json.service;
  try {
    const r = await cli(['dr', 'apply'], 'AGE-SECRET-KEY-1DRTEST\n');
    assert.equal(r.code, 1, r.out);
    assert.equal((await svc('drholddb')).status, 'error');
    assert.ok(
      !proxySyncs.at(-1)!.some((x: { domain: string }) => x.domain === 'drholdweb.example.com'),
      'an empty service is not served',
    );
    // Its workers do not run against it either: a worker added now is synced as none.
    const wk = await call('/api/apps/drholdapp/jobs', {
      method: 'POST',
      cookie: member,
      body: { kind: 'worker', name: 'queue', command: 'node worker.js' },
    });
    assert.equal(wk.status, 201, wk.text);
    assert.deepEqual(workerSyncs.filter((x) => x.slug === 'drholdapp').at(-1)?.body, { workers: [] });
    // Whatever its status says, nothing reaches it yet.
    const open = await call('/api/services/drholddb/public', { method: 'PUT', cookie: member, body: { public: true } });
    assert.equal(open.status, 409, open.text);
    assert.equal(open.json.code, 'SERVICE_RECOVERY_INCOMPLETE');
    const ran = await call(`/api/apps/drholdapp/jobs/${jobId}/run`, { method: 'POST', cookie: member });
    assert.equal(ran.status, 409, ran.text);
    assert.equal(ran.json.code, 'APP_RECOVERY_INCOMPLETE');
    assert.equal((await call('/api/apps/drholdapp/actions/stop', { method: 'POST', cookie: member })).status, 200);
    const start = await call('/api/apps/drholdapp/actions/start', { method: 'POST', cookie: member });
    assert.equal(start.status, 409, start.text);
    assert.equal(start.json.code, 'APP_RECOVERY_INCOMPLETE');
    const deploys = appDeploys.length;
    assert.equal((await call('/api/apps/drholdapp/deploy', { method: 'POST', cookie: member })).status, 202);
    const j = await waitApp('drholdapp', member, (x) => x.deployments[0].status === 'cancelled');
    assert.match(j.deployments[0].error, /disaster recovery did not bring back service drholddb/);
    assert.equal(appDeploys.length, deploys, 'a manual deploy does not start against it either');
    // A sync for any other reason (a new address) leaves it out too.
    const syncs = proxySyncs.length;
    const other = await call('/api/services/drholdweb', {
      method: 'PATCH',
      cookie: member,
      body: { domain: 'drheldweb.example.com' },
    });
    assert.equal(other.status, 200, other.text);
    assert.ok(proxySyncs.length > syncs);
    assert.ok(!proxySyncs.at(-1)!.some((x: { domain: string }) => x.domain === 'drheldweb.example.com'));

    // Started by hand: accepted as it is, served and openable again.
    for (const slug of ['drholddb', 'drholdweb']) {
      assert.equal((await call(`/api/services/${slug}/actions/start`, { method: 'POST', cookie: member })).status, 200);
      await waitFor(async () => (await svc(slug)).status === 'running');
    }
    await waitFor(() => proxySyncs.at(-1)!.some((x: { domain: string }) => x.domain === 'drheldweb.example.com'));
    assert.equal(
      (await call('/api/services/drholddb/public', { method: 'PUT', cookie: member, body: { public: true } })).status,
      200,
    );
    const ok = await call(`/api/apps/drholdapp/jobs/${jobId}/run`, { method: 'POST', cookie: member });
    assert.equal(ok.json.status, 'ok', ok.text);
    assert.equal((await call('/api/apps/drholdapp/actions/start', { method: 'POST', cookie: member })).status, 200);
    assert.deepEqual(
      workerSyncs
        .filter((x) => x.slug === 'drholdapp')
        .at(-1)
        ?.body.workers.map((w: { name: string }) => w.name),
      ['queue'],
      'accepted: its workers run',
    );
  } finally {
    noServiceBackups.clear();
    await call('/api/apps/drholdapp', { method: 'DELETE', cookie: member, body: { confirm: 'drholdapp' } });
    for (const slug of ['drholddb', 'drholdweb']) {
      await call(`/api/services/${slug}`, {
        method: 'DELETE',
        cookie: member,
        body: { confirm: slug, skipBackup: true },
      });
      await waitFor(() => !fakeServices.has(slug));
    }
  }
});

test('restore-all: the core restart between install and dr apply keeps what is to be restored', async () => {
  assert.equal(
    (await call('/api/services', { method: 'POST', cookie: member, body: { template: 'redis', slug: 'drboot' } }))
      .status,
    201,
  );
  await waitFor(
    async () => (await call('/api/services/drboot', { cookie: member })).json.service?.status === 'running',
  );
  // ./hangar restore-all: the core stops, the agent's install step puts the
  // registry in place (rows "restoring", the restore_all marker), the core starts.
  await stopCore();
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb.prepare(`UPDATE services SET status = 'restoring' WHERE slug = 'drboot'`).run();
  rdb
    .prepare(`INSERT INTO kv (key, value) VALUES ('restore_all', ?)`)
    .run(JSON.stringify({ since: new Date().toISOString() }));
  rdb.close();
  await startCore();
  // Started once more before dr apply (a --resume, a crash): still waiting.
  await stopCore();
  await startCore();
  try {
    const svc = (await call('/api/services/drboot', { cookie: member })).json.service;
    assert.equal(svc.status, 'restoring', `the boot reset must not undo the staged restore: ${svc.statusMessage}`);
    assert.equal((await cli(['dr', 'pending'])).out.trim(), 'waiting');
    const r = await cli(['dr', 'apply'], 'AGE-SECRET-KEY-1DRTEST\n');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /service drboot: ok from _services\/drboot\//);
    assert.match(r.out, /done: projects 0\/0, services 1\/1/);
    assert.equal((await call('/api/services/drboot', { cookie: member })).json.service.status, 'running');
    const check = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    assert.equal(
      check.prepare(`SELECT value FROM kv WHERE key = 'restore_all'`).get(),
      undefined,
      'dr apply removes the marker',
    );
    check.close();
    // Nothing waits any more: a second dr apply refuses (no "0/0, done").
    assert.equal((await cli(['dr', 'pending'])).out.trim(), 'no');
    const again = await cli(['dr', 'apply'], 'AGE-SECRET-KEY-1DRTEST\n');
    assert.equal(again.code, 1, again.out);
    assert.match(again.out, /no restore-all is waiting to be applied/);
  } finally {
    await call('/api/services/drboot', { method: 'DELETE', cookie: member, body: { confirm: 'drboot' } });
    await waitFor(() => !fakeServices.has('drboot'));
  }
});

test('persistent folders: the setting, their data, backups, restore and deletion', async () => {
  const slug = 'keeps';
  const at = `/api/apps/${slug}`;
  const c = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: {
      name: 'Keeps',
      slug,
      repoUrl: 'acme/keeps',
      domain: 'keeps.example.com',
      folders: ['/app/uploads/', '/app/uploads', '/data'],
    },
  });
  assert.equal(c.status, 201, c.text);
  await waitApp(slug, member, (j) => j.app.status === 'live');
  assert.deepEqual((appDeploys.at(-1) as any).folders, ['/app/uploads', '/data']);
  const patch = (folders: unknown) => call(at, { method: 'PATCH', cookie: member, body: { folders } });
  for (const [folders, code] of [
    [['/app'], 'APP_FOLDER_INVALID'],
    [null, 'APP_FOLDER_INVALID'],
    [[1], 'APP_FOLDER_INVALID'],
    [['/etc'], 'APP_FOLDER_INVALID'],
    [['/app/../x'], 'APP_FOLDER_INVALID'],
    [['uploads'], 'APP_FOLDER_INVALID'],
    [['/data', '/data/sub'], 'APP_FOLDER_NESTED'],
    [Array.from({ length: 11 }, (_, i) => `/d${i}`), 'APP_FOLDERS_TOO_MANY'],
  ] as const) {
    const r = await patch(folders);
    assert.deepEqual([r.status, r.json.code], [400, code], r.text);
  }

  appFolderData.set(slug, [
    { path: '/app/uploads', bytes: 2048, used: true },
    { path: '/old', bytes: 1024, used: false },
  ]);
  assert.deepEqual((await patch(['/app/uploads', '/new'])).json.app.folders, ['/app/uploads', '/new']);
  const listed = (await call(`${at}/folders`, { cookie: member })).json;
  assert.deepEqual(listed.folders, [
    { path: '/app/uploads', bytes: 2048, used: true, pending: false },
    { path: '/new', bytes: null, used: false, pending: true },
    { path: '/old', bytes: 1024, used: false, pending: false },
  ]);

  // Only data the app does not use, and only by its name.
  const del = (path: string, confirm = path) =>
    call(`${at}/folders`, { method: 'DELETE', cookie: member, body: { path, confirm } });
  assert.equal((await del('/app/uploads')).json.code, 'APP_FOLDER_IN_USE');
  assert.equal((await del('/old', 'old')).json.code, 'APP_FOLDER_CONFIRM_MISMATCH');
  assert.equal((await del('/nope')).json.code, 'APP_FOLDER_NOT_FOUND');
  assert.equal((await del('/old')).status, 200);

  const b = await call(`${at}/folders/backups`, { method: 'POST', cookie: member });
  assert.deepEqual([b.json.backup.status, b.json.backup.bytes], ['ok', 2048], b.text);
  const source = b.json.backup.prefix as string;
  const restore = (body: object, cookie = member) => call(`${at}/folders/restore`, { method: 'POST', cookie, body });
  const identity = 'AGE-SECRET-KEY-1TEST';
  assert.equal((await restore({ source })).json.code, 'BACKUP_KEY_REQUIRED');
  assert.equal((await restore({ source: '_services/x/2026-12-20/003000Z', identity })).json.code, 'BACKUP_INVALID');
  // Another app's backup only for someone who can open that app.
  assert.equal((await restore({ source: '_apps/notmine/2026-12-20/003000Z', identity })).json.code, 'BACKUP_NOT_FOUND');
  appFoldersFail = 'restore';
  assert.equal((await restore({ source, identity })).status, 400);
  appFoldersFail = null;
  const last = async () => (await call(`${at}/folders`, { cookie: member })).json.restore;
  assert.match(JSON.stringify(await last()), /"error".*damaged/);
  assert.equal((await restore({ source, identity })).status, 200);
  assert.equal((await last()).state, 'ok');
  assert.deepEqual(appFolderCalls.at(-1)!.body.folders, ['/app/uploads', '/new']);
  // A backup an earlier app of this name left behind: neither listed nor restored for a member.
  const old = '_apps/keeps/2020-01-01/003000Z';
  const odb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  odb
    .prepare(`INSERT INTO backups (project_slug, status, trigger, prefix, started_at) VALUES (?, 'ok', 'manual', ?, ?)`)
    .run(`app:${slug}`, old, '2020-01-01 00:30:00');
  odb.close();
  assert.ok(!(await call(`${at}/folders`, { cookie: member })).text.includes(old));
  assert.equal((await restore({ source: old, identity })).json.code, 'BACKUP_NOT_FOUND');
  assert.equal((await restore({ source: old, identity }, admin)).status, 200);
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  const trail = rdb.prepare(`SELECT target, detail FROM audit WHERE action = 'app.restore'`).all();
  rdb.close();
  assert.ok(trail.length && !JSON.stringify(trail).includes('AGE-SECRET'), 'the key is not in the audit log');

  const settings = (await call('/api/backup-settings', { cookie: admin })).json;
  assert.equal(settings.items.find((i: any) => i.key === `app:${slug}`).last.status, 'ok');
  assert.equal(
    (await call('/api/backups/sources', { cookie: admin })).text.includes(`app:${slug}`),
    false,
    'not a project to restore',
  );

  // The last backup fails: the app stays, until that is accepted.
  const was = backupConfigured;
  backupConfigured = true;
  appFoldersFail = 'backup';
  try {
    const no = await call(at, { method: 'DELETE', cookie: member, body: { confirm: slug } });
    assert.deepEqual([no.status, no.json.code], [502, 'APP_LAST_BACKUP_FAILED'], no.text);
    assert.equal((await call(at, { cookie: member })).status, 200);
    assert.equal(appFolderCalls.at(-1)!.body.all, true, 'also what is off the list');
    const yes = await call(at, { method: 'DELETE', cookie: member, body: { confirm: slug, skipBackup: true } });
    assert.equal(yes.status, 200, yes.text);
  } finally {
    appFoldersFail = null;
    backupConfigured = was;
    appFolderData.delete(slug);
  }
});

test('restore-all: persistent folders come back before the app starts; without them it does not', async () => {
  for (const slug of ['drkeep', 'drlost', 'drnone']) {
    const body = { name: slug, slug, repoUrl: `acme/${slug}`, domain: `${slug}.example.com`, folders: ['/data'] };
    const c = await call('/api/apps', { method: 'POST', cookie: admin, body });
    assert.equal(c.status, 201, c.text);
    await waitApp(slug, admin, (j) => j.app.status === 'live');
  }
  const run = async (slug: string) => {
    const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    rdb
      .prepare(`UPDATE apps SET status = 'restoring', live_deployment_id = NULL, active_port = NULL WHERE slug = ?`)
      .run(slug);
    drMarker(rdb);
    rdb.close();
    return cli(['dr', 'apply'], 'AGE-SECRET-KEY-1DRTEST\n');
  };
  const kept = [{ path: '/data', bytes: 10, used: true }];
  try {
    appFolderData.set('drkeep', kept);
    const calls = agentCalls.length;
    const ok = await run('drkeep');
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, /app drkeep: persistent folders from _apps\/drkeep\/2026-12-20\/003000Z/);
    const mine = agentCalls.slice(calls);
    const [data, deploy] = ['/folders/restore', '/deploy'].map((x) => mine.indexOf(`POST /apps/drkeep${x}`));
    assert.ok(data >= 0 && deploy > data, mine.join('\n'));
    const j = (await call('/api/apps/drkeep', { cookie: admin })).json;
    assert.equal(j.app.status, 'live');
    assert.ok(!j.deployments.some((d: any) => /persistent folders/.test(d.error ?? '')), 'no failure left behind');

    appFolderData.set('drlost', kept);
    appFoldersFail = 'restore';
    const deploys = appDeploys.length;
    const lost = await run('drlost');
    assert.equal(lost.code, 1, lost.out);
    assert.match(lost.out, /app drlost: NOT STARTED, its persistent folders were not restored: .*damaged/);
    assert.match(lost.out, /apps 0\/1/);
    assert.equal(appDeploys.length, deploys, 'not started with empty folders');
    const l = (await call('/api/apps/drlost', { cookie: admin })).json;
    assert.equal(l.app.status, 'failed');
    assert.match(l.deployments[0].error, /damaged.*Folders page/);
    appFoldersFail = null;
    // Held: no deploy by itself, no backup of what is there now; restored, it is free again.
    const held = () => {
      const h = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
      const r = h.prepare(`SELECT folders_hold FROM apps WHERE slug = 'drlost'`).get() as { folders_hold: number };
      h.close();
      return r.folders_hold;
    };
    assert.equal(held(), 1);
    await call('/api/apps/drlost/env', { method: 'PUT', cookie: admin, body: { values: { A: '1' }, redeploy: true } });
    await waitApp('drlost', admin, (x) => x.deployments[0].status === 'cancelled');
    assert.equal(appDeploys.length, deploys, 'an automatic deploy does not start it');
    const source = '_apps/drlost/2026-12-20/003000Z';
    const fixed = await call('/api/apps/drlost/folders/restore', {
      method: 'POST',
      cookie: admin,
      body: { source, identity: 'AGE-SECRET-KEY-1DRTEST' },
    });
    assert.equal(fixed.status, 200, fixed.text);
    assert.equal(held(), 0);

    const none = await run('drnone');
    assert.equal(none.code, 1, none.out);
    assert.match(none.out, /app drnone: NOT STARTED, there is NO BACKUP of its persistent folders \(\/data\)/);
    await call('/api/apps/drnone/deploy', { method: 'POST', cookie: admin });
    await waitApp('drnone', admin, (x) => x.app.status === 'live'); // accepted by hand
  } finally {
    appFoldersFail = null;
    appFolderData.clear();
    for (const slug of ['drkeep', 'drlost', 'drnone'])
      await call(`/api/apps/${slug}`, { method: 'DELETE', cookie: admin, body: { confirm: slug } });
  }
});

test('restore-all --rehearsal: restored apps are held, not built or started', async () => {
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: admin,
        body: { name: 'DR held', slug: 'drheld', repoUrl: 'acme/web', domain: 'drheld.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('drheld', admin, (j) => j.app.status === 'live');
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb
    .prepare(
      `UPDATE apps SET status = 'restoring', live_deployment_id = NULL, active_port = NULL WHERE slug = 'drheld'`,
    )
    .run();
  rdb
    .prepare(`INSERT INTO kv (key, value) VALUES ('rehearsal', ?)`)
    .run(JSON.stringify({ since: new Date().toISOString() }));
  drMarker(rdb);
  try {
    const deploys = appDeploys.length;
    const r = await cli(['dr', 'apply'], 'AGE-SECRET-KEY-1DRTEST\n');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /app drheld: held \(rehearsal mode\)/);
    assert.match(r.out, /apps 0\/1 \(1 held until rehearsal mode is ended\)/);
    assert.equal(appDeploys.length, deploys, 'nothing was built');
    assert.equal((await call('/api/apps/drheld', { cookie: admin })).json.app.status, 'restoring');
  } finally {
    rdb.prepare(`DELETE FROM kv WHERE key = 'rehearsal'`).run();
    rdb.close();
    await call('/api/apps/drheld', { method: 'DELETE', cookie: admin, body: { confirm: 'drheld' } });
  }
});

test('restore-all --at: every service from its backup at or before that moment; apps from the commit that was live', async () => {
  const LIVE = 'c'.repeat(40);
  const GONE = 'd'.repeat(40);
  assert.equal(
    (await call('/api/services', { method: 'POST', cookie: member, body: { template: 'redis', slug: 'drat' } })).status,
    201,
  );
  await waitFor(async () => (await call('/api/services/drat', { cookie: member })).json.service?.status === 'running');
  for (const [slug, repoUrl] of [
    ['drapp', 'acme/drapp'],
    ['drgone', 'acme/gonecommit'],
  ]) {
    const c = await call('/api/apps', {
      method: 'POST',
      cookie: member,
      body: { name: slug, slug, repoUrl, domain: `${slug}.example.com` },
    });
    assert.equal(c.status, 201, c.text);
    await waitApp(slug, member, (j) => j.app.status === 'live');
  }
  // As in the restored registry: the live deployments' commits, everything "restoring".
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  for (const [slug, sha] of [
    ['drapp', LIVE],
    ['drgone', GONE],
  ])
    rdb
      .prepare(
        `UPDATE deployments SET commit_sha = ? WHERE status = 'live' AND app_id = (SELECT id FROM apps WHERE slug = ?)`,
      )
      .run(sha, slug);
  rdb.prepare(`UPDATE services SET status = 'restoring' WHERE slug = 'drat'`).run();
  rdb
    .prepare(
      `UPDATE apps SET status = 'restoring', active_port = NULL, live_deployment_id = NULL WHERE slug IN ('drapp', 'drgone')`,
    )
    .run();
  drMarker(rdb);
  rdb.close();
  serviceBackupTimes.set('drat', ['2026-12-11/003000Z', '2026-12-10/003000Z', '2026-12-09/003000Z']);
  const deploys = appDeploys.length;
  try {
    assert.equal((await cli(['dr', 'apply', '--at', 'nonsense'], 'AGE-SECRET-KEY-1DRTEST\n')).code, 1);
    const r = await cli(['dr', 'apply', '--at', '2026-12-10/003012Z'], 'AGE-SECRET-KEY-1DRTEST\n');
    // drgone's live commit is gone, and its branch is newer than --at: not built.
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /point in time: 2026-12-10\/003012Z/);
    assert.match(r.out, /service drat: ok from _services\/drat\/2026-12-10\/003000Z/, 'not the newer one of the 11th');
    const mine = appDeploys.slice(deploys);
    const drapp = mine.filter((d) => d.repoUrl.endsWith('/drapp'));
    assert.equal(drapp.length, 1);
    assert.equal((drapp[0] as any).commit, LIVE);
    assert.match((drapp[0] as any).notes[0], /disaster recovery: building the commit that was live/);
    assert.match(r.out, /app drapp: live \(commit cccccccccccc\)/);
    // The live commit is gone from the repository: with --at the branch (newer
    // than that moment) is not built in its place, and the log says so.
    const gone = mine.filter((d) => d.repoUrl.includes('gonecommit'));
    assert.deepEqual(
      gone.map((d) => (d as any).commit),
      [GONE],
    );
    assert.match(
      r.out,
      /app drgone: the live commit dddddddddddd is gone from the repository; not building main \(newer than 2026-12-10\/003012Z\)/,
    );
    // The cutoff stays for a joined server rebuilt later.
    const kv = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    const cut = JSON.parse((kv.prepare(`SELECT value FROM kv WHERE key = 'restore_all_cutoff'`).get() as any).value);
    kv.close();
    assert.equal(cut.at, '2026-12-10/003012Z');
    assert.match(cut.applied, /^\d{4}-\d{2}-\d{2}\/\d{6}Z$/);
  } finally {
    serviceBackupTimes.clear();
    const kv = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    kv.prepare(`DELETE FROM kv WHERE key = 'restore_all_cutoff'`).run();
    kv.close();
    await call('/api/services/drat', { method: 'DELETE', cookie: member, body: { confirm: 'drat' } });
    await waitFor(() => !fakeServices.has('drat'));
    for (const slug of ['drapp', 'drgone'])
      await call(`/api/apps/${slug}`, { method: 'DELETE', cookie: member, body: { confirm: slug } });
  }
});

test('github: connect via manifest, private repo app, signed push deploys', async () => {
  assert.equal((await call('/api/github/status', { cookie: member })).json.connected, false);
  assert.equal(
    (await call('/api/github/manifest', { method: 'POST', cookie: member, body: {} })).status,
    403,
    'admins only',
  );
  const m = (await call('/api/github/manifest', { method: 'POST', cookie: admin, body: {} })).json;
  assert.match(m.action, /^https:\/\/github\.com\/settings\/apps\/new\?state=[0-9a-f]{32}$/);
  const manifest = JSON.parse(m.manifest);
  assert.equal(manifest.hook_attributes.url, `${PANEL}/api/github/webhook`);
  assert.deepEqual(manifest.default_events, ['push', 'check_run', 'check_suite', 'status']);
  assert.deepEqual(manifest.default_permissions, {
    contents: 'read',
    metadata: 'read',
    checks: 'read',
    statuses: 'read',
  });
  const state = m.action.split('state=')[1];
  assert.match(
    (await call(`/api/github/manifest/callback?code=goodcode123&state=wrong`, { cookie: admin })).location,
    /github_error/,
  );
  // Old state was consumed? No: a wrong state must not consume it.
  const cb = await call(`/api/github/manifest/callback?code=goodcode123&state=${state}`, { cookie: admin });
  assert.equal(cb.location, 'https://github.com/apps/hangar-test/installations/new');
  const st = (await call('/api/github/status', { cookie: member })).json;
  assert.equal(st.connected, true);
  assert.equal(JSON.stringify(st).includes('BEGIN'), false, 'private key never leaves the server');
  assert.equal(JSON.stringify(st).includes('whsec'), false, 'webhook secret never leaves the server');
  // Members (M6): the App's repos only where their own apps already use them; none here.
  assert.deepEqual((await call('/api/github/repos', { cookie: member })).json.repos, []);
  assert.equal(
    (await call('/api/github/branches?installation=77&repo=example-org/private-site', { cookie: member })).status,
    403,
  );
  const mc = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: {
      name: 'Mine',
      slug: 'privm',
      repoUrl: 'https://github.com/example-org/private-site',
      domain: 'privm.example.com',
    },
  });
  assert.equal(mc.status, 201, mc.text);
  await waitApp('privm', member, (j) => j.deployments[0]?.status === 'live' || j.deployments[0]?.status === 'failed');
  assert.equal((appDeploys.at(-1) as any).gitToken, undefined, 'no installation token for a member');
  const mpayload = JSON.stringify({
    ref: 'refs/heads/main',
    repository: { full_name: 'example-org/private-site' },
    installation: { id: 77 },
  });
  await fetch(`http://127.0.0.1:${CORE_PORT}/api/github/webhook`, {
    method: 'POST',
    headers: {
      'x-forwarded-host': 'panel.example.com',
      'x-github-event': 'push',
      'x-hub-signature-256': `sha256=${crypto.createHmac('sha256', 'whsec-test').update(mpayload).digest('hex')}`,
      'content-type': 'application/json',
    },
    body: mpayload,
  });
  await waitApp(
    'privm',
    member,
    (j) => j.deployments.length >= 2 && ['live', 'failed'].includes(j.deployments[0].status),
  );
  assert.equal((appDeploys.at(-1) as any).gitToken, undefined, 'a push does not hand the installation to a member app');
  await call('/api/apps/privm', {
    method: 'PATCH',
    cookie: member,
    body: { name: 'Mine 2', repoUrl: 'https://github.com/example-org/private-site' },
  });
  await call('/api/apps/privm/deploy', { method: 'POST', cookie: member });
  await waitApp(
    'privm',
    member,
    (j) => j.deployments.length >= 3 && ['live', 'failed'].includes(j.deployments[0].status),
  );
  assert.equal((appDeploys.at(-1) as any).gitToken, undefined, 'nor a settings change');
  // A deploy still running refuses the delete (409); retry until it is gone (slow CI runners).
  await waitFor(
    async () =>
      (await call('/api/apps/privm', { method: 'DELETE', cookie: member, body: { confirm: 'privm' } })).status === 200,
    30_000,
  );

  const repos = (await call('/api/github/repos', { cookie: admin })).json.repos;
  assert.deepEqual(
    repos.map((r: { fullName: string }) => r.fullName),
    ['example-org/private-site'],
  );
  assert.deepEqual(
    (await call('/api/github/branches?installation=77&repo=example-org/private-site', { cookie: admin })).json.branches,
    ['main', 'dev'],
  );

  const c = await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: {
      name: 'Private',
      slug: 'priv',
      repoUrl: 'https://github.com/example-org/private-site',
      domain: 'priv.example.com',
    },
  });
  assert.equal(c.status, 201, c.text);
  await waitApp('priv', admin, (j) => j.app.status === 'live' && j.deployments[0].status === 'live');
  const firstDeploy = appDeploys.at(-1) as any;
  assert.equal(firstDeploy.gitToken, 'ghs_testtoken', 'installation token passed to the agent');

  const payload = JSON.stringify({
    ref: 'refs/heads/main',
    repository: { full_name: 'example-org/private-site' },
    installation: { id: 77 },
  });
  const sig = `sha256=${crypto.createHmac('sha256', 'whsec-test').update(payload).digest('hex')}`;
  const hook = async (signature: string, ev = 'push', bodyText = payload) =>
    fetch(`http://127.0.0.1:${CORE_PORT}/api/github/webhook`, {
      method: 'POST',
      headers: {
        'x-forwarded-host': 'panel.example.com',
        'x-github-event': ev,
        'x-hub-signature-256': signature,
        'content-type': 'application/json',
      },
      body: bodyText,
    });
  assert.equal((await hook('sha256=deadbeef')).status, 401);
  const before = appDeploys.length;
  const ok = await hook(sig);
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).deployed, ['priv']);
  await waitApp(
    'priv',
    admin,
    (j) => j.deployments.length >= 2 && j.deployments[0].trigger === 'push' && j.deployments[0].status === 'live',
  );
  assert.equal(appDeploys.length, before + 1);
  // An app disaster recovery has not brought back yet: a push does not
  // deploy it (restore-all does, once its project and services are back).
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb.prepare(`UPDATE apps SET status = 'restoring' WHERE slug = 'priv'`).run();
  rdb.close();
  assert.equal((await hook(sig)).status, 200);
  const held = await waitApp('priv', admin, (j) => j.deployments[0].status === 'cancelled');
  assert.match(held.deployments[0].error, /disaster recovery has not brought this app back yet/);
  assert.equal(held.app.status, 'restoring', 'still held');
  assert.equal(appDeploys.length, before + 1);
  const rdb2 = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb2.prepare(`UPDATE apps SET status = 'live' WHERE slug = 'priv'`).run();
  rdb2.close();
  // Other branches do not deploy.
  const devPayload = JSON.stringify({ ref: 'refs/heads/dev', repository: { full_name: 'example-org/private-site' } });
  const devSig = `sha256=${crypto.createHmac('sha256', 'whsec-test').update(devPayload).digest('hex')}`;
  assert.deepEqual((await (await hook(devSig, 'push', devPayload)).json()).deployed, []);

  // Watch paths (a monorepo): a push deploys only the apps with a changed file under theirs.
  const pc = await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: {
      name: 'Private API',
      slug: 'privapi',
      repoUrl: 'https://github.com/example-org/private-site',
      domain: 'privapi.example.com',
      rootDir: 'backend',
    },
  });
  assert.equal(pc.status, 201, pc.text);
  await waitApp('privapi', admin, (j) => j.app.status === 'live');
  assert.deepEqual(pc.json.app.effectiveWatchPaths, ['backend'], 'default: the root folder');
  for (const watchPaths of [
    ['../x'],
    ['a/../b'],
    ['x'.repeat(201)],
    Array.from({ length: 21 }, (_, i) => `d${i}`),
    'not;ok',
  ])
    assert.equal(
      (await call('/api/apps/priv', { method: 'PATCH', cookie: admin, body: { watchPaths } })).status,
      400,
      JSON.stringify(watchPaths).slice(0, 40),
    );
  const wp = await call('/api/apps/priv', {
    method: 'PATCH',
    cookie: admin,
    body: { watchPaths: '/website/, packages/shared' },
  });
  assert.equal(wp.status, 200, wp.text);
  assert.deepEqual(wp.json.app.watchPaths, ['website', 'packages/shared']);
  const push = async (commits: unknown) => {
    const body = JSON.stringify({
      ref: 'refs/heads/main',
      repository: { full_name: 'example-org/private-site' },
      ...(commits === undefined ? {} : { commits }),
    });
    const r = await (
      await hook(`sha256=${crypto.createHmac('sha256', 'whsec-test').update(body).digest('hex')}`, 'push', body)
    ).json();
    for (const x of r.deployed)
      await waitApp(x, admin, (j) => j.deployments[0].status === 'live' || j.deployments[0].status === 'failed');
    return r;
  };
  assert.deepEqual(await push([{ added: [], modified: ['backend/src/index.ts'], removed: [] }]), {
    deployed: ['privapi'],
    skipped: ['priv'],
  });
  assert.deepEqual(
    await push([
      { added: ['website/index.html'], modified: [], removed: [] },
      { added: [], modified: [], removed: ['backend2/x'] },
    ]),
    { deployed: ['priv'], skipped: ['privapi'] },
  );
  assert.deepEqual(await push([{ added: [], modified: ['packages/shared/a.ts'], removed: [] }]), {
    deployed: ['priv'],
    skipped: ['privapi'],
  });
  assert.deepEqual(await push([{ added: [], modified: ['README.md'], removed: [] }]), {
    deployed: [],
    skipped: ['priv', 'privapi'],
  });
  // Unknown file lists (force-push without commits, a commit without lists): everything deploys.
  assert.deepEqual((await push([])).deployed, ['priv', 'privapi']);
  assert.deepEqual((await push([{ id: 'x' }])).deployed, ['priv', 'privapi']);
  // Manual deploys always build.
  assert.equal((await call('/api/apps/privapi/deploy', { method: 'POST', cookie: admin })).status, 202);
  await waitApp('privapi', admin, (j) => j.deployments[0].status === 'live' && j.deployments[0].trigger === 'manual');
  const mtok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'watch' } })).json.token;
  const viaMcp = JSON.parse(
    (
      await mcp(mtok, 'tools/call', {
        name: 'app_update',
        arguments: { app: 'privapi', watch_paths: ['backend', 'shared'] },
      })
    ).json.result.content[0].text,
  );
  assert.deepEqual(viaMcp.watch_paths, ['backend', 'shared']);
  for (const t of (await call('/api/mcp/tokens', { cookie: admin })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: admin });
  await call('/api/apps/privapi', { method: 'DELETE', cookie: admin, body: { confirm: 'privapi' } });
  await call('/api/apps/priv', { method: 'DELETE', cookie: admin, body: { confirm: 'priv' } });
});

test("github: deploy only after the commit's checks pass", async () => {
  const sha = (n: number) => n.toString(16).padStart(4, '0').padEnd(40, 'c');
  const hook = async (ev: string, payload: unknown) => {
    const body = JSON.stringify(payload);
    const r = await fetch(`http://127.0.0.1:${CORE_PORT}/api/github/webhook`, {
      method: 'POST',
      headers: {
        'x-forwarded-host': 'panel.example.com',
        'x-github-event': ev,
        'x-hub-signature-256': `sha256=${crypto.createHmac('sha256', 'whsec-test').update(body).digest('hex')}`,
        'content-type': 'application/json',
      },
      body,
    });
    return { status: r.status, json: await r.json() };
  };
  const repository = { full_name: 'example-org/private-site' };
  const push = async (s: string, message = 'change') =>
    (
      await hook('push', {
        ref: 'refs/heads/main',
        after: s,
        head_commit: { message },
        repository,
        installation: { id: 77 },
      })
    ).json;
  const actions = { id: 15368, slug: 'github-actions', name: 'GitHub Actions' };
  const run = (name: string, status: string, conclusion: string | null = null, app: unknown = actions) => ({
    name,
    status,
    conclusion,
    app,
    html_url: `https://github.com/x/${name}`,
  });
  const waitFor = async (pred: (j: any) => boolean, ms = 5000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      const j = (await call('/api/apps/gated', { cookie: admin })).json;
      if (pred(j)) return j;
    }
    throw new Error(
      `not reached: ${JSON.stringify((await call('/api/apps/gated', { cookie: admin })).json.deployments.slice(0, 3)).slice(0, 900)}`,
    );
  };
  const dep = (j: any, commit: string) => j.deployments.find((d: any) => d.checks?.sha === commit);

  // Permissions: the panel says what the GitHub App and its installation lack.
  let st = (await call('/api/github/status', { cookie: member })).json;
  assert.deepEqual(st.checks, {
    app: false,
    events: false,
    installations: ['example-org'],
    settingsUrl: 'https://github.com/settings/apps/hangar-test/permissions',
  });
  ghAppPerms = { ...ghAppPerms, checks: 'read', statuses: 'read' };
  ghInstallPerms = { ...ghInstallPerms, checks: 'read', statuses: 'read' };
  st = (await call('/api/github/status', { cookie: member })).json;
  assert.deepEqual([st.checks.app, st.checks.events, st.checks.installations], [true, true, []]);

  // The setting; the first deploy (create) ignores it.
  for (const requiredChecks of [
    ['x'.repeat(201)],
    Array.from({ length: 21 }, (_, i) => `c${i}`),
    ['bad\u0001name'],
    '[oops',
  ]) {
    const r = await call('/api/apps', {
      method: 'POST',
      cookie: admin,
      body: {
        name: 'G',
        slug: 'gated-bad',
        repoUrl: 'https://github.com/example-org/private-site',
        domain: 'gb.example.com',
        requiredChecks,
      },
    });
    assert.equal(r.status, 400, JSON.stringify(requiredChecks).slice(0, 30));
    assert.match(r.json.code, /^APP_REQUIRED_CHECK/);
  }
  const c = await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: {
      name: 'Gated',
      slug: 'gated',
      repoUrl: 'https://github.com/example-org/private-site',
      domain: 'gated.example.com',
      deployAfterChecks: true,
    },
  });
  assert.equal(c.status, 201, c.text);
  assert.equal(c.json.app.deployAfterChecks, true);
  assert.deepEqual(c.json.app.requiredChecks, []);
  await waitFor((j) => j.app.status === 'live' && j.deployments[0].status === 'live');
  const liveId = () =>
    (call('/api/apps/gated', { cookie: admin }) as Promise<any>).then((r) => r.json.app.liveDeploymentId);

  // 1. Pass: the push waits while CI runs, then deploys exactly that commit.
  const s1 = sha(1);
  ghChecks.set(s1, {
    runs: [run('test', 'in_progress')],
    suites: [{ status: 'in_progress', app: actions, latest_check_runs_count: 1 }],
  });
  const n1 = appDeploys.length;
  assert.deepEqual(await push(s1, 'feat: one\n\nbody'), { deployed: [], skipped: [], waiting: ['gated'] });
  let j = await waitFor((x) => dep(x, s1)?.checks.checkedAt && dep(x, s1).checks.items.length === 1);
  assert.equal(dep(j, s1).status, 'waiting');
  assert.equal(dep(j, s1).commit_message, 'feat: one');
  assert.deepEqual(
    dep(j, s1).checks.items.map((x: any) => [x.name, x.kind, x.state]),
    [['test', 'check', 'pending']],
  );
  // The job passed, but its suite still runs (a job that needs it has no check run yet).
  ghChecks.set(s1, {
    runs: [run('test', 'completed', 'success')],
    suites: [{ status: 'in_progress', app: actions, latest_check_runs_count: 1 }],
  });
  assert.deepEqual(
    (await hook('check_run', { action: 'completed', check_run: { head_sha: s1, app: actions }, repository })).json,
    { checking: ['gated'] },
  );
  j = await waitFor((x) => dep(x, s1).checks.items[0]?.state === 'success');
  assert.equal(dep(j, s1).status, 'waiting');
  assert.deepEqual(dep(j, s1).checks.busySuites, ['GitHub Actions']);
  const own = { id: 123, slug: 'hangar-test', name: 'Hangar test' };
  // Events, while the commit still waits: the poll may finish it as soon as GitHub says so.
  assert.deepEqual(
    (await hook('check_run', { action: 'created', check_run: { head_sha: s1, app: own }, repository })).json,
    { ignored: true },
  );
  assert.deepEqual((await hook('status', { sha: s1, context: 'hangar/deploy', state: 'pending', repository })).json, {
    ignored: true,
  });
  assert.deepEqual(
    (await hook('check_suite', { action: 'completed', check_suite: { head_sha: s1, app: actions }, repository })).json,
    { checking: ['gated'] },
  );
  // Hangar's own check run, suite and commit status are never waited on; a queued suite without runs is ignored.
  ghChecks.set(s1, {
    runs: [run('test', 'completed', 'success'), run('Hangar', 'in_progress', null, own)],
    statuses: [{ context: 'hangar/deploy', state: 'pending' }],
    suites: [
      { status: 'completed', conclusion: 'success', app: actions, latest_check_runs_count: 1 },
      { status: 'in_progress', app: own, latest_check_runs_count: 1 },
      { status: 'queued', app: { id: 9, name: 'Other CI' }, latest_check_runs_count: 0 },
    ],
  });
  j = await waitFor((x) => dep(x, s1).status === 'live');
  assert.equal(appDeploys.length, n1 + 1);
  assert.equal((appDeploys.at(-1) as any).commit, s1, 'the commit that passed is built');
  assert.match((appDeploys.at(-1) as any).notes[0], /^GitHub checks passed: test$/);
  const firstGated = dep(j, s1).id;

  // 2. Fail: a failed job or commit status skips the deploy; nothing changes on the server.
  const s2 = sha(2);
  ghChecks.set(s2, { runs: [run('lint', 'completed', 'success'), run('test', 'completed', 'failure')] });
  assert.deepEqual((await push(s2)).waiting, ['gated']);
  j = await waitFor((x) => dep(x, s2)?.status === 'skipped');
  assert.equal(dep(j, s2).error, 'GitHub checks failed: test');
  const s2b = sha(0x2b);
  ghChecks.set(s2b, { runs: [run('build', 'completed', 'cancelled')] });
  await push(s2b);
  j = await waitFor((x) => dep(x, s2b)?.status === 'skipped');
  assert.equal(dep(j, s2b).error, 'GitHub checks failed: build');
  const s2c = sha(0x2c);
  ghChecks.set(s2c, { statuses: [{ context: 'ci/circleci', state: 'pending' }] });
  await push(s2c);
  await waitFor((x) => dep(x, s2c)?.checks.items[0]?.state === 'pending');
  assert.deepEqual((await hook('status', { sha: s2c, context: 'ci/circleci', state: 'error', repository })).json, {
    checking: ['gated'],
  });
  ghChecks.set(s2c, { statuses: [{ context: 'ci/circleci', state: 'error' }] });
  j = await waitFor((x) => dep(x, s2c)?.status === 'skipped');
  assert.equal(dep(j, s2c).error, 'GitHub checks failed: ci/circleci');
  assert.equal(appDeploys.length, n1 + 1, 'no build for skipped commits');
  assert.equal(await liveId(), firstGated);

  // 3. Superseded: a newer push replaces the waiting one; only the latest commit deploys.
  const [s3, s4] = [sha(3), sha(4)];
  ghChecks.set(s3, { runs: [run('test', 'in_progress')] });
  ghChecks.set(s4, { runs: [run('test', 'in_progress')] });
  await push(s3);
  await waitFor((x) => dep(x, s3)?.status === 'waiting');
  await push(s4);
  j = await waitFor((x) => dep(x, s3)?.status === 'cancelled' && dep(x, s4)?.status === 'waiting');
  assert.match(dep(j, s3).error, /Replaced by a newer push \(0004ccc\)/);
  ghChecks.set(s3, { runs: [run('test', 'completed', 'success')] });
  ghChecks.set(s4, { runs: [run('test', 'completed', 'success')] });
  await hook('check_run', { action: 'completed', check_run: { head_sha: s3, app: actions }, repository });
  await waitFor((x) => dep(x, s4)?.status === 'live');
  assert.equal(appDeploys.length, n1 + 2);
  assert.equal((appDeploys.at(-1) as any).commit, s4);

  // 4. Required checks: only the named ones (matrix variants too); others are ignored.
  const upd = await call('/api/apps/gated', {
    method: 'PATCH',
    cookie: admin,
    body: { requiredChecks: 'test, Deploy Preview' },
  });
  assert.equal(upd.status, 200, upd.text);
  assert.deepEqual(upd.json.app.requiredChecks, ['test', 'Deploy Preview']);
  const s5 = sha(5);
  ghChecks.set(s5, {
    runs: [
      run('test (18)', 'completed', 'success'),
      run('test (20)', 'in_progress'),
      run('lint', 'completed', 'failure'),
    ],
    statuses: [{ context: 'Deploy Preview', state: 'success' }],
  });
  await push(s5);
  j = await waitFor((x) => dep(x, s5)?.checks.checkedAt);
  assert.equal(dep(j, s5).status, 'waiting', 'a failed check that is not required does not matter');
  ghChecks.set(s5, {
    runs: [
      run('test (18)', 'completed', 'success'),
      run('test (20)', 'completed', 'success'),
      run('lint', 'completed', 'failure'),
    ],
    statuses: [{ context: 'Deploy Preview', state: 'success' }],
  });
  await waitFor((x) => dep(x, s5)?.status === 'live'); // the poll sees it
  assert.equal((appDeploys.at(-1) as any).commit, s5);
  assert.match(
    (appDeploys.at(-1) as any).notes[0],
    /^Required GitHub checks passed: test \(18\), test \(20\), Deploy Preview$/,
  );

  // 5. No checks at all: deploys after the grace period and says so in the build log.
  await call('/api/apps/gated', { method: 'PATCH', cookie: admin, body: { requiredChecks: [] } });
  const s6 = sha(6);
  const t6 = Date.now();
  await push(s6);
  await waitFor((x) => dep(x, s6)?.status === 'live');
  assert.ok(Date.now() - t6 >= 1400, 'waited for the grace period');
  assert.match(
    (appDeploys.at(-1) as any).notes[0],
    /^The commit has no GitHub checks; waited 2 seconds, deploying anyway\.$/,
  );

  // 6. A manual deploy ignores the setting and cancels the wait.
  const s7 = sha(7);
  ghChecks.set(s7, { runs: [run('test', 'queued')] });
  await push(s7);
  await waitFor((x) => dep(x, s7)?.status === 'waiting');
  const n7 = appDeploys.length;
  assert.equal((await call('/api/apps/gated/deploy', { method: 'POST', cookie: admin })).status, 202);
  j = await waitFor((x) => x.deployments[0].trigger === 'manual' && x.deployments[0].status === 'live');
  assert.equal(dep(j, s7).status, 'cancelled');
  assert.match(dep(j, s7).error, /A manual deploy was started/);
  assert.equal(appDeploys.length, n7 + 1);
  assert.equal((appDeploys.at(-1) as any).commit, undefined, 'a manual deploy builds the branch');

  // 7. Timeout: a required check that never comes.
  await call('/api/apps/gated', { method: 'PATCH', cookie: admin, body: { requiredChecks: ['e2e'] } });
  const s8 = sha(8);
  ghChecks.set(s8, { runs: [run('test', 'completed', 'success')] });
  await push(s8);
  j = await waitFor((x) => dep(x, s8)?.status === 'skipped', 9000);
  assert.match(
    dep(j, s8).error,
    /^The GitHub checks did not finish within 6 seconds\. Expected GitHub checks have not arrived: e2e$/,
  );

  // 8. The installation cannot read checks (permissions not accepted): skipped with the reason.
  const s9 = sha(9);
  ghForbidden.add(s9);
  await push(s9);
  j = await waitFor((x) => dep(x, s9)?.status === 'skipped');
  assert.match(
    dep(j, s9).error,
    /Could not read the GitHub checks: GitHub 403: Resource not accessible by integration.*"Checks" and "Commit statuses"/,
  );

  // MCP: the setting and a deployment's checks.
  const mtok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'checks' } })).json.token;
  const tool = async (name: string, args: unknown) =>
    JSON.parse((await mcp(mtok, 'tools/call', { name, arguments: args })).json.result.content[0].text);
  const info = await tool('app_update', { app: 'gated', required_checks: ['test'] });
  assert.equal(info.deploy_after_checks, true);
  assert.deepEqual(info.required_checks, ['test']);
  const s10 = sha(10);
  ghChecks.set(s10, { runs: [run('test', 'in_progress')] });
  await push(s10);
  await waitFor((x) => dep(x, s10)?.checks.checkedAt);
  const gd = await tool('app_get_deployment', { app: 'gated' });
  assert.equal(gd.status, 'waiting');
  assert.equal(gd.build_log, null);
  assert.deepEqual(gd.github_checks.required, ['test']);
  assert.deepEqual(gd.github_checks.checks, [
    { name: 'test', type: 'check_run', state: 'pending', detail: 'in_progress' },
  ]);
  assert.match(gd.next, /Waiting for the commit's GitHub checks/);
  const sk = await tool('app_get_deployment', { app: 'gated', deployment_id: dep(j, s9).id, log_bytes: 100 });
  assert.equal(sk.status, 'skipped');
  // Turning the setting off releases the waiting push.
  assert.equal((await tool('app_update', { app: 'gated', deploy_after_checks: false })).deploy_after_checks, false);
  await waitFor((x) => dep(x, s10)?.status === 'live');
  assert.equal((appDeploys.at(-1) as any).commit, s10);
  assert.match((appDeploys.at(-1) as any).notes[0], /Waiting for GitHub checks was turned off/);
  // Off: pushes deploy at once again.
  assert.deepEqual(await push(sha(11)), { deployed: ['gated'], skipped: [] });
  await waitFor((x) => x.deployments[0].status === 'live');

  for (const t of (await call('/api/mcp/tokens', { cookie: admin })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: admin });
  await call('/api/apps/gated', { method: 'DELETE', cookie: admin, body: { confirm: 'gated' } });
});

test('overview and notification channels', async () => {
  assert.equal((await call('/api/overview', { cookie: member })).status, 403);
  const o = (await call('/api/overview', { cookie: admin })).json;
  assert.equal(o.host.cpus, 8);
  assert.equal(o.groups[0].label, 'other-stack');
  assert.ok(Array.isArray(o.history));

  // The settings from before channels came over with the same events.
  assert.equal((await call('/api/notifications', { cookie: member })).status, 403);
  let pub = (await call('/api/notifications', { cookie: admin })).json;
  const legacyTg = pub.channels.find((c: any) => c.type === 'telegram');
  const legacyWh = pub.channels.find((c: any) => c.type === 'webhook');
  assert.equal(pub.channels.length, 2);
  assert.equal(legacyTg.linked, true);
  assert.equal(legacyTg.enabled, true);
  assert.equal(legacyTg.target, 'Ada · @hangar_test_bot');
  assert.ok(legacyTg.events.includes('deploy_ok'), 'switched on before');
  assert.ok(!legacyTg.events.includes('quota'), 'switched off before');
  assert.ok(legacyTg.events.includes('servers') && legacyTg.events.includes('weekly_report'), 'defaults');
  assert.deepEqual(legacyWh.events, legacyTg.events);
  assert.equal(legacyWh.target, `127.0.0.1:${GITHUB_PORT}`);
  const TOKEN = '123456:ABCdefGHIjklMNOpqrSTUvwxYZ0123456789';
  assert.equal(JSON.stringify(pub).includes('ABCdef'), false, 'bot token never goes back to the browser');
  assert.equal(JSON.stringify(pub).includes('/hooks/legacy'), false, 'webhook URL never goes back to the browser');
  assert.deepEqual(pub.groups, ['server', 'deploy', 'backup', 'security', 'update', 'report']);
  assert.equal(pub.events.find((e: any) => e.key === 'weekly_report').group, 'report');
  assert.equal(pub.smtp.configured, false);
  // The migrated webhook still works (saved before the address rules: used as it was).
  const t1 = await call(`/api/notifications/channels/${legacyWh.id}/test`, { method: 'POST', cookie: admin });
  assert.equal(t1.status, 200, t1.text);
  const legacyHook = hookCalls.findLast((h) => h.path === '/hooks/legacy')!;
  assert.equal(legacyHook.body.source, 'hangar');
  assert.match(legacyHook.body.text, /Test message/);
  assert.ok(t1.json.channel.lastOkAt);

  // Telegram: the bot, then the chat, then the channel (the old chat goes).
  assert.equal(
    (await call(`/api/notifications/channels/${legacyTg.id}`, { method: 'DELETE', cookie: admin })).status,
    200,
  );
  assert.equal(
    (await call('/api/notifications/telegram/bot', { method: 'POST', cookie: admin, body: { token: 'not-a-token' } }))
      .status,
    400,
  );
  assert.equal(
    (await call('/api/notifications/telegram/bot', { method: 'POST', cookie: admin, body: { token: TOKEN } })).json
      .botName,
    'hangar_test_bot',
  );
  const link = await call('/api/notifications/telegram/link', {
    method: 'POST',
    cookie: admin,
    body: { token: TOKEN },
  });
  assert.deepEqual(link.json, { chatId: '4242', chatName: 'Ada', botName: 'hangar_test_bot' });
  assert.match(tgMessages.at(-1)!.text, /will come to this chat/);
  assert.equal(
    (
      await call('/api/notifications/channels', {
        method: 'POST',
        cookie: admin,
        body: { type: 'telegram', config: { token: TOKEN } },
      })
    ).status,
    400,
    'no chat yet',
  );
  const tgc = await call('/api/notifications/channels', {
    method: 'POST',
    cookie: admin,
    body: { type: 'telegram', name: 'Ops', config: { token: TOKEN, chatId: '4242', chatName: 'Ada' }, events: 'all' },
  });
  assert.equal(tgc.status, 200, tgc.text);
  const tg = tgc.json.channel;
  assert.equal(tg.target, 'Ada · @hangar_test_bot');
  assert.equal(tg.events, 'all');
  assert.equal(
    (await call(`/api/notifications/channels/${tg.id}/test`, { method: 'POST', cookie: admin })).status,
    200,
  );
  assert.match(tgMessages.at(-1)!.text, /Test message/);
  // A second chat with the same bot.
  const tg2 = await call('/api/notifications/channels', {
    method: 'POST',
    cookie: admin,
    body: {
      type: 'telegram',
      name: 'Grup',
      config: { botFrom: tg.id, chatId: '-1001', chatName: 'Team' },
      events: ['quota'],
    },
  });
  assert.equal(tg2.status, 200, tg2.text);
  assert.equal(tg2.json.channel.botName, 'hangar_test_bot');

  // Validation: addresses, formats, events.
  const add = (body: object) => call('/api/notifications/channels', { method: 'POST', cookie: admin, body });
  const H = `http://127.0.0.1:${GITHUB_PORT}/hooks`;
  for (const [body, re] of [
    [{ type: 'discord', config: { url: 'https://discord.com/not-a-webhook' } }, 'NOTIFY_DISCORD_URL_FORMAT'],
    [{ type: 'discord', config: { url: 'http://discord.com/api/webhooks/1/abc' } }, 'NOTIFY_URL_HTTPS_REQUIRED'],
    [{ type: 'slack', config: { url: 'https://example.com/hook' } }, 'NOTIFY_SLACK_URL_FORMAT'],
    [{ type: 'webhook', config: { url: 'https://10.0.0.5/hook' } }, 'NOTIFY_URL_LOCAL_BLOCKED'],
    [{ type: 'webhook', config: { url: 'https://localhost:8080/hook' } }, 'NOTIFY_URL_LOCAL_BLOCKED'],
    [{ type: 'webhook', config: { url: 'https://169.254.169.254/latest/meta-data' } }, 'NOTIFY_URL_LOCAL_BLOCKED'],
    [{ type: 'webhook', config: { url: 'http://192.168.1.2/hook' } }, 'NOTIFY_URL_HTTPS_REQUIRED'],
    [{ type: 'webhook', config: { url: `${H}/x`, secret: 'short' } }, 'NOTIFY_WEBHOOK_SECRET_INVALID'],
    [{ type: 'ntfy', config: { topic: 'bad topic!' } }, 'NOTIFY_NTFY_TOPIC_INVALID'],
    [{ type: 'email', config: { to: 'not-an-address' } }, 'NOTIFY_EMAIL_INVALID'],
    [{ type: 'email', config: { to: [] } }, 'NOTIFY_EMAIL_NO_RECIPIENT'],
    [{ type: 'pager', config: {} }, 'NOTIFY_CHANNEL_TYPE_INVALID'],
    [{ type: 'webhook', config: { url: `${H}/x` }, events: ['nope'] }, 'NOTIFY_EVENT_UNKNOWN'],
  ] as const) {
    const r = await add(body);
    assert.equal(r.status, 400, `${JSON.stringify(body)}: ${r.text}`);
    assert.equal(r.json.code, re, JSON.stringify(body));
  }

  // One channel of each kind (the fakes run locally, allowed for the tests).
  const made: Record<string, any> = {};
  for (const [k, body] of Object.entries({
    discord: {
      type: 'discord',
      name: '#alerts',
      config: { url: `${H}/discord/api/webhooks/123456789/tok-en` },
      events: ['deploy_failed', 'servers'],
    },
    slack: {
      type: 'slack',
      name: 'Slack',
      config: { url: `${H}/slack/services/T1/B2/xyz` },
      events: ['deploy_failed'],
    },
    ntfy: {
      type: 'ntfy',
      name: 'Telefon',
      config: { server: `${H}/ntfy`, topic: 'hangar-ops', token: 'tk_secret' },
      events: ['deploy_failed'],
    },
    hook: {
      type: 'webhook',
      name: 'n8n',
      config: { url: `${H}/signed`, secret: 'a-long-signing-secret' },
      events: ['deploy_failed'],
    },
    broken: { type: 'webhook', name: 'Broken hook', config: { url: `${H}/broken` }, events: ['deploy_failed'] },
    slow: { type: 'webhook', name: 'Slow hook', config: { url: `${H}/slow` }, events: ['deploy_failed'] },
    quotaOnly: { type: 'webhook', name: 'Quota', config: { url: `${H}/quota-only` }, events: ['quota'] },
    email: {
      type: 'email',
      name: 'Team',
      config: { to: 'ops@example.com, Dev@Example.com', admins: true },
      events: ['deploy_failed'],
    },
  })) {
    const r = await add(body);
    assert.equal(r.status, 200, `${k}: ${r.text}`);
    made[k] = r.json.channel;
  }
  assert.equal(made.discord.target, `127.0.0.1:${GITHUB_PORT} · webhook …6789`);
  assert.equal(made.ntfy.target, `hangar-ops · 127.0.0.1:${GITHUB_PORT}/hooks/ntfy`);
  assert.equal(made.ntfy.hasToken, true);
  assert.equal(made.hook.signed, true);
  assert.deepEqual(made.email.to, ['ops@example.com', 'dev@example.com']);
  assert.equal(made.email.target, 'Admins, ops@example.com, dev@example.com');
  pub = (await call('/api/notifications', { cookie: admin })).json;
  assert.ok(
    !pub.defaults.telegram.includes('weekly_report'),
    'the weekly report defaults to e-mail when there is an e-mail channel',
  );
  assert.ok(pub.defaults.email.includes('weekly_report'));
  for (const s of ['tok-en', 'tk_secret', 'a-long-signing-secret', '/hooks/signed'])
    assert.equal(JSON.stringify(pub).includes(s), false, s);
  // Test before saving: the form's values; the stored secrets of the channel being edited fill the gaps.
  const draft = await call('/api/notifications/test', {
    method: 'POST',
    cookie: admin,
    body: { type: 'slack', name: 'Taslak', config: { url: `${H}/slack/services/T1/B2/draft` } },
  });
  assert.equal(draft.status, 200, draft.text);
  assert.equal(hookCalls.at(-1)!.path, '/hooks/slack/services/T1/B2/draft');
  assert.equal(
    (
      await call('/api/notifications/test', {
        method: 'POST',
        cookie: admin,
        body: { id: made.ntfy.id, config: { topic: 'other-topic' } },
      })
    ).status,
    200,
  );
  assert.equal(hookCalls.at(-1)!.headers.authorization, 'Bearer tk_secret');
  assert.equal(hookCalls.at(-1)!.body.topic, 'other-topic');
  assert.equal(
    (await call('/api/notifications', { cookie: admin })).json.channels.find((c: any) => c.id === made.ntfy.id).topic,
    'hangar-ops',
    'a test changes nothing',
  );
  const bad = await call(`/api/notifications/channels/${made.broken.id}/test`, { method: 'POST', cookie: admin });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'SEND_FAILED');
  assert.match(bad.json.params.detail, /HTTP 404: Unknown Webhook/);
  const mail = await call(`/api/notifications/channels/${made.email.id}/test`, { method: 'POST', cookie: admin });
  assert.equal(mail.json.code, 'SEND_FAILED');
  assert.match(mail.json.params.detail, /SMTP is not configured/);

  // A failed deploy: every channel that takes it, each on its own; the
  // broken and the slow one do not hold up the others.
  hookCalls.length = 0;
  await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: {
      name: 'Broken',
      slug: 'broken-app',
      repoUrl: 'https://github.com/acme/broken',
      domain: 'broken.example.com',
    },
  });
  await waitApp('broken-app', admin, (j) => j.deployments[0]?.status === 'failed');
  await waitFor(
    () =>
      tgMessages.some((m) => /Broken/.test(m.text)) &&
      ['/hooks/discord', '/hooks/slack', '/hooks/ntfy', '/hooks/signed', '/hooks/legacy'].every((p) =>
        hookCalls.some((h) => h.path.startsWith(p)),
      ),
  );
  assert.ok(
    tgMessages.some((m) => /Broken.*failed/s.test(m.text)),
    'deploy failure notified',
  );
  const hook = (p: string) => hookCalls.find((h) => h.path.startsWith(p))!;
  const embed = hook('/hooks/discord').body.embeds[0];
  assert.match(embed.title, /^❌ Broken: deploy #\d+ failed$/);
  assert.equal(embed.color, 0xe5484d);
  assert.equal(embed.url, `${PANEL}/apps/broken-app`);
  assert.equal(embed.fields[0].name, 'App');
  assert.match(JSON.stringify(hook('/hooks/slack').body.attachments[0].blocks), /Broken: deploy/);
  assert.equal(hook('/hooks/ntfy').body.topic, 'hangar-ops');
  assert.equal(hook('/hooks/ntfy').body.priority, 5);
  assert.equal(hook('/hooks/ntfy').body.click, `${PANEL}/apps/broken-app`);
  const signed = hook('/hooks/signed');
  assert.equal(signed.body.event, 'deploy_failed');
  assert.equal(signed.body.severity, 'critical');
  const ts = String(signed.headers['x-hangar-timestamp']);
  assert.equal(
    signed.headers['x-hangar-signature'],
    `sha256=${crypto
      .createHmac('sha256', 'a-long-signing-secret')
      .update(`${ts}.${JSON.stringify(signed.body)}`)
      .digest('hex')}`,
  );
  assert.match(hook('/hooks/legacy').body.text, /Broken: deploy #\d+ failed/);
  assert.equal(
    hookCalls.some((h) => h.path === '/hooks/quota-only'),
    false,
    'routed by event',
  );
  await waitFor(async () => {
    const list = (await call('/api/notifications', { cookie: admin })).json.channels;
    const get = (id: number) => list.find((c: any) => c.id === id);
    return (
      /Timed out/.test(get(made.slow.id).lastError ?? '') &&
      /404/.test(get(made.broken.id).lastError ?? '') &&
      /SMTP/.test(get(made.email.id).lastError ?? '') &&
      !!get(made.discord.id).lastOkAt
    );
  });

  // Per channel events: Telegram without deploy failures, Discord keeps them;
  // a channel switched off gets nothing.
  const upd = await call(`/api/notifications/channels/${tg.id}`, {
    method: 'PUT',
    cookie: admin,
    body: { events: pub.events.map((e: any) => e.key).filter((k: string) => k !== 'deploy_failed') },
  });
  assert.equal(upd.status, 200, upd.text);
  assert.equal(
    (
      await call(`/api/notifications/channels/${made.slack.id}`, {
        method: 'PUT',
        cookie: admin,
        body: { enabled: false },
      })
    ).json.channel.enabled,
    false,
  );
  const before = tgMessages.length;
  hookCalls.length = 0;
  await call('/api/apps/broken-app/deploy', { method: 'POST', cookie: admin });
  await waitApp('broken-app', admin, (j) => j.deployments.length >= 2 && j.deployments[0].status === 'failed');
  await waitFor(() => hookCalls.some((h) => h.path.startsWith('/hooks/discord')));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(tgMessages.slice(before).filter((m) => /Broken/.test(m.text)).length, 0);
  assert.equal(
    hookCalls.some((h) => h.path.startsWith('/hooks/slack')),
    false,
  );
  await call('/api/apps/broken-app', { method: 'DELETE', cookie: admin, body: { confirm: 'broken-app' } });

  // MCP: admins list the channels and send a test; secrets stay out.
  const atok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'notify' } })).json.token;
  const listed = JSON.parse(
    (await mcp(atok, 'tools/call', { name: 'hangar_notifications', arguments: { action: 'list' } })).json.result
      .content[0].text,
  );
  assert.ok(listed.channels.some((c: any) => c.name === '#alerts' && c.type === 'discord'));
  assert.equal(JSON.stringify(listed).includes('tok-en'), false);
  hookCalls.length = 0;
  const tested = JSON.parse(
    (await mcp(atok, 'tools/call', { name: 'hangar_notifications', arguments: { action: 'test', channel: '#alerts' } }))
      .json.result.content[0].text,
  );
  assert.deepEqual(tested.results, [{ id: made.discord.id, name: '#alerts', ok: true }]);
  assert.match(hookCalls.at(-1)!.body.embeds[0].title, /Test message/);
  const mtok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'm' } })).json.token;
  const tools = (await mcp(mtok, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  assert.ok(!tools.includes('hangar_notifications'), 'admin only');
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
  for (const t of (await call('/api/mcp/tokens', { cookie: admin })).json.tokens.filter(
    (x: any) => x.name === 'notify',
  ))
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: admin });

  // Only the Telegram channel stays for the tests after this one.
  for (const c of Object.values(made))
    assert.equal((await call(`/api/notifications/channels/${c.id}`, { method: 'DELETE', cookie: admin })).status, 200);
  for (const id of [legacyWh.id, tg2.json.channel.id])
    await call(`/api/notifications/channels/${id}`, { method: 'DELETE', cookie: admin });
  assert.equal(
    (await call(`/api/notifications/channels/${made.slow.id}`, { method: 'DELETE', cookie: admin })).status,
    404,
  );
  assert.deepEqual(
    (await call('/api/notifications', { cookie: admin })).json.channels.map((c: any) => c.name),
    ['Ops'],
  );
});

test('rehearsal mode: shown, no notifications go out, ended by an admin only', async () => {
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb
    .prepare(`INSERT INTO kv (key, value) VALUES ('rehearsal', ?)`)
    .run(JSON.stringify({ since: '2026-12-11T10:00:00.000Z' }));
  rdb.close();
  const ch = await call('/api/notifications/channels', {
    method: 'POST',
    cookie: admin,
    body: {
      type: 'webhook',
      name: 'Rehearsal',
      config: { url: `http://127.0.0.1:${GITHUB_PORT}/hooks/rehearsal` },
      events: ['deploy_failed'],
    },
  });
  assert.equal(ch.status, 200, ch.text);
  const toChannel = () => hookCalls.filter((h) => h.path === '/hooks/rehearsal');
  try {
    assert.deepEqual((await call('/api/state', { cookie: member })).json.rehearsal, {
      since: '2026-12-11T10:00:00.000Z',
    });
    assert.equal((await call('/api/state')).json.rehearsal, undefined, 'not for visitors');
    // No app is built or started in a rehearsal copy (its env holds
    // production credentials): a deploy is cancelled and says why, and
    // nothing is sent about it.
    hookCalls.length = 0;
    const tg = tgMessages.length;
    const deploys = appDeploys.length;
    await call('/api/apps', {
      method: 'POST',
      cookie: admin,
      body: {
        name: 'RehBroken',
        slug: 'reh-broken',
        repoUrl: 'https://github.com/acme/broken',
        domain: 'rehb.example.com',
      },
    });
    const held = await waitApp('reh-broken', admin, (j) => j.deployments[0]?.status === 'cancelled');
    assert.match(held.deployments[0].error, /^Rehearsal mode: apps are built once rehearsal mode is ended/);
    assert.equal(appDeploys.length, deploys, 'nothing reached the agent');
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual(toChannel(), []);
    assert.equal(tgMessages.length, tg);
    // An app restored by restore-all waits ("restoring") for the end of the rehearsal.
    assert.equal(
      (
        await call('/api/apps', {
          method: 'POST',
          cookie: admin,
          body: { name: 'RehHeld', slug: 'reh-held', repoUrl: 'acme/web', domain: 'rehheld.example.com' },
        })
      ).status,
      201,
    );
    await waitApp('reh-held', admin, (j) => j.deployments[0]?.status === 'cancelled');
    const hdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    hdb.prepare(`UPDATE apps SET status = 'restoring' WHERE slug = 'reh-held'`).run();
    hdb.close();

    assert.equal((await call('/api/rehearsal/end', { method: 'POST', cookie: member })).status, 403);
    const end = await call('/api/rehearsal/end', { method: 'POST', cookie: admin });
    assert.deepEqual(end.json, { ended: true, apps: 1 });
    // Ending it builds and starts the held app.
    await waitApp('reh-held', admin, (j) => j.app.status === 'live');
    assert.equal((await call('/api/state', { cookie: admin })).json.rehearsal, null);
    const audit = (await call('/api/audit?limit=20', { cookie: admin })).json.entries as { action: string }[];
    assert.ok(audit.some((a) => a.action === 'hangar.rehearsal_end'));
    // Once ended, the channels hear about failures again.
    await call('/api/apps', {
      method: 'POST',
      cookie: admin,
      body: {
        name: 'RehBroken2',
        slug: 'reh-broken2',
        repoUrl: 'https://github.com/acme/broken',
        domain: 'rehb2.example.com',
      },
    });
    await waitApp('reh-broken2', admin, (j) => j.deployments[0]?.status === 'failed');
    await waitFor(() => toChannel().length > 0);
    assert.ok(toChannel().every((h) => !/RehBroken\b(?!2)/.test(JSON.stringify(h.body))));
  } finally {
    const w = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    w.prepare(`DELETE FROM kv WHERE key = 'rehearsal'`).run();
    w.close();
    await call(`/api/notifications/channels/${ch.json.channel.id}`, { method: 'DELETE', cookie: admin });
    for (const slug of ['reh-broken', 'reh-broken2', 'reh-held'])
      await call(`/api/apps/${slug}`, { method: 'DELETE', cookie: admin, body: { confirm: slug } });
  }
});

test('supabase upgrade: plan, failed download, failed start + retry', async () => {
  const waitProject = async (pred: (p: any) => boolean) => {
    for (let i = 0; i < 50; i++) {
      const p = (await call('/api/projects/demo', { cookie: member })).json.project;
      if (pred(p)) return p;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('project did not reach the expected state');
  };
  const plan = (await call('/api/projects/demo/upgrade', { cookie: member })).json;
  assert.equal(plan.upToDate, false);
  assert.equal(plan.changes[0].service, 'auth');
  assert.equal(plan.notes[0].version, '0.8.5');
  assert.equal(plan.backupConfigured, false);
  assert.equal(
    (await call('/api/projects', { cookie: member })).json.projects.find((p: any) => p.slug === 'demo')
      .upgradeAvailable,
    true,
  );
  assert.equal((await call('/api/projects/adminproj/upgrade', { cookie: member })).status, 404);

  // Download fails: nothing changed, still running.
  upgradeFails = 'download';
  assert.equal((await call('/api/projects/demo/upgrade', { method: 'POST', cookie: member, body: {} })).status, 202);
  const notStarted = await waitProject(
    (p) => p.status === 'running' && /running the old version/.test(p.statusMessage),
  );
  assert.match(notStarted.statusMessage, /upgrade failed/);

  // Start fails: the project is left on the new files in "error"; retry works.
  upgradeFails = 'start';
  assert.equal((await call('/api/projects/demo/upgrade', { method: 'POST', cookie: member, body: {} })).status, 202);
  const half = await waitProject((p) => p.status === 'error');
  assert.match(half.statusMessage, /left incomplete/);
  assert.equal((await call('/api/projects/demo/upgrade', { cookie: member })).json.incomplete, true);
  upgradeFails = false;
  assert.equal((await call('/api/projects/demo/upgrade', { method: 'POST', cookie: member, body: {} })).status, 202);
  const done = await waitProject((p) => p.status === 'running' && /Supabase upgraded/.test(p.statusMessage));
  assert.match(done.statusMessage, /v0\.8\.6/);
  assert.equal(
    (await call('/api/projects/demo/upgrade', { method: 'POST', cookie: member, body: {} })).status,
    400,
    'already up to date',
  );

  const actions = (await call('/api/audit?kind=project&limit=50', { cookie: admin })).json.entries.map(
    (e: any) => e.action,
  );
  for (const a of ['project.upgrade.start', 'project.upgrade', 'project.upgrade.failed'])
    assert.ok(actions.includes(a), a);
});

test('edge functions: deploy, list, secrets, JWT switch, MCP tools, delete', async () => {
  const st0 = (await call('/api/projects/demo/functions', { cookie: member })).json;
  assert.equal(st0.enabled, false);
  assert.equal(st0.baseUrl, 'https://demo.example.com/functions/v1');
  assert.equal(
    (await call('/api/projects/demo/functions/hello', { method: 'PUT', cookie: member, body: {} })).status,
    400,
    'files required',
  );
  const dep = await call('/api/projects/demo/functions/hello', {
    method: 'PUT',
    cookie: member,
    body: { files: [{ name: 'index.ts', content: 'Deno.serve(() => new Response("hi"))' }] },
  });
  assert.equal(dep.status, 200, dep.text);
  assert.equal(dep.json.version, 1);
  assert.equal(dep.json.projectVerifyJwt, true, 'JWT checks on by default');
  const st = (await call('/api/projects/demo/functions', { cookie: member })).json;
  assert.deepEqual(
    st.functions.map((f: { slug: string }) => f.slug),
    ['hello'],
  );
  assert.equal((await call('/api/projects/demo/functions/hello', { cookie: member })).json.files[0].name, 'index.ts');
  assert.equal((await call('/api/projects/adminproj/functions', { cookie: member })).status, 404);

  assert.deepEqual(
    (
      await call('/api/projects/demo/functions-secrets', {
        method: 'PUT',
        cookie: member,
        body: { set: { STRIPE_KEY: 'sk_test' } },
      })
    ).json.names,
    ['STRIPE_KEY'],
  );
  assert.equal(
    (
      await call('/api/projects/demo/functions-verify-jwt', {
        method: 'PUT',
        cookie: member,
        body: { verifyJwt: false },
      })
    ).status,
    200,
  );
  assert.equal(fakeVerifyJwt, false);

  // MCP: Supabase's own tool names.
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'fn' } })).json.token;
  const names = (await mcp(tok, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  for (const n of [
    'supabase_list_functions',
    'supabase_get_function',
    'supabase_deploy_function',
    'supabase_set_function_secrets',
  ])
    assert.ok(names.includes(n), n);
  const list = await mcp(tok, 'tools/call', { name: 'supabase_list_functions', arguments: { project: 'demo' } });
  assert.match(JSON.stringify(list.json), /hello/);
  const md = await mcp(tok, 'tools/call', {
    name: 'supabase_deploy_function',
    arguments: {
      project: 'demo',
      name: 'webhook',
      entrypoint: 'index.ts',
      files: [{ name: 'index.ts', content: 'Deno.serve(() => new Response("ok"))' }],
    },
  });
  assert.doesNotMatch(JSON.stringify(md.json), /isError":true/, JSON.stringify(md.json).slice(0, 400));
  assert.ok(fakeFns.has('webhook'));
  const audits = (await call('/api/audit?kind=mcp,functions&limit=50', { cookie: admin })).json.entries.map(
    (e: { action: string }) => e.action,
  );
  assert.ok(audits.includes('mcp.functions.deploy') && audits.includes('functions.deploy'));

  assert.equal((await call('/api/projects/demo/functions/webhook', { method: 'DELETE', cookie: member })).status, 200);
  assert.equal((await call('/api/projects/demo/functions/hello', { method: 'DELETE', cookie: member })).status, 200);
  assert.equal(fakeFns.size, 0);
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
});

test('backup settings: target, schedule, per-item frequency', async () => {
  const g0 = (await call('/api/backup-settings', { cookie: admin })).json;
  assert.equal(g0.settings.frequency, 'daily');
  assert.ok(g0.items.some((i: { key: string }) => i.key === 'project:demo'));
  assert.equal((await call('/api/backup-settings', { cookie: member })).status, 403);
  assert.equal(
    (await call('/api/backup-settings', { method: 'PUT', cookie: admin, body: { time: '25:00' } })).status,
    400,
  );
  const put = await call('/api/backup-settings', {
    method: 'PUT',
    cookie: admin,
    body: { time: '03:15', frequency: '12h', hangar: true, items: { 'project:demo': 'off' } },
  });
  assert.equal(put.status, 200, put.text);
  const g = (await call('/api/backup-settings', { cookie: admin })).json;
  assert.equal(g.settings.time, '03:15');
  const demo = g.items.find((i: { key: string }) => i.key === 'project:demo');
  assert.equal(demo.override, 'off');
  assert.equal(demo.frequency, 'off');
  await call('/api/backup-settings', {
    method: 'PUT',
    cookie: admin,
    body: { ...g.settings, items: { 'project:demo': 'default' } },
  });
  assert.equal(
    (await call('/api/backup-settings', { cookie: admin })).json.items.find(
      (i: { key: string }) => i.key === 'project:demo',
    ).override,
    null,
  );

  assert.equal(
    (await call('/api/backup-target/test', { method: 'POST', cookie: admin, body: { bucket: 'b' } })).json.ok,
    true,
  );
  const t = await call('/api/backup-target', {
    method: 'PUT',
    cookie: admin,
    body: { provider: 'r2', bucket: 'hangar-yedek', endpoint: 'https://x.r2.cloudflarestorage.com' },
  });
  assert.equal(t.status, 200, t.text);
  assert.equal((await call('/api/backup-settings', { cookie: admin })).json.target.bucket, 'hangar-yedek');
});

test('shared SMTP: save, password hidden, apply to a project', async () => {
  assert.equal((await call('/api/smtp', { cookie: member })).status, 403);
  assert.equal((await call('/api/smtp', { cookie: admin })).json.configured, false);
  assert.equal(
    (await call('/api/smtp', { method: 'PUT', cookie: admin, body: { host: 'nope', port: 587, from: 'a@b.co' } }))
      .status,
    400,
  );
  const body = {
    host: 'smtp.resend.com',
    port: 587,
    user: 'resend',
    pass: 're_secret_value',
    from: 'no-reply@example.com',
    senderName: 'Example',
    autoApply: true,
    notify: false,
  };
  const s = await call('/api/smtp', { method: 'PUT', cookie: admin, body });
  assert.equal(s.status, 200, s.text);
  assert.equal(s.json.hasPass, true);
  assert.doesNotMatch(s.text, /re_secret_value/);
  // Saving again without the password keeps it.
  await call('/api/smtp', { method: 'PUT', cookie: admin, body: { ...body, pass: '' } });
  assert.equal((await call('/api/smtp', { cookie: admin })).json.hasPass, true);
  assert.equal(
    (await call('/api/smtp', { method: 'PUT', cookie: admin, body: { ...body, host: 'SMTP.Resend.com', pass: '' } }))
      .json.hasPass,
    true,
    'host case does not matter',
  );
  // A new host, port or user without a password drops the stored one.
  for (const change of [{ host: 'smtp.attacker.example' }, { port: 2525 }, { user: 'other' }]) {
    await call('/api/smtp', { method: 'PUT', cookie: admin, body });
    const r = await call('/api/smtp', { method: 'PUT', cookie: admin, body: { ...body, ...change, pass: '' } });
    assert.equal(r.json.hasPass, false, JSON.stringify(change));
  }
  await call('/api/smtp', { method: 'PUT', cookie: admin, body });
  const before = settingsCalls.length;
  const a = await call('/api/smtp/apply', { method: 'POST', cookie: admin, body: { slugs: ['demo'] } });
  assert.deepEqual(a.json.done, ['demo'], a.text);
  const sent = settingsCalls.slice(before).find((x) => x.slug === 'demo')!;
  assert.equal(sent.values.SMTP_HOST, 'smtp.resend.com');
  assert.equal(sent.values.SMTP_PASS, 're_secret_value');
  assert.equal(sent.values.SMTP_ADMIN_EMAIL, 'no-reply@example.com');
  assert.equal((await call('/api/smtp', { method: 'DELETE', cookie: admin })).status, 200);
});

test('copy a project', async () => {
  const r = await call('/api/projects/demo/clone', {
    method: 'POST',
    cookie: member,
    body: { name: 'Demo kopya', slug: 'demo-kopya', domain: 'demo-kopya.example.com' },
  });
  assert.equal(r.status, 202, r.text);
  for (
    let i = 0;
    i < 50 && (await call('/api/projects/demo-kopya', { cookie: member })).json.project.status !== 'running';
    i++
  )
    await new Promise((x) => setTimeout(x, 100));
  const p = (await call('/api/projects/demo-kopya', { cookie: member })).json.project;
  assert.equal(p.status, 'running');
  assert.match(p.statusMessage ?? p.status_message ?? '', /^Copied from Demo: /);
  assert.equal(
    (
      await call('/api/projects/demo/clone', {
        method: 'POST',
        cookie: member,
        body: { name: 'x', slug: 'demo-kopya' },
      })
    ).status,
    400,
    'slug taken',
  );
  await call('/api/projects/demo-kopya', { method: 'DELETE', cookie: member, body: { confirm: 'demo-kopya' } });
});

test('migration: token, import from supabase.com, export, MCP tools and prompts', async () => {
  assert.equal((await call('/api/migrate', { cookie: member })).status, 403);
  assert.equal((await call('/api/migrate', { cookie: admin })).json.hasToken, false);
  assert.equal(
    (await call('/api/migrate/token', { method: 'PUT', cookie: admin, body: { token: 'nope' } })).status,
    400,
  );
  assert.equal(
    (
      await call('/api/migrate/token', {
        method: 'PUT',
        cookie: admin,
        body: { token: 'sbp_badtoken_0123456789abcdef' },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call('/api/migrate/token', {
        method: 'PUT',
        cookie: admin,
        body: { token: 'sbp_goodtoken_0123456789abcdef' },
      })
    ).status,
    200,
  );
  const st = (await call('/api/migrate', { cookie: admin })).json;
  assert.equal(st.projects[0].ref, CLOUD_REF);
  assert.doesNotMatch(JSON.stringify(st), /goodtoken/);

  assert.equal(
    (await call('/api/migrate/import', { method: 'POST', cookie: admin, body: { ref: CLOUD_REF } })).status,
    400,
    'password required',
  );
  cloudFunctions = true;
  const imp = await call('/api/migrate/import', {
    method: 'POST',
    cookie: admin,
    body: { ref: CLOUD_REF, dbPassword: 'pw', slug: 'cloud-app', domain: 'cloud-app.example.com' },
  });
  assert.equal(imp.status, 202, imp.text);
  let job = imp.json.job;
  for (let i = 0; i < 100 && job.status === 'running'; i++) {
    await new Promise((x) => setTimeout(x, 100));
    job = (await call(`/api/migrate/jobs/${job.id}`, { cookie: admin })).json.job;
  }
  // One SQL error in the load: it ran to the end, but it is not a clean move.
  assert.equal(job.status, 'partial', JSON.stringify(job.steps));
  assert.match(job.todo[0], /finished with warnings/);
  assert.equal(job.steps.at(-1).text, 'Move finished with warnings.');
  const dump = migrationCalls.find((c) => c.url.endsWith('/dump'))!;
  assert.equal(dump.body.endpoint.host, 'aws-0-eu-central-1.pooler.supabase.com');
  assert.equal(dump.body.endpoint.port, 5432, 'session pooler');
  assert.equal(dump.body.address, `${CLOUD_REF}.supabase.co`);
  // What the comparison with the source found is in the to-do list.
  const todo = job.todo.join('\n');
  assert.match(todo, /2 permissions more and 0 fewer/);
  assert.match(todo, /Vault secrets by hand.*api_key/);
  assert.match(todo, /switched off.*nightly/);
  assert.match(todo, /old project's address.*public\.call_old/);
  assert.deepEqual(migrationCalls.find((c) => c.url.endsWith('/load'))!.body.endpoint, { project: 'cloud-app' });
  // Its files come under the temporary folder of an older upload.
  const hello = fakeFns.get('hello')!;
  assert.deepEqual(
    hello.files.map((f: { name: string }) => f.name),
    ['hello/index.ts', '_shared/cors.ts'],
  );
  assert.match(todo, /Deploy these Edge Functions yourself.*lost/);
  fakeFns.delete('hello');
  cloudFunctions = false;
  const auth = settingsCalls.filter((x) => x.slug === 'cloud-app').at(-1)!.values;
  assert.equal(auth.SITE_URL, 'https://app.example.org');
  assert.equal(auth.GOOGLE_CLIENT_ID, 'gid,gid-ios,gid-android');
  assert.equal(auth.GOOGLE_ENABLED, 'false', 'no secret yet, so off');
  assert.equal(auth.APPLE_ENABLED, 'true', 'no secret there either: works as it is');
  assert.ok(!job.todo.some((t: string) => /Apple/.test(t)));
  assert.equal(auth.ENABLE_MANUAL_LINKING, 'true');
  assert.equal(auth.EXTERNAL_SKIP_NONCE_CHECK, 'true');
  assert.equal(auth.MAILER_OTP_EXP, '3600');
  assert.equal(auth.RATE_LIMIT_VERIFY, '60');
  assert.equal('RATE_LIMIT_EMAIL_SENT' in auth, false, 'the limit of supabase.com’s own mail server stays there');
  // E-mail templates come along; one with a mistake is left out and noted.
  assert.deepEqual(mailStores['cloud-app'], {
    confirmation: { subject: 'Welcome to Example', body: '<p>{{ .Token }}</p>' },
    identity_linked: { body: '<p>{{ .Provider }}</p>', enabled: true },
  });
  assert.ok(job.todo.some((t: string) => /"recovery" was not taken over/.test(t)));
  assert.ok(job.todo.some((t: string) => /STRIPE_KEY/.test(t)));
  assert.ok(job.todo.some((t: string) => /Google/.test(t)));

  // Export the imported project back; the cloud target reports empty.
  migrationLoad = {
    ...compared,
    errors: 0,
    sample: [],
    missing: { ...compared.missing, secrets: [] },
    grants: { extra: 0, missing: 0, sample: [] },
  };
  fakeSecrets.set('STRIPE_KEY', 'sk_live_x');
  const exp = await call('/api/migrate/export', {
    method: 'POST',
    cookie: admin,
    body: { project: 'cloud-app', ref: CLOUD_REF, dbPassword: 'pw' },
  });
  assert.equal(exp.status, 202, exp.text);
  job = exp.json.job;
  for (let i = 0; i < 100 && job.status === 'running'; i++) {
    await new Promise((x) => setTimeout(x, 100));
    job = (await call(`/api/migrate/jobs/${job.id}`, { cookie: admin })).json.job;
  }
  assert.equal(job.status, 'done', JSON.stringify(job.steps));
  const secrets = cloudCalls.find((c) => c.method === 'POST' && c.url.endsWith('/secrets'))!;
  assert.deepEqual(secrets.body, [{ name: 'STRIPE_KEY', value: 'sk_live_x' }]);
  const patch = cloudCalls.find((c) => c.method === 'PATCH' && c.url.endsWith('/config/auth'))!;
  assert.equal(patch.body.site_url, 'value-of-SITE_URL');
  assert.equal('jwt_exp' in patch.body, false, 'non-numeric values are skipped');
  // The notice is on there already, so only the texts are sent.
  const mails = cloudCalls.filter((c) => c.method === 'PATCH' && c.url.endsWith('/config/auth')).at(-1)!.body;
  assert.deepEqual(mails, {
    mailer_subjects_confirmation: 'Welcome to Example',
    mailer_templates_confirmation_content: '<p>{{ .Token }}</p>',
    mailer_templates_identity_linked_notification_content: '<p>{{ .Provider }}</p>',
  });
  fakeSecrets.clear();

  // A load that dies half-way (psql killed) fails the move; it is never "done".
  migrationLoad = 'killed';
  const killed = await call('/api/migrate/export', {
    method: 'POST',
    cookie: admin,
    body: { project: 'cloud-app', ref: CLOUD_REF, dbPassword: 'pw' },
  });
  assert.equal(killed.status, 202, killed.text);
  job = killed.json.job;
  for (let i = 0; i < 100 && job.status === 'running'; i++) {
    await new Promise((x) => setTimeout(x, 100));
    job = (await call(`/api/migrate/jobs/${job.id}`, { cookie: admin })).json.job;
  }
  assert.equal(job.status, 'failed', JSON.stringify(job.steps));
  assert.match(job.error, /did not finish/);
  // An older Hangar on the server does not compare: not a clean move either.
  migrationLoad = { errors: 0, sample: [] };
  job = (
    await call('/api/migrate/export', {
      method: 'POST',
      cookie: admin,
      body: { project: 'cloud-app', ref: CLOUD_REF, dbPassword: 'pw' },
    })
  ).json.job;
  for (let i = 0; i < 100 && job.status === 'running'; i++) {
    await new Promise((x) => setTimeout(x, 100));
    job = (await call(`/api/migrate/jobs/${job.id}`, { cookie: admin })).json.job;
  }
  assert.equal(job.status, 'partial', JSON.stringify(job.steps));
  assert.ok(job.todo.some((t: string) => /Update Hangar on the project's server/.test(t)));
  migrationLoad = { errors: 1, sample: ['ERROR:  role "x" already exists'], ...compared };

  // MCP: admin token sees the migration tools and the prompts.
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'mig' } })).json.token;
  const init = await mcp(tok, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 't', version: '1' },
  });
  assert.ok(init.json.result.capabilities.prompts, JSON.stringify(init.json).slice(0, 300));
  const names = (await mcp(tok, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  for (const n of [
    'supabase_cloud_list_projects',
    'supabase_cloud_import',
    'supabase_cloud_export',
    'supabase_cloud_move_status',
  ])
    assert.ok(names.includes(n), n);
  const prompts = (await mcp(tok, 'prompts/list')).json.result.prompts.map((p: { name: string }) => p.name);
  assert.deepEqual(prompts, ['move_from_supabase', 'move_to_supabase']);
  const got = (await mcp(tok, 'prompts/get', { name: 'move_to_supabase', arguments: { project: 'cloud-app' } })).json
    .result;
  assert.match(got.messages[0].content.text, /"cloud-app"/);
  assert.match(got.messages[0].content.text, /panel\.example\.com\/migrate/);
  const listed = await mcp(tok, 'tools/call', { name: 'supabase_cloud_list_projects', arguments: {} });
  assert.match(JSON.stringify(listed.json), new RegExp(CLOUD_REF));
  const status = await mcp(tok, 'tools/call', { name: 'supabase_cloud_move_status', arguments: {} });
  assert.match(JSON.stringify(status.json), /cloud-app/);
  // Member tokens do not.
  const mt = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'm' } })).json.token;
  assert.ok(
    !(await mcp(mt, 'tools/list')).json.result.tools.some((t: { name: string }) =>
      t.name.startsWith('supabase_cloud_'),
    ),
  );
  for (const c of [admin, member])
    for (const t of (await call('/api/mcp/tokens', { cookie: c })).json.tokens)
      await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: c });

  await call('/api/projects/cloud-app', { method: 'DELETE', cookie: admin, body: { confirm: 'cloud-app' } });
  assert.equal((await call('/api/migrate/token', { method: 'DELETE', cookie: admin })).status, 200);
});

test('dns: check, Cloudflare records follow the addresses, user records untouched', async () => {
  const c0 = (await call('/api/dns/check?domain=nowhere.example.net', { cookie: member })).json;
  assert.equal(c0.state, 'missing');
  assert.equal(c0.zone, 'example.net');
  assert.equal(c0.name, 'nowhere');
  assert.equal(c0.ips.v4, '203.0.113.7');
  assert.equal((await call('/api/dns/check?domain=bad..name', { cookie: member })).status, 400);

  assert.equal(
    (await call('/api/dns/cloudflare', { method: 'PUT', cookie: member, body: { token: CF_TOKEN } })).status,
    403,
  );
  assert.equal(
    (await call('/api/dns/cloudflare', { method: 'PUT', cookie: admin, body: { token: 'x'.repeat(40) } })).status,
    400,
  );
  const saved = await call('/api/dns/cloudflare', {
    method: 'PUT',
    cookie: admin,
    body: { token: CF_TOKEN, proxied: true },
  });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(saved.json.zones, ['example.org']);
  assert.doesNotMatch(JSON.stringify((await call('/api/dns', { cookie: admin })).json), /cf_good_token/);

  const c1 = (await call('/api/dns/check?domain=shop.example.org', { cookie: member })).json;
  assert.equal(c1.state, 'auto');
  assert.equal(c1.cloudflare.zone, 'example.org');

  // A new project on that name: Hangar adds the record.
  assert.equal(
    (
      await call('/api/projects', {
        method: 'POST',
        cookie: member,
        body: { name: 'Shop', slug: 'shop', domain: 'shop.example.org' },
      })
    ).status,
    201,
  );
  for (let i = 0; i < 50 && !cfRecords.some((r) => r.name === 'shop.example.org'); i++)
    await new Promise((x) => setTimeout(x, 100));
  const rec = cfRecords.find((r) => r.name === 'shop.example.org')!;
  assert.ok(rec, 'record created');
  assert.equal(rec.type, 'A');
  assert.equal(rec.content, '203.0.113.7');
  assert.equal(rec.proxied, true);

  // The user's own record for an extra address is left alone.
  cfRecords.push({ id: 'mine', type: 'A', name: 'mine.example.org', content: '198.51.100.1', proxied: false });
  for (
    let i = 0;
    i < 50 && (await call('/api/projects/shop', { cookie: member })).json.project.status !== 'running';
    i++
  )
    await new Promise((x) => setTimeout(x, 100));
  assert.equal(
    (await call('/api/projects/shop/domains', { method: 'POST', cookie: member, body: { domain: 'mine.example.org' } }))
      .status,
    201,
  );
  assert.deepEqual(
    cfRecords.filter((r) => r.name === 'mine.example.org').map((r) => r.content),
    ['198.51.100.1'],
  );
  assert.equal((await call('/api/dns/check?domain=mine.example.org', { cookie: member })).json.state, 'wrong');

  // Deleting the project removes only Hangar's record.
  assert.equal(
    (await call('/api/projects/shop', { method: 'DELETE', cookie: member, body: { confirm: 'shop' } })).status,
    200,
  );
  for (let i = 0; i < 50 && cfRecords.some((r) => r.name === 'shop.example.org'); i++)
    await new Promise((x) => setTimeout(x, 100));
  assert.ok(!cfRecords.some((r) => r.name === 'shop.example.org'), 'hangar record removed');
  assert.ok(
    cfRecords.some((r) => r.id === 'mine'),
    'user record kept',
  );
  assert.equal((await call('/api/dns/cloudflare', { method: 'DELETE', cookie: admin })).status, 200);
});

test('uptime, limits, app jobs (cron + workers), stats, backup verify settings', async () => {
  // Uptime: a monitor of the core itself; the public page shows names only.
  assert.equal((await call('/api/uptime', { method: 'POST', cookie: member, body: { url: 'http://x' } })).status, 403);
  assert.equal((await call('/api/uptime', { method: 'POST', cookie: admin, body: { url: 'ftp://x' } })).status, 400);
  // Private addresses only with HANGAR_UPTIME_ALLOW_PRIVATE (here: 127.0.0.1 only).
  for (const url of [
    'http://10.0.0.1/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://localhost:3000/',
    'https://example.com:25/',
  ]) {
    const r = await call('/api/uptime', { method: 'POST', cookie: admin, body: { url } });
    assert.equal(r.status, 400, url);
    assert.match(r.json.code, /^UPTIME_URL_(LOCAL_BLOCKED|PORT_NOT_ALLOWED)$/, url);
  }
  const mon = await call('/api/uptime', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Panel', url: `http://127.0.0.1:${GITHUB_PORT}/ok`, interval: 60 },
  });
  assert.equal(mon.status, 201, mon.text);
  for (let i = 0; i < 30 && (await call('/api/uptime', { cookie: admin })).json.monitors[0].state === 'unknown'; i++)
    await new Promise((r) => setTimeout(r, 100));
  const up = (await call('/api/uptime', { cookie: admin })).json.monitors[0];
  assert.equal(up.state, 'up');
  assert.ok(Array.isArray((await call('/api/uptime', { cookie: admin })).json.suggestions));
  // New monitors are private; with nothing public the status page is closed.
  assert.equal(up.public, 0);
  const closed = await call('/api/public/status');
  assert.equal(closed.status, 404);
  // Not cacheable: a cached "closed" answer would hide a monitor marked public right after.
  assert.match(closed.headers.get('cache-control') ?? '', /no-store/);
  const shown = await call(`/api/uptime/${up.id}`, { method: 'PATCH', cookie: admin, body: { public: true } });
  assert.equal(shown.json.monitor.public, 1);
  assert.equal((await call('/api/uptime', { cookie: admin })).json.monitors[0].public, 1, 'stored');
  const pub = await call('/api/public/status');
  assert.equal(pub.status, 200, 'no session needed');
  assert.match(pub.headers.get('cache-control') ?? '', /no-store/);
  assert.equal(pub.json.items[0].name, 'Panel');
  assert.doesNotMatch(pub.text, /127\.0\.0\.1|\/ok/, 'no URLs on the public page');
  // Hidden again: the page closes at once.
  await call(`/api/uptime/${up.id}`, { method: 'PATCH', cookie: admin, body: { public: false } });
  assert.equal((await call('/api/public/status')).status, 404);
  await call(`/api/uptime/${up.id}`, { method: 'DELETE', cookie: admin });
  // Automatic monitors (off by default): a new project gets a private one; deleting it removes it.
  assert.equal((await call('/api/uptime', { cookie: admin })).json.auto, false);
  assert.equal(
    (await call('/api/uptime/auto', { method: 'PUT', cookie: member, body: { enabled: true } })).status,
    403,
  );
  assert.equal(
    (await call('/api/uptime/auto', { method: 'PUT', cookie: admin, body: { enabled: true } })).json.auto,
    true,
  );
  await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Watched', slug: 'watched', domain: 'watched.example.com' },
  });
  await waitFor(async () =>
    (await call('/api/uptime', { cookie: admin })).json.monitors.some(
      (m: { target: string }) => m.target === 'project:watched',
    ),
  );
  const auto = (await call('/api/uptime', { cookie: admin })).json.monitors.find(
    (m: { target: string }) => m.target === 'project:watched',
  );
  // Components may come as JSON text (some MCP clients); a database-only project.
  const lean = await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: {
      name: 'Lean',
      slug: 'leanproj',
      domain: 'lean.example.com',
      components: '{"auth":false,"rest":false,"storage":false}',
    },
  });
  assert.ok(lean.status < 300, lean.text);
  assert.deepEqual(lean.json.project.components, {
    auth: false,
    rest: false,
    storage: false,
    imgproxy: false,
    realtime: false,
  });
  await call('/api/projects/leanproj', { method: 'DELETE', cookie: admin, body: { confirm: 'leanproj' } });
  // Realtime is off unless asked for, and can be turned on later.
  assert.equal(features.get('watched'), false);
  assert.equal((await call('/api/projects/watched/features', { cookie: admin })).json.realtime, false);
  assert.equal(
    (await call('/api/projects/watched/features', { method: 'PUT', cookie: admin, body: { realtime: true } })).json
      .realtime,
    true,
  );
  assert.equal(features.get('watched'), true);
  assert.equal(auto.public, 0);
  assert.equal(auto.url, 'https://watched.example.com/auth/v1/health');
  await call('/api/uptime/auto', { method: 'PUT', cookie: admin, body: { enabled: false } });
  await call('/api/projects/watched', { method: 'DELETE', cookie: admin, body: { confirm: 'watched' } });
  await waitFor(async () =>
    (await call('/api/uptime', { cookie: admin })).json.monitors.every(
      (m: { target: string }) => m.target !== 'project:watched',
    ),
  );

  // Limits: everyone with access reads, admins change.
  assert.equal((await call('/api/projects/demo/limits', { cookie: member })).status, 200);
  assert.equal(
    (await call('/api/projects/demo/limits', { method: 'PUT', cookie: member, body: { cpus: '1' } })).status,
    403,
  );
  assert.equal(
    (
      await call('/api/projects/demo/limits', {
        method: 'PUT',
        cookie: admin,
        body: { memory: { db: '2g' }, cpus: '1.5' },
      })
    ).status,
    200,
  );
  assert.equal(fakeLimits.db, '2g');

  // Stats: collected per minute from the agent (nginx mode).
  for (
    let i = 0;
    i < 20 && (await call('/api/projects/demo/stats?range=24h', { cookie: member })).json.total.n === 0;
    i++
  )
    await new Promise((r) => setTimeout(r, 500));
  const st = (await call('/api/projects/demo/stats?range=24h', { cookie: member })).json;
  assert.ok(
    st.total.n >= 10,
    JSON.stringify(st.total) + ' calls: ' + agentCalls.filter((c) => c.includes('stats')).join(','),
  );
  assert.ok(st.api.rest >= 7);

  // App jobs.
  await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'Jobs', slug: 'jobsapp', repoUrl: 'acme/web', domain: 'jobsapp.example.com' },
  });
  await waitApp('jobsapp', member, (j) => j.app.status === 'live');
  assert.equal(
    (
      await call('/api/apps/jobsapp/jobs', {
        method: 'POST',
        cookie: member,
        body: { kind: 'cron', name: 'Bad Name', command: 'x', schedule: '* * * * *' },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call('/api/apps/jobsapp/jobs', {
        method: 'POST',
        cookie: member,
        body: { kind: 'cron', name: 'gece', command: 'npm run cleanup', schedule: '61 * * * *' },
      })
    ).status,
    400,
  );
  const cron = await call('/api/apps/jobsapp/jobs', {
    method: 'POST',
    cookie: member,
    body: { kind: 'cron', name: 'gece', command: 'npm run cleanup', schedule: '0 3 * * *', tz: 'Europe/Istanbul' },
  });
  assert.equal(cron.status, 201, cron.text);
  const listed = (await call('/api/apps/jobsapp/jobs', { cookie: member })).json.jobs[0];
  assert.match(listed.next[0], /T00:00:00/, '03:00 Istanbul = 00:00 UTC');
  const ran = await call(`/api/apps/jobsapp/jobs/${listed.id}/run`, { method: 'POST', cookie: member });
  assert.equal(ran.json.status, 'ok', ran.text);
  assert.match(jobRuns.at(-1).image, /^hangar-app\/jobsapp:/);
  assert.equal(jobRuns.at(-1).command, 'npm run cleanup');
  const w = await call('/api/apps/jobsapp/jobs', {
    method: 'POST',
    cookie: member,
    body: { kind: 'worker', name: 'kuyruk', command: 'node worker.js', memory: '256m' },
  });
  assert.equal(w.status, 201, w.text);
  const sync = workerSyncs.filter((x) => x.slug === 'jobsapp').at(-1)!;
  assert.deepEqual(sync.body.workers, [{ name: 'kuyruk', command: 'node worker.js', memory: '256m' }]);
  assert.match(sync.body.image, /^hangar-app\/jobsapp:/);
  // A new deploy moves the workers to the new image.
  const n = workerSyncs.length;
  await call('/api/apps/jobsapp/deploy', { method: 'POST', cookie: member });
  for (let i = 0; i < 50 && workerSyncs.length === n; i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(workerSyncs.length > n, 'workers synced after deploy');
  assert.equal(
    (await call('/api/cron/preview?expr=*/15%20*%20*%20*%20*&tz=UTC', { cookie: member })).json.next.length,
    3,
  );
  await call('/api/apps/jobsapp', { method: 'DELETE', cookie: member, body: { confirm: 'jobsapp' } });

  // Backup verification: weekly needs the key stored; a run without a key is refused.
  assert.equal(
    (await call('/api/backup-verify/settings', { method: 'PUT', cookie: admin, body: { weekly: true } })).status,
    400,
  );
  // Without backup storage that comes first: there is nothing to verify, key or not.
  for (const body of [{}, { identity: 'AGE-SECRET-KEY-1VERIFYTESTKEYQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ' }]) {
    const r = await call('/api/backup-verify/run', { method: 'POST', cookie: admin, body });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'BACKUPS_NOT_CONFIGURED');
  }
  backupConfigured = true;
  const noKey = await call('/api/backup-verify/run', { method: 'POST', cookie: admin, body: {} });
  assert.equal(noKey.status, 400);
  assert.equal(noKey.json.code, 'BACKUP_KEY_REQUIRED');
  backupConfigured = false;
  assert.equal((await call('/api/backup-verify', { cookie: admin })).json.hasKey, false);

  // PITR switch reaches the agent.
  assert.equal(
    (await call('/api/projects/demo/pitr', { method: 'PUT', cookie: member, body: { enabled: true } })).status,
    200,
  );
  assert.equal(pitrOn, true);
  assert.equal(
    (await call('/api/projects/demo/pitr/restore', { method: 'POST', cookie: member, body: { time: 'nope' } })).status,
    400,
  );
  // Recovery runs to the millisecond: a finer moment is refused, not cut to an earlier one.
  const fine = await call('/api/projects/demo/pitr/restore', {
    method: 'POST',
    cookie: member,
    body: { time: '2026-12-09T10:39:27.123456Z' },
  });
  assert.equal(fine.json.code, 'PITR_TIME_PRECISION');
  const period = await call('/api/projects/demo/pitr/restore', {
    method: 'POST',
    cookie: member,
    body: { time: '2026-12-09T10:39:27.123000Z', generation: '../x' },
  });
  assert.equal(period.json.code, 'PITR_GENERATION_INVALID', 'trailing zeros are fine; the period is checked');
});

test('restore drill: guards, key handling, report, cancel, history, monthly schedule, MCP', async () => {
  const view = async () => (await call('/api/restore-drill', { cookie: admin })).json;
  const done = () => waitFor(async () => !(await view()).running, 20_000);
  const run = (body: Record<string, unknown>) =>
    call('/api/restore-drill/run', { method: 'POST', cookie: admin, body });
  assert.equal((await call('/api/restore-drill', { cookie: member })).status, 403);
  assert.equal((await call('/api/restore-drill/run', { method: 'POST', cookie: member, body: {} })).status, 403);
  const v0 = await view();
  assert.equal(v0.monthly, false);
  assert.equal(v0.hasKey, false);
  assert.equal(v0.last, null);
  assert.equal(v0.running, null);
  assert.equal(v0.runbookUrl, 'https://hangar.borao.dev/docs/disaster-recovery');
  // Monthly runs need a key kept on the server; a run needs a key.
  assert.equal(
    (await call('/api/restore-drill/settings', { method: 'PUT', cookie: admin, body: { monthly: true } })).status,
    400,
  );
  const KEY = 'AGE-SECRET-KEY-1DRILLTESTKEYQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ';
  // Without backup storage: said first, before any key is asked for.
  for (const body of [{}, { identity: KEY }]) {
    const nc = await run(body);
    assert.equal(nc.status, 400);
    assert.equal(nc.json.code, 'BACKUPS_NOT_CONFIGURED');
  }
  // "Back up all now" without storage: refused once, nothing is attempted.
  const before = agentCalls.length;
  const nn = await call('/api/backups/run-nightly', { method: 'POST', cookie: admin });
  assert.equal(nn.status, 409);
  assert.equal(nn.json.code, 'BACKUPS_NOT_CONFIGURED');
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(
    agentCalls.slice(before).filter((x) => /backup/.test(x) && !x.endsWith(' /backup/status')),
    [],
  );

  // Backups of everything there is, an app added after the registry backup,
  // and a channel for the backup events.
  backupConfigured = true;
  assert.equal((await run({})).json.code, 'DRILL_KEY_REQUIRED');
  const wdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  const P = '2026-12-10/003000Z';
  const ins = wdb.prepare(
    `INSERT INTO backups (project_slug, prefix, status, trigger, bytes, finished_at) VALUES (?, ?, 'ok', 'nightly', 5000, datetime('now'))`,
  );
  ins.run('_hangar', `_hangar/${P}`);
  const projects = (
    wdb.prepare(`SELECT slug FROM projects WHERE status IN ('running', 'stopped', 'error')`).all() as { slug: string }[]
  ).map((r) => r.slug);
  const services = (
    wdb.prepare(`SELECT slug FROM services WHERE status IN ('running', 'stopped', 'error')`).all() as { slug: string }[]
  ).map((r) => r.slug);
  for (const p of projects) ins.run(p, `${p}/${P}`);
  for (const sv of services) ins.run(`svc:${sv}`, `_services/${sv}/${P}`);
  assert.ok(projects.includes('demo'));
  wdb
    .prepare(
      `INSERT INTO apps (slug, name, repo_url, port_a, port_b, status) VALUES ('drillnew', 'Drill New', '', 61901, 61902, 'new')`,
    )
    .run();
  // Two apps with persistent folders: one backed up, one deployed without a
  // backup of them. A backup from before the app is not its own.
  wdb
    .prepare(
      `INSERT INTO apps (slug, name, repo_url, port_a, port_b, status, folders, live_deployment_id) VALUES
         ('drillkeep', 'Drill Keep', 'acme/keep', 61903, 61904, 'live', '["/data"]', 1),
         ('drillgap', 'Drill Gap', 'acme/gap', 61905, 61906, 'live', '["/data"]', 1)`,
    )
    .run();
  ins.run('app:drillkeep', `_apps/drillkeep/${P}`);
  wdb
    .prepare(
      `INSERT INTO backups (project_slug, prefix, status, trigger, bytes, started_at) VALUES ('app:drillgap', '_apps/drillgap/2025-01-01/003000Z', 'ok', 'nightly', 1, '2025-01-01 00:30:00')`,
    )
    .run();
  const ch = await call('/api/notifications/channels', {
    method: 'POST',
    cookie: admin,
    body: {
      type: 'webhook',
      name: 'Drill',
      config: { url: `http://127.0.0.1:${GITHUB_PORT}/hooks/drill` },
      events: ['backup_failed', 'backup_ok'],
    },
  });
  assert.equal(ch.status, 200, ch.text);

  // Not enough disk on a server: refused before anything starts there.
  drillDiskOk = false;
  drillCalls.length = 0;
  const full = await run({ identity: KEY });
  assert.equal(full.status, 409);
  assert.equal(full.json.code, 'DRILL_PREFLIGHT_FAILED');
  assert.match(full.json.params.detail, /free on disk/);
  assert.ok(drillCalls.some((c) => c.url === '/drill/preflight'));
  assert.ok(!drillCalls.some((c) => c.url === '/drill/begin'));
  assert.equal((await view()).running, null);
  drillDiskOk = true;

  // A run with a pasted key; items wait at the gate.
  let open!: () => void;
  drillGate = new Promise<void>((r) => (open = r));
  drillCalls.length = 0;
  const start = await run({ identity: KEY });
  assert.equal(start.status, 202, start.text);
  assert.ok(start.json.running);
  const pre = drillCalls.find((c) => c.url === '/drill/preflight')!.body;
  assert.ok(pre.items.some((i: { kind: string; bytes: number }) => i.kind === 'project' && i.bytes === 5000));
  // One drill at a time, and no verification alongside it.
  const twice = await run({ identity: KEY });
  assert.equal(twice.status, 409);
  assert.equal(twice.json.code, 'DRILL_ALREADY_RUNNING');
  const vr = await call('/api/backup-verify/run', { method: 'POST', cookie: admin, body: { identity: KEY } });
  assert.equal(vr.status, 409);
  assert.equal(vr.json.code, 'VERIFY_DRILL_RUNNING');
  await waitFor(() => drillCalls.some((c) => c.url === '/drill/registry'));
  const reg = drillCalls.find((c) => c.url === '/drill/registry')!.body;
  // The key goes to the agent for this run only.
  assert.equal(reg.identity, KEY);
  assert.equal(reg.source, `_hangar/${P}`);
  assert.equal(
    reg.live.counts.projects,
    projects.length +
      (
        wdb.prepare(`SELECT count(*) AS n FROM projects WHERE status NOT IN ('running', 'stopped', 'error')`).get() as {
          n: number;
        }
      ).n,
  );
  assert.ok(reg.live.apps.some((a: { slug: string; repo: boolean }) => a.slug === 'drillnew' && a.repo === false));
  const prog = (await view()).running;
  assert.equal(prog.done, 0);
  assert.equal(prog.total, 1 + projects.length + services.length + reg.live.apps.length);
  assert.match(prog.current, /Hangar registry/);
  open();
  drillGate = null;
  await done();
  const rep = (await view()).last;
  const item = (k: string) => rep.items.find((i: { key: string }) => i.key === k);
  assert.equal(rep.keySource, 'pasted');
  assert.equal(rep.trigger, 'manual');
  assert.equal(rep.by, 'admin@example.com');
  assert.equal(rep.level, 'error');
  assert.equal(item('registry').level, 'ok');
  assert.equal(item('registry').ranOn, item('registry').server);
  assert.equal(item('project:demo').level, 'ok');
  assert.equal(item('project:demo').source, `demo/${P}`);
  assert.deepEqual(item('project:demo').durations, { downloadMs: 1200, decryptMs: 300, restoreMs: 4500 });
  assert.equal(item('app:drillnew').level, 'error');
  assert.match(item('app:drillnew').checks[0].detail, /not in the Hangar backup/);
  const itemCalls = drillCalls.filter((c) => c.url === '/drill/item');
  assert.equal(itemCalls.length, projects.length + services.length + 1);
  // Persistent folders: opened next to the check that the app can be rebuilt.
  assert.deepEqual(itemCalls.find((c) => c.body.item.kind === 'app')!.body.item, {
    kind: 'app',
    slug: 'drillkeep',
    source: `_apps/drillkeep/${P}`,
    live: true,
  });
  assert.ok(pre.items.some((i: { kind: string; bytes: number }) => i.kind === 'app' && i.bytes === 5000));
  const names = (k: string) => item(k).checks.map((c: { name: string }) => c.name);
  assert.ok(names('app:drillkeep').includes('source') && names('app:drillkeep').includes('database'));
  assert.equal(item('app:drillkeep').durations.restoreMs, 4500);
  assert.equal(item('app:drillgap').level, 'error');
  assert.match(JSON.stringify(item('app:drillgap').checks), /the files in its persistent folders/);
  assert.ok(itemCalls.every((c) => c.body.identity === KEY && c.body.item.live === true && c.body.id === rep.id));
  assert.equal(drillCalls.filter((c) => c.url === '/drill/begin').length, 1);
  assert.equal(drillCalls.filter((c) => c.url === '/drill/end').length, 1);
  assert.ok(rep.estimate.totalMs > 0);
  assert.equal(rep.estimate.servers[0].main, true);
  assert.match(rep.summary, /Estimated total restore time: ~/);
  assert.equal(rep.space[0].free, 80e9);
  // A failed drill goes to the backup channels.
  await waitFor(() =>
    hookCalls.some((h) => h.path === '/hooks/drill' && /Restore drill: \d+ errors?/.test(JSON.stringify(h.body))),
  );

  // The pasted key is not kept anywhere: not in the registry, the audit log,
  // the database files or the API.
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { readOnly: true, timeout: 10_000 });
  assert.equal(
    (rdb.prepare(`SELECT count(*) AS n FROM kv WHERE value LIKE '%DRILLTESTKEY%'`).get() as { n: number }).n,
    0,
  );
  assert.equal(
    (
      rdb
        .prepare(`SELECT count(*) AS n FROM audit WHERE detail LIKE '%DRILLTESTKEY%' OR target LIKE '%DRILLTESTKEY%'`)
        .get() as { n: number }
    ).n,
    0,
  );
  assert.ok(
    (rdb.prepare(`SELECT count(*) AS n FROM audit WHERE action = 'backup.drill'`).get() as { n: number }).n >= 1,
  );
  rdb.close();
  for (const f of ['hangar.db', 'hangar.db-wal'])
    if (fs.existsSync(path.join(dir, f))) assert.ok(!fs.readFileSync(path.join(dir, f)).includes('DRILLTESTKEY'), f);
  const after = await call('/api/restore-drill', { cookie: admin });
  assert.doesNotMatch(after.text, /DRILLTESTKEY/);
  assert.equal(after.json.hasKey, false);

  // Verification opens them too (and not the backup of the earlier app of that name).
  const vrun = await call('/api/backup-verify/run', { method: 'POST', cookie: admin, body: { identity: KEY } });
  assert.equal(vrun.status, 202, vrun.text);
  const verified = async () => (await call('/api/backup-verify', { cookie: admin })).json;
  await waitFor(async () => !(await verified()).running, 20_000);
  assert.deepEqual(folderVerifies, [{ source: `_apps/drillkeep/${P}`, identity: KEY }]);
  const vres = (await verified()).results.find((x: { key: string }) => x.key === 'app:drillkeep');
  assert.deepEqual([vres.kind, vres.ok], ['app', true]);

  // Cancel: the item in progress is stopped, the rest skipped.
  wdb.prepare(`DELETE FROM apps WHERE slug LIKE 'drill%'`).run();
  drillGate = new Promise<void>((r) => (open = r));
  drillCalls.length = 0;
  assert.equal((await run({ identity: KEY })).status, 202);
  await waitFor(() => drillCalls.some((c) => c.url === '/drill/registry'));
  const cn = await call('/api/restore-drill/cancel', { method: 'POST', cookie: admin });
  assert.equal(cn.status, 200, cn.text);
  assert.equal(cn.json.running.cancelling, true);
  assert.deepEqual(drillCalls.find((c) => c.url === '/drill/cancel')!.body, { id: cn.json.running.id });
  open();
  drillGate = null;
  await done();
  const cr = (await view()).last;
  assert.equal(cr.level, 'cancelled');
  assert.ok(cr.items.some((i: { level: string }) => i.level === 'skipped'));
  assert.equal(drillCalls.filter((c) => c.url === '/drill/item').length, 0);
  assert.ok(drillCalls.some((c) => c.url === '/drill/end'));
  assert.equal((await call('/api/restore-drill/cancel', { method: 'POST', cookie: admin })).status, 409);

  // History: newest first, at most 10 kept; one report by id.
  for (let i = 0; i < 9; i++) {
    assert.equal((await run({ identity: KEY })).status, 202);
    await done();
  }
  const hv = await view();
  assert.equal(hv.history.length, 10);
  assert.equal(hv.keepReports, 10);
  assert.ok(['ok', 'warn'].includes(hv.history[0].level), hv.history[0].summary);
  assert.equal(hv.history.at(-1).id, cr.id);
  assert.ok(!hv.history.some((h: { id: string }) => h.id === rep.id), 'the oldest report dropped');
  assert.equal((await call(`/api/restore-drill/reports/${cr.id}`, { cookie: admin })).json.report.level, 'cancelled');
  assert.equal((await call('/api/restore-drill/reports/nope', { cookie: admin })).status, 404);

  // The key kept for the weekly verification: monthly runs allowed, MCP can start one.
  const KEY2 = 'AGE-SECRET-KEY-1STOREDDRILLKEYQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ';
  assert.equal(
    (
      await call('/api/backup-verify/settings', {
        method: 'PUT',
        cookie: admin,
        body: { weekly: true, identity: KEY2 },
      })
    ).status,
    200,
  );
  assert.equal((await view()).hasKey, true);
  const mon = await call('/api/restore-drill/settings', { method: 'PUT', cookie: admin, body: { monthly: true } });
  assert.equal(mon.status, 200, mon.text);
  assert.equal(mon.json.monthly, true);
  assert.ok(Date.parse(mon.json.nextMonthly) > Date.now());
  const atok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'drill' } })).json.token;
  const tool = async (args: Record<string, unknown>) =>
    (await mcp(atok, 'tools/call', { name: 'hangar_restore_drill', arguments: args })).json.result;
  const mr = JSON.parse((await tool({})).content[0].text);
  assert.equal(mr.monthly, true);
  assert.equal(mr.last.id, hv.history[0].id);
  drillCalls.length = 0;
  const ms = await tool({ action: 'start' });
  assert.ok(!ms.isError, JSON.stringify(ms));
  await done();
  const mrep = (await view()).last;
  assert.equal(mrep.trigger, 'mcp');
  assert.equal(mrep.keySource, 'stored');
  assert.equal(drillCalls.find((c) => c.url === '/drill/registry')!.body.identity, KEY2);
  // (The cancelled one is now the 11th: dropped.)
  assert.equal(
    JSON.parse((await tool({ action: 'report', report_id: mrep.id })).content[0].text).report.trigger,
    'mcp',
  );
  assert.ok((await tool({ action: 'report', report_id: cr.id })).isError);
  // Members do not get the tool.
  const mtok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'drill-m' } })).json
    .token;
  assert.ok(
    !(await mcp(mtok, 'tools/list')).json.result.tools.some((t: { name: string }) => t.name === 'hangar_restore_drill'),
  );
  // Without the stored key: no monthly run, MCP cannot start one.
  assert.equal(
    (
      await call('/api/backup-verify/settings', {
        method: 'PUT',
        cookie: admin,
        body: { weekly: false, removeKey: true },
      })
    ).status,
    200,
  );
  const nk = await view();
  assert.equal(nk.hasKey, false);
  assert.equal(nk.nextMonthly, null);
  assert.equal(
    (await call('/api/restore-drill/settings', { method: 'PUT', cookie: admin, body: { monthly: true } })).status,
    400,
  );
  const ns = await tool({ action: 'start' });
  assert.ok(ns.isError);
  assert.match(ns.content[0].text, /No backup key/);
  assert.equal(
    (await call('/api/restore-drill/settings', { method: 'PUT', cookie: admin, body: { monthly: false } })).json
      .monthly,
    false,
  );

  for (const t of (await call('/api/mcp/tokens', { cookie: admin })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: admin });
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens.filter(
    (x: { name: string }) => x.name === 'drill-m',
  ))
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
  await call(`/api/notifications/channels/${ch.json.channel.id}`, { method: 'DELETE', cookie: admin });
  wdb.prepare(`DELETE FROM backups WHERE prefix LIKE ?`).run(`%/${P}`);
  wdb.close();
  backupConfigured = false;
});

test('mcp: new tools - create project, auth config, permissions, URL check guard', async () => {
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'new' } })).json.token;
  const tool = async (name: string, args: Record<string, unknown>, t = tok) => {
    const r = await mcp(t, 'tools/call', { name, arguments: args });
    const res = r.json.result;
    return {
      error: res.isError === true,
      text: res.content[0].text as string,
      json: res.isError ? null : JSON.parse(res.content[0].text),
    };
  };
  const names = (await mcp(tok, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  assert.ok(
    !names.some((n: string) => n.startsWith('supabase_cloud_')) && !names.includes('hangar_uptime'),
    'admin-only tools hidden from members',
  );
  assert.ok(
    names.every((n: string) => /^(supabase|app|service|hangar)_/.test(n)),
    names.join(','),
  );

  // Members get no prompts (the move prompts are for admins).
  const prompts = (await mcp(tok, 'prompts/list')).json.result.prompts.map((p: { name: string }) => p.name);
  assert.deepEqual(prompts, []);
  const st = await tool('hangar_status', {});
  assert.ok(st.json.supabase_projects.some((p: { slug: string }) => p.slug === 'demo'));

  const created = await tool('supabase_create_project', {
    name: 'MCP proj',
    slug: 'mcpproj',
    domain: 'mcpproj.example.com',
  });
  assert.ok(!created.error, created.text);
  assert.equal(created.json.status, 'running');
  assert.equal(created.json.url, 'https://mcpproj.example.com');

  const before = settingsCalls.length;
  const auth = await tool('supabase_update_auth_config', {
    project: 'mcpproj',
    site_url: 'https://app.example.com',
    redirect_urls: ['https://app.example.com/**'],
    email_confirmation_required: false,
    rate_limits: { emails_per_hour: 500 },
    providers: { google: { enabled: true, client_id: 'gid', secret: 'gsecret' } },
  });
  assert.ok(!auth.error, auth.text);
  const sent = settingsCalls.slice(before).at(-1)!.values;
  assert.equal(sent.SITE_URL, 'https://app.example.com');
  assert.equal(sent.ADDITIONAL_REDIRECT_URLS, 'https://app.example.com/**');
  assert.equal(sent.ENABLE_EMAIL_AUTOCONFIRM, 'true');
  assert.equal(sent.GOOGLE_SECRET, 'gsecret');
  assert.equal(sent.RATE_LIMIT_EMAIL_SENT, '500');
  assert.equal('RATE_LIMIT_VERIFY' in sent, false);
  assert.doesNotMatch(auth.text, /gsecret/, 'secrets are not returned');

  // The URL check never reaches the server's own ports or private networks.
  for (const url of [
    'http://127.0.0.1:54000/api/state',
    'http://localhost/',
    'http://10.0.0.5/',
    'http://[::1]/',
    // IPv4-mapped IPv6 in both spellings, hex/decimal/short IPv4, metadata, ULA, NAT64.
    `http://[::ffff:127.0.0.1]:${CORE_PORT}/api/state`,
    `http://[::ffff:7f00:1]:${CORE_PORT}/api/state`,
    'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
    `http://0x7f.1:${CORE_PORT}/api/state`,
    `http://2130706433:${CORE_PORT}/api/state`,
    `http://127.1:${CORE_PORT}/api/state`,
    'http://169.254.169.254/latest/meta-data/',
    'http://metadata.google.internal/',
    'http://[fd00::1]/',
    'http://[64:ff9b::7f00:1]/',
    'ftp://example.com/',
    'https://example.com:22/',
  ]) {
    const r = await tool('hangar_check_url', { url });
    assert.ok(r.error, url);
    assert.match(r.text, /only public|does not resolve|invalid|http\(s\)|port/, url);
  }
  // A read-only token may GET and HEAD, never POST.
  const roTok = (
    await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'ro-check', readOnly: true } })
  ).json.token;
  const roPost = await tool('hangar_check_url', { url: 'https://example.com/', method: 'POST', body: 'x' }, roTok);
  assert.ok(roPost.error && /read-only/.test(roPost.text), roPost.text);
  assert.ok(
    /body is only sent with POST/.test(
      (await tool('hangar_check_url', { url: 'https://example.com/', method: 'GET', body: 'x' })).text,
    ),
  );

  assert.ok((await tool('supabase_delete_project', { project: 'mcpproj', confirm: 'nope' })).error);
  const del = await tool('supabase_delete_project', { project: 'mcpproj', confirm: 'mcpproj', skip_backup: true });
  assert.equal(del.json.deleted, true, del.text);
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
});

test('upload apps: no repo, files over MCP, archive with a token, deploy from the uploaded source', async () => {
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'up' } })).json.token;
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await mcp(tok, 'tools/call', { name, arguments: args });
    const res = r.json.result;
    return {
      error: res.isError === true,
      text: res.content[0].text as string,
      json: res.isError ? null : JSON.parse(res.content[0].text),
    };
  };
  const c = await tool('app_create', { slug: 'upapp', domain: 'upapp.example.com', supabase_project: 'demo' });
  assert.ok(!c.error, c.text);
  assert.equal(c.json.deployment_id, null, 'nothing to build yet');
  assert.equal(c.json.app.source.type, 'upload');

  const w = await tool('app_write_files', {
    app: 'upapp',
    files: [
      { path: 'package.json', content: '{}' },
      { path: 'node_modules/x/index.js', content: 'x' },
    ],
    deploy: true,
  });
  assert.ok(!w.error, w.text);
  assert.deepEqual(w.json.skipped, ['node_modules/x/index.js']);
  assert.equal(sourceWrites.at(-1)!.slug, 'upapp');
  assert.ok(w.json.deployment_id > 0);
  await waitApp('upapp', member, (j) => j.app.status === 'live');
  const dep = appDeploys.filter((d: any) => d.source === 'upload').at(-1) as any;
  assert.equal(dep.source, 'upload');
  assert.equal(dep.extraEnv.NEXT_PUBLIC_SUPABASE_URL, 'https://demo.example.com');

  // A laptop: tar | curl with the token, no session, no X-Hangar header.
  const res = await fetch(`http://127.0.0.1:${CORE_PORT}/api/apps/upapp/source/archive?deploy=1`, {
    method: 'PUT',
    headers: {
      'x-forwarded-host': 'panel.example.com',
      authorization: `Bearer ${tok}`,
      'content-type': 'application/gzip',
    },
    body: Buffer.from('fake-tgz'),
  });
  const j = await res.json();
  assert.equal(res.status, 200, JSON.stringify(j));
  assert.equal(j.count, 3);
  assert.ok(j.deployment_id > 0);
  assert.match(sourceWrites.at(-1)!.body.file, /^uploads\/[a-f0-9]+\.tgz$/);
  // Read-only tokens cannot upload.
  const ro = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'ro', readOnly: true } }))
    .json.token;
  const denied = await fetch(`http://127.0.0.1:${CORE_PORT}/api/apps/upapp/source/archive`, {
    method: 'PUT',
    headers: { 'x-forwarded-host': 'panel.example.com', authorization: `Bearer ${ro}` },
    body: 'x',
  });
  assert.equal(denied.status, 403);
  // Git apps refuse file writes.
  await tool('app_create', { slug: 'gitapp', repo_url: 'acme/web', domain: 'gitapp.example.com' });
  assert.match(
    (await tool('app_write_files', { app: 'gitapp', files: [{ path: 'a', content: 'b' }] })).text,
    /built from Git/,
  );
  await waitApp(
    'gitapp',
    member,
    (j) => j.app.status !== 'building' && !['queued', 'building'].includes(j.deployments[0]?.status),
  );
  await waitApp('upapp', member, (j) => !['queued', 'building'].includes(j.deployments[0]?.status));
  for (const s of ['upapp', 'gitapp'])
    await call(`/api/apps/${s}`, { method: 'DELETE', cookie: member, body: { confirm: s } });
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
});

test('security: new device/network login alert, MCP token end date and no-destructive, base image updates', async () => {
  // Telegram is set up by an earlier test; a login from a new device and network is reported.
  const inv = await call('/api/users/invite', { method: 'POST', cookie: admin, body: { email: 'sec@example.com' } });
  await call('/api/invites/accept', {
    method: 'POST',
    ip: '192.0.2.10',
    body: { token: inv.json.url.split('#token=')[1], password: 'sec-password-123' },
  });
  const before = tgMessages.length;
  assert.ok(!tgMessages.some((m) => /sec@example\.com/.test(m.text)), 'first login is only recorded');
  const l1 = await call('/api/login', {
    method: 'POST',
    ip: '203.0.113.50',
    body: { email: 'sec@example.com', password: 'sec-password-123' },
  });
  assert.equal(l1.status, 200, l1.text);
  // The alert is sent after the response (through the outbound URL guard): wait for it.
  const isAlert = (m: { text: string }) => /sec@example\.com/.test(m.text) && /from a new device/.test(m.text);
  await waitFor(() => tgMessages.slice(before).some(isAlert), 5000).catch(() => {});
  const alert = tgMessages.slice(before).find(isAlert);
  assert.ok(alert, JSON.stringify(tgMessages.slice(before)));
  assert.match(alert!.text, /203\.0\.113\.50/);
  // Same device (cookie) and same network: quiet.
  const seen = cookiesOf(l1.setCookie)['__Host-hangar_seen'];
  assert.ok(seen, l1.setCookie);
  assert.match(cookieOf(l1.setCookie), /hangar_session/, 'session cookie first');
  const n = tgMessages.length;
  await call('/api/login', {
    method: 'POST',
    ip: '203.0.113.77',
    cookie: seen,
    body: { email: 'sec@example.com', password: 'sec-password-123' },
  });
  assert.equal(tgMessages.slice(n).filter((m) => /sec@example\.com/.test(m.text)).length, 0, 'same device, same /24');
  // Same device, other network: reported.
  await call('/api/login', {
    method: 'POST',
    ip: '198.51.100.20',
    cookie: seen,
    body: { email: 'sec@example.com', password: 'sec-password-123' },
  });
  await waitFor(() => tgMessages.slice(n).some((m) => /from a new network/.test(m.text)), 5000).catch(() => {});
  assert.ok(tgMessages.slice(n).some((m) => /from a new network/.test(m.text)));
  assert.ok(
    (await call('/api/audit?kind=login&limit=10', { cookie: admin })).json.entries.some(
      (e: { action: string }) => e.action === 'login.new',
    ),
  );

  // MCP tokens: default unlimited; optional end date and no destructive tools.
  assert.equal(
    (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'bad', expiresDays: -1 } })).status,
    400,
  );
  const safe = (
    await call('/api/mcp/tokens', {
      method: 'POST',
      cookie: member,
      body: { name: 'safe', expiresDays: 30, noDestructive: true },
    })
  ).json.token;
  const names = (await mcp(safe, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  assert.ok(names.includes('supabase_create_project') && names.includes('app_write_files'));
  assert.ok(
    !names.includes('supabase_delete_project') && !names.includes('app_delete') && !names.includes('service_delete'),
  );
  const listed = (await call('/api/mcp/tokens', { cookie: member })).json.tokens.find(
    (t: { name: string }) => t.name === 'safe',
  );
  assert.equal(listed.noDestructive, true);
  assert.ok(listed.expiresAt);
  assert.equal(listed.expired, false);
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });

  // Base images: recorded at build, compared weekly (here: on demand).
  await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'Base', slug: 'baseapp', repoUrl: 'acme/web', domain: 'baseapp.example.com' },
  });
  await waitApp('baseapp', member, (j) => j.app.status === 'live');
  assert.equal((await call('/api/app-updates/check', { method: 'POST', cookie: member })).status, 403);
  const upd = (await call('/api/app-updates/check', { method: 'POST', cookie: admin })).json;
  assert.deepEqual(upd.apps.baseapp, [{ image: 'node:22-alpine', built: 'sha256:old', now: 'sha256:new' }]);
  await waitFor(() => tgMessages.some((m) => /base images/.test(m.text) && /baseapp/.test(m.text)), 5000).catch(
    () => {},
  );
  assert.ok(tgMessages.some((m) => /base images/.test(m.text) && /baseapp/.test(m.text)));
  assert.deepEqual((await call('/api/app-updates', { cookie: member })).json.apps.baseapp[0].image, 'node:22-alpine');
  await call('/api/apps/baseapp', { method: 'DELETE', cookie: member, body: { confirm: 'baseapp' } });
});

test('error alarms (5xx spike, error flood in logs) and the weekly report', async () => {
  await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Spiky', slug: 'spiky', repoUrl: 'acme/web', domain: 'spiky.example.com' },
  });
  await waitApp('spiky', admin, (j) => j.app.status === 'live');
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const minute = () => Math.floor(Date.now() / 60_000) * 60;

  // 5xx: 40 of 100 requests in the last minutes, nothing before -> one alarm.
  const spike = (m: { text: string }) => /Spiky/.test(m.text) && /5xx errors increased/.test(m.text);
  extraBuckets.push({ key: 'app-spiky', ts: minute(), n: 100, e4: 0, e5: 40, bytes: 0, api: {} });
  await waitFor(() => tgMessages.some(spike));
  const alarm = tgMessages.find(spike)!;
  assert.match(alarm.text, /<b>40<\/b> errors \/ 100 requests \(40%\)/);
  assert.match(alarm.text, /https:\/\/panel\.example\.com\/apps\/spiky\/stats/);
  await sleep(2500);
  assert.equal(tgMessages.filter(spike).length, 1, 'one message per incident, not one per check');
  // Lots of good requests: the rate drops, "back to normal" once.
  extraBuckets.push({ key: 'app-spiky', ts: minute(), n: 10_000, e4: 0, e5: 0, bytes: 0, api: {} });
  await waitFor(() => tgMessages.some((m) => /Spiky.*back to normal/s.test(m.text)));
  await sleep(1000);
  assert.equal(tgMessages.filter((m) => /Spiky.*back to normal/s.test(m.text)).length, 1);
  assert.equal(tgMessages.filter(spike).length, 1);

  // Logs: 25 error lines in the last minutes (old ones and noise do not count), samples escaped.
  const at = (s: number) => new Date(Date.now() - s * 1000).toISOString().replace('Z', '123456Z');
  fakeLogs.spiky = [
    `${at(3600)} Error: old one`,
    ...Array.from({ length: 24 }, (_, i) => `${at(100 - i)} Error: connect ECONNREFUSED 10.0.0.${i}:5432`),
    `${at(5)} TypeError: <b>x</b> is undefined`,
    `${at(4)} build finished, 0 errors`,
    `${at(3)} GET / 200`,
  ].join('\n');
  const flood = (m: { text: string }) => /Spiky/.test(m.text) && /more errors in the app's logs/.test(m.text);
  await waitFor(() => tgMessages.some(flood));
  const fl = tgMessages.find(flood)!;
  assert.match(fl.text, /<b>25<\/b> error lines/);
  assert.match(fl.text, /<code>TypeError: &lt;b&gt;x&lt;\/b&gt; is undefined<\/code>/);
  assert.equal((fl.text.match(/<code>/g) ?? []).length, 2, 'the same error with other numbers is one sample');
  assert.match(fl.text, /\/apps\/spiky\/logs/);
  await sleep(1500);
  assert.equal(tgMessages.filter(flood).length, 1);
  fakeLogs.spiky = '';
  await waitFor(() => tgMessages.some((m) => /Spiky.*the errors in the logs went down/s.test(m.text)));

  // Weekly report: admins only, one message with every section.
  assert.equal((await call('/api/notifications/weekly-report', { method: 'POST', cookie: member })).status, 403);
  assert.equal((await call('/api/notifications', { cookie: admin })).json.weeklyReport.tz, 'UTC');
  const sent = await call('/api/notifications/weekly-report', { method: 'POST', cookie: admin });
  assert.equal(sent.status, 200, sent.text);
  const reports = tgMessages.filter((m) => /Weekly report/.test(m.text));
  assert.equal(reports.length, 1);
  const r = reports[0].text;
  for (const part of [
    'Servers',
    'Main server: CPU 13% · RAM 38% · disk 30%',
    'Running',
    'Supabase:',
    'Apps:',
    'Backups',
    'Updates',
    'Last week',
    'Deploys:',
    'Most 5xx: Spiky 40',
    'https://panel.example.com',
  ])
    assert.ok(r.includes(part), `${part} in:\n${r}`);
  assert.ok(r.length < 4096);

  // The notification language (admin setting): Turkish once chosen, English again after.
  assert.equal(
    (await call('/api/notifications/locale', { method: 'PUT', cookie: admin, body: { locale: 'tr' } })).status,
    200,
  );
  try {
    const before = tgMessages.length;
    assert.equal((await call('/api/notifications/weekly-report', { method: 'POST', cookie: admin })).status, 200);
    const tr = tgMessages.slice(before).find((m) => /Haftalık rapor/.test(m.text));
    assert.ok(tr, 'the report in Turkish');
    for (const part of ['Sunucular', 'CPU %13 · RAM %38 · disk %30', 'Geçen hafta'])
      assert.ok(tr.text.includes(part), part);
    assert.doesNotMatch(tr.text, /Weekly report|Last week|report:/);
  } finally {
    await call('/api/notifications/locale', { method: 'PUT', cookie: admin, body: { locale: 'en' } });
  }
  const before = tgMessages.length;
  await call('/api/notifications/weekly-report', { method: 'POST', cookie: admin });
  assert.match(
    tgMessages
      .slice(before)
      .map((m) => m.text)
      .join('\n'),
    /Weekly report/,
  );
  await call('/api/apps/spiky', { method: 'DELETE', cookie: admin, body: { confirm: 'spiky' } });
});

async function waitFor(fn: () => boolean | Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('catch-all: unknown host names go to one app per server; the customer-domain API is gone', async () => {
  const siteOf = (domain: string) => proxySyncs.at(-1)!.find((x: any) => x.domain === domain);
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'SaaS', slug: 'saas', repoUrl: 'acme/saas', domain: 'saas.example.org' },
      })
    ).status,
    201,
  );
  await waitApp('saas', member, (j) => j.app.status === 'live');
  const d0 = (await call('/api/apps/saas', { cookie: member })).json;
  assert.equal(d0.app.catchAll, false);
  assert.equal(d0.catchAllStatus, null);
  assert.equal(siteOf('saas.example.org').catchAll, undefined);

  // On: the proxy gets it on the app's own site (and nothing of the old customer domains).
  assert.equal(
    (await call('/api/apps/saas', { method: 'PATCH', cookie: member, body: { catchAll: 'yes' } })).status,
    400,
  );
  const on = await call('/api/apps/saas', { method: 'PATCH', cookie: member, body: { catchAll: true } });
  assert.equal(on.status, 200, on.text);
  assert.equal(on.json.app.catchAll, true);
  await waitFor(() => siteOf('saas.example.org')?.catchAll === true);
  assert.ok(!proxySyncs.at(-1)!.some((x: any) => 'customDomains' in x || 'customTls' in x));
  await waitFor(async () => (await call('/api/apps/saas', { cookie: member })).json.catchAllStatus?.state === 'ok');

  // One per server, with a clear error naming the holder (create, update, MCP).
  const c2 = await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Other', slug: 'saas2', repoUrl: 'acme/web', domain: 'saas2.example.com', catchAll: true },
  });
  assert.equal(c2.status, 409, c2.text);
  assert.equal(c2.json.code, 'APP_CATCH_ALL_TAKEN');
  assert.deepEqual(c2.json.params, { holderName: 'SaaS', holderSlug: 'saas' });
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: admin,
        body: { name: 'Other', slug: 'saas2', repoUrl: 'acme/web', domain: 'saas2.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('saas2', admin, (j) => j.app.status === 'live');
  const taken = await call('/api/apps/saas2', { method: 'PATCH', cookie: admin, body: { catchAll: true } });
  assert.equal(taken.status, 409);
  assert.equal(taken.json.code, 'APP_CATCH_ALL_TAKEN');
  assert.deepEqual(taken.json.params, { holderName: 'SaaS', holderSlug: 'saas' });
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'ca' } })).json.token;
  const mu = (await mcp(tok, 'tools/call', { name: 'app_update', arguments: { app: 'saas2', catch_all: 'true' } })).json
    .result;
  assert.equal(mu.isError, true);
  assert.match(mu.content[0].text, /\(saas\)/);
  const mg = JSON.parse(
    (await mcp(tok, 'tools/call', { name: 'app_get', arguments: { app: 'saas' } })).json.result.content[0].text,
  );
  assert.equal(mg.catch_all, true);
  assert.equal(mg.custom_domains, undefined);
  const tools = (await mcp(tok, 'tools/list')).json.result.tools as { name: string; inputSchema: any }[];
  assert.ok(!tools.some((t) => t.name === 'app_custom_domains'));
  assert.equal(tools.find((t) => t.name === 'app_update')!.inputSchema.properties.catch_all.type, 'boolean');

  // The catch-all answers with the main domain's certificate: the domain stays while it is on.
  const rm = await call('/api/apps/saas', { method: 'PATCH', cookie: member, body: { domain: '' } });
  assert.equal(rm.status, 400);
  assert.equal(rm.json.code, 'APP_CATCH_ALL_DOMAIN_LOCKED');

  // The customer-domain API, its keys and tables are gone.
  const v1 = await fetch(`http://127.0.0.1:${CORE_PORT}/api/v1/apps/saas/custom-domains`, {
    headers: { 'x-forwarded-host': 'panel.example.com', authorization: `Bearer hgk_${'x'.repeat(43)}` },
  });
  assert.equal(v1.status, 401, 'no app keys: a session is needed');
  assert.equal((await call('/api/v1/apps/saas/custom-domains', { cookie: member })).status, 404);
  assert.equal((await call('/api/apps/saas/custom-domains', { cookie: member })).status, 404);
  assert.equal(
    (await call('/api/apps/saas/custom-domains', { method: 'POST', cookie: member, body: { domain: 'x.example.net' } }))
      .status,
    404,
  );
  const db = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
    .all()
    .map((r: any) => r.name);
  assert.ok(!tables.includes('app_custom_domains') && !tables.includes('app_api_keys'));
  const cols = db
    .prepare('PRAGMA table_info(apps)')
    .all()
    .map((r: any) => r.name);
  assert.ok(cols.includes('catch_all') && !cols.includes('custom_domain_tls'));
  db.close();

  for (const t of (await call('/api/mcp/tokens', { cookie: admin })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: admin });
  assert.equal(
    (await call('/api/apps/saas2', { method: 'DELETE', cookie: admin, body: { confirm: 'saas2' } })).status,
    200,
  );
});

test('servers: join over a WebSocket, answer requests, update, remove', async () => {
  assert.equal((await call('/api/servers', { method: 'POST', cookie: member, body: { name: 'x' } })).status, 403);
  assert.equal((await call('/api/servers', { method: 'POST', cookie: admin, body: { name: 'Bad Name' } })).status, 400);
  const add = await call('/api/servers', { method: 'POST', cookie: admin, body: { name: 'node-2' } });
  assert.equal(add.status, 200, add.text);
  const token: string = add.json.token;
  assert.match(
    add.json.command,
    /^curl -fsSL https:\/\/panel\.example\.com\/api\/nodes\/install\.sh \| sudo sh -s -- hgn_[\w-]{43}$/,
  );
  assert.equal((await call('/api/servers', { method: 'POST', cookie: admin, body: { name: 'node-2' } })).status, 409);

  // The script is public; the source needs the server's token.
  const base = `http://127.0.0.1:${CORE_PORT}/api/nodes`;
  const H = { 'x-forwarded-host': 'panel.example.com' };
  const script = await (await fetch(`${base}/install.sh`, { headers: H })).text();
  assert.match(script, /HANGAR_ROLE=node/);
  assert.match(script, /PANEL='https:\/\/panel\.example\.com'/);
  assert.equal((await fetch(`${base}/source.tgz`, { headers: H })).status, 401);
  assert.equal(
    (await fetch(`${base}/source.tgz`, { headers: { ...H, authorization: 'Bearer hgn_' + 'x'.repeat(43) } })).status,
    401,
  );
  const src = await fetch(`${base}/source.tgz`, { headers: { ...H, authorization: `Bearer ${token}` } });
  assert.equal(src.status, 200);
  assert.equal(src.headers.get('x-hangar-commit'), 'c'.repeat(40));
  assert.equal(await src.text(), 'tgz-bytes');

  const wsUrl = `ws://127.0.0.1:${CORE_PORT}/api/nodes/connect`;
  const closed = (ws: WebSocket) => new Promise<number>((r) => ws.addEventListener('close', (e) => r(e.code)));
  // A wrong token is refused.
  const bad = new WebSocket(wsUrl);
  bad.onopen = () => bad.send(JSON.stringify({ t: 'hello', token: 'hgn_' + 'y'.repeat(43) }));
  assert.equal(await closed(bad), 4401);

  // The node: answers the panel's requests like an agent.
  const seen: string[] = [];
  const bodies = new Map<string, any>();
  const probeOk = true;
  // A new, empty machine joined in place of a lost one.
  let freshNode = false;
  // The site lists its proxy got (`at`: the index in `seen`), and a look at
  // each request as it arrives.
  const nodeSites: { at: number; domains: string[] }[] = [];
  let onNodeReq: ((call: string) => void) | null = null;
  // Its proxy's confirmation that addresses are gone (nginx reloads after
  // the sync returns): the domains asked about, held back until released,
  // or failed as when the reload fails.
  const withdrawnAsks: string[][] = [];
  let withdrawHold: Promise<void> | null = null;
  let withdrawFails = '';
  const join = (tk = token) => {
    const ws = new WebSocket(wsUrl);
    const welcome = new Promise<string>((r) => {
      ws.onmessage = (ev) => {
        const m = JSON.parse(String(ev.data));
        if (m.t === 'welcome') r(m.name);
        if (m.t !== 'req') return;
        seen.push(`${m.method} ${m.path}`);
        if (m.body !== undefined) bodies.set(`${m.method} ${m.path}`, m.body);
        if (m.method === 'PUT' && m.path === '/proxy/sites')
          nodeSites.push({ at: seen.length - 1, domains: m.body.sites.map((x: { domain: string }) => x.domain) });
        onNodeReq?.(`${m.method} ${m.path}`);
        if (/^\/apps\/[^/]+\/folders$/.test(m.path))
          return ws.send(JSON.stringify({ t: 'res', id: m.id, status: 200, body: { folders: [] } }));
        if (m.path === '/proxy/withdrawn') {
          withdrawnAsks.push(m.body.domains);
          const reply = (status: number, body: unknown) =>
            ws.send(JSON.stringify({ t: 'res', id: m.id, status, body }));
          if (withdrawFails) return reply(500, { error: withdrawFails });
          if (withdrawHold) return void withdrawHold.then(() => reply(200, { confirmed: true }));
          return reply(200, { confirmed: true });
        }
        const host = {
          cpuPercent: 3,
          cpus: 2,
          memTotal: 4e9,
          memUsed: 2e9,
          memAvailable: 2e9,
          swapTotal: 0,
          swapUsed: 0,
          diskTotal: 8e10,
          diskUsed: 1e10,
          diskFree: 7e10,
          load: [0, 0, 0],
          uptimeSeconds: 9,
        };
        const body: any = m.path.endsWith('/pitr/restore')
          ? // Its report quotes a database log line with a (synthetic) password.
            {
              slug: m.body.target,
              recoveredTo: m.body.time ?? '2026-12-12T10:00:00.000Z',
              report: ['base backup 2026-12-12', 'db log: connection "password=SYNTH-LOWER-SECRET-9"'],
            }
          : m.path === '/system/host'
            ? host
            : m.path === '/system'
              ? { host, groups: [{ type: 'other', name: 'patio', memBytes: 1e8, cpu: 1, containers: 1 }] }
              : m.path === '/hangar/node-update'
                ? { started: true }
                : m.path.startsWith('/ports/')
                  ? { free: true }
                  : m.path === '/stats'
                    ? { 'app:farapp': { memBytes: 5e7, cpu: 1, services: {} } }
                    : m.path === '/services'
                      ? { services: freshNode ? [] : ['farsvc'] }
                      : m.path === '/projects'
                        ? { projects: freshNode ? [] : ['farproj'] }
                        : m.path === '/containers' || (m.method === 'GET' && m.path === '/services/farsvc')
                          ? { containers: [] }
                          : m.path === '/maintenance/cleanup'
                            ? { freed: 1024, report: [], at: new Date().toISOString() }
                            : m.path === '/uptime/probe'
                              ? probeOk
                                ? { ok: true, ms: 12, code: 200, error: '' }
                                : { ok: false, ms: 15000, code: null, error: 'No answer within 15 s' }
                              : // Its env files (a stray slug too: the core keeps only what it asked for).
                                m.path === '/backup/env-files'
                                ? {
                                    apps: { farapp: 'A=1\n', stray: 'X=9\n' },
                                    services: { farsvc: 'REDIS_PASSWORD=pw\n' },
                                  }
                                : m.path === '/restore/env-files'
                                  ? { apps: { farapp: 'written' }, services: { farsvc: 'staged' } }
                                  : // Upload apps' code: encrypted to the bucket by the server itself, and put back when it is rebuilt.
                                    m.path === '/backup/app-sources'
                                    ? {
                                        uploaded: { farapp: 4321 },
                                        missing: [],
                                        skipped: {},
                                        failed: {},
                                        limit: 300 * 1024 * 1024,
                                      }
                                    : m.path === '/restore/app-sources'
                                      ? {
                                          written: Object.fromEntries(
                                            Object.entries(m.body.sources).map(([k, v]) => [k, (v as string[])[0]]),
                                          ),
                                          present: [],
                                          failed: {},
                                        }
                                      : // Restore drill: its own part (the service that lives there).
                                        m.path === '/drill/preflight'
                                        ? {
                                            ok: true,
                                            free: 7e10,
                                            total: 8e10,
                                            needed: 1e9,
                                            reserve: 4e9,
                                            busy: false,
                                            docker: true,
                                            images: ['redis:8-alpine'],
                                            missingImages: ['redis:8-alpine'],
                                          }
                                        : m.path === '/drill/item'
                                          ? {
                                              level: 'ok',
                                              checks: [
                                                {
                                                  name: 'dump.rdb',
                                                  level: 'ok',
                                                  detail: 'loaded into a temporary Redis',
                                                },
                                              ],
                                              durations: { downloadMs: 10, decryptMs: 5, restoreMs: 20 },
                                              bytes: 100,
                                              backupAt: null,
                                              live: m.body.item.live,
                                            }
                                          : {};
        ws.send(JSON.stringify({ t: 'res', id: m.id, status: 200, body }));
      };
    });
    ws.onopen = () =>
      ws.send(
        JSON.stringify({
          t: 'hello',
          token: tk,
          info: {
            hostname: 'host-2',
            arch: 'x64',
            cpus: 2,
            memTotal: 4e9,
            commit: 'old',
            version: '0.1.0',
            proxyMode: 'nginx',
            ipv4: '198.51.100.9',
            ipv6: null,
            evil: 'x'.repeat(9999),
          },
        }),
      );
    return { ws, welcome };
  };
  let { ws, welcome } = join();
  assert.equal(await welcome, 'node-2');
  // The server learns where alerts go (it watches the main server on its own).
  await waitFor(() => bodies.has('PUT /alerts/settings'));
  // Uptime: every server checks; down only when none reaches it, partial when some do.
  const um = await call('/api/uptime', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Multi', url: `http://127.0.0.1:${GITHUB_PORT}/ok`, interval: 60 },
  });
  assert.ok(um.status < 300, um.text);
  await waitFor(
    async () =>
      ((await call('/api/uptime', { cookie: admin })).json.monitors.find((x: { name: string }) => x.name === 'Multi')
        ?.locations?.length ?? 0) === 2,
  );
  const mm = (await call('/api/uptime', { cookie: admin })).json.monitors.find(
    (x: { name: string }) => x.name === 'Multi',
  );
  assert.equal(mm.state, 'up');
  assert.deepEqual(
    mm.locations.map((l: { server: string; ok: boolean }) => [l.server, l.ok]),
    [
      ['Main server', true],
      ['node-2', true],
    ],
  );
  assert.ok(seen.includes('POST /uptime/probe'));
  await waitFor(
    () => (bodies.get('PUT /alerts/settings')?.monitors ?? []).some((x: { name: string }) => x.name === 'Multi'),
    5000,
  );
  await call(`/api/uptime/${um.json.monitor?.id ?? mm.id}`, { method: 'DELETE', cookie: admin });
  const alerts = bodies.get('PUT /alerts/settings');
  const tgId = (await call('/api/notifications', { cookie: admin })).json.channels.find(
    (c: any) => c.type === 'telegram',
  ).id;
  assert.deepEqual(alerts.channels, [
    {
      type: 'telegram',
      token: '123456:ABCdefGHIjklMNOpqrSTUvwxYZ0123456789',
      chatId: '4242',
      id: tgId,
      name: 'Ops',
      events: ['servers', 'down'],
    },
  ]);
  // The older shape too (an agent not yet updated).
  assert.deepEqual(alerts.telegram, { token: '123456:ABCdefGHIjklMNOpqrSTUvwxYZ0123456789', chatId: '4242' });
  assert.equal(alerts.enabled, true);
  assert.equal(alerts.self, 'node-2');
  assert.equal(alerts.panelUrl, PANEL);
  assert.equal(alerts.mainName, 'panel.example.com');
  // ... and again when the channels change: other types go too (not e-mail,
  // not a channel without "servers"/"down", not one switched off).
  bodies.delete('PUT /alerts/settings');
  const extra: number[] = [];
  for (const body of [
    {
      type: 'ntfy',
      name: 'Telefon',
      config: { server: `http://127.0.0.1:${GITHUB_PORT}/hooks/ntfy`, topic: 'ops' },
      events: ['servers'],
    },
    { type: 'webhook', name: 'Quota', config: { url: `http://127.0.0.1:${GITHUB_PORT}/hooks/q` }, events: ['quota'] },
    { type: 'email', name: 'Team', config: { to: 'ops@example.com' }, events: ['servers'] },
    {
      type: 'discord',
      name: 'Disabled',
      config: { url: `http://127.0.0.1:${GITHUB_PORT}/hooks/discord/api/webhooks/1/x` },
      events: ['servers'],
      enabled: false,
    },
  ]) {
    const r = await call('/api/notifications/channels', { method: 'POST', cookie: admin, body });
    assert.equal(r.status, 200, r.text);
    extra.push(r.json.channel.id);
  }
  await waitFor(() => (bodies.get('PUT /alerts/settings')?.channels ?? []).length === 2);
  assert.deepEqual(bodies.get('PUT /alerts/settings').channels[1], {
    type: 'ntfy',
    server: `http://127.0.0.1:${GITHUB_PORT}/hooks/ntfy`,
    topic: 'ops',
    id: extra[0],
    name: 'Telefon',
    events: ['servers'],
  });
  for (const id of extra) await call(`/api/notifications/channels/${id}`, { method: 'DELETE', cookie: admin });
  const evs = (await call('/api/notifications', { cookie: admin })).json.events.map((e: any) => e.key);
  await call(`/api/notifications/channels/${tgId}`, {
    method: 'PUT',
    cookie: admin,
    body: { events: evs.filter((k: string) => k !== 'servers' && k !== 'down' && k !== 'deploy_failed') },
  });
  await waitFor(
    () =>
      bodies.get('PUT /alerts/settings')?.enabled === false && bodies.get('PUT /alerts/settings').channels.length === 0,
  );
  await call(`/api/notifications/channels/${tgId}`, {
    method: 'PUT',
    cookie: admin,
    body: { events: evs.filter((k: string) => k !== 'deploy_failed') },
  });
  await waitFor(() => bodies.get('PUT /alerts/settings')?.enabled === true);

  // The main server watches it: a quick reconnect (its own update) is quiet,
  // a longer outage is reported once, and so is the way back.
  const tgBefore = tgMessages.length;
  ws.close();
  ({ ws, welcome } = join());
  await welcome;
  await new Promise((r) => setTimeout(r, 3500));
  assert.equal(
    tgMessages.slice(tgBefore).filter((m) => /node-2/.test(m.text)).length,
    0,
    'quick reconnect is not reported',
  );
  ws.close();
  await waitFor(() => tgMessages.slice(tgBefore).some((m) => /Server unreachable: node-2/.test(m.text)));
  const lost = tgMessages.slice(tgBefore).find((m) => /Server unreachable: node-2/.test(m.text))!;
  assert.match(lost.text, /Not connected to the panel for /);
  assert.match(lost.text, /198\.51\.100\.9|127\.0\.0\.1/);
  ({ ws, welcome } = join());
  await welcome;
  await waitFor(() => tgMessages.slice(tgBefore).some((m) => /node-2 is connected to the panel again/.test(m.text)));
  assert.equal(tgMessages.slice(tgBefore).filter((m) => /node-2/.test(m.text)).length, 2, 'one message each way');
  const list = (await call('/api/servers', { cookie: admin })).json;
  assert.ok(list.main.host, 'the main server is listed with its metrics');
  const s = list.servers.find((x: { name: string }) => x.name === 'node-2');
  assert.equal(s.online, true);
  assert.equal(s.info.arch, 'x64');
  assert.equal(s.info.evil, undefined);
  assert.equal(s.host.cpus, 2);
  assert.equal(s.upToDate, false);
  assert.ok(seen.includes('GET /system/host'));
  assert.equal((await call('/api/servers', { cookie: member })).status, 403);

  const up = await call(`/api/servers/${s.id}/update`, { method: 'POST', cookie: admin });
  assert.equal(up.status, 200, up.text);
  assert.ok(seen.includes('POST /hangar/node-update'));

  // Placement: an app and a service on the joined server; their calls go there.
  assert.deepEqual(
    (await call('/api/servers/choices', { cookie: member })).json.servers.map((x: { name: string }) => x.name),
    ['node-2'],
  );
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: admin,
        body: { name: 'Far', slug: 'farapp', domain: 'far.example.com', server: 'nope' },
      })
    ).status,
    400,
  );
  const fa = await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Far', slug: 'farapp', domain: 'far.example.com', server: 'node-2' },
  });
  assert.equal(fa.status, 201, fa.text);
  assert.equal(fa.json.app.serverName, 'node-2');
  assert.ok(
    seen.some((x) => x.startsWith('GET /ports/')),
    'ports are checked on that server',
  );
  seen.length = 0;
  assert.equal(
    (await call('/api/apps/farapp/env', { method: 'PUT', cookie: admin, body: { values: { A: '1' } } })).status,
    200,
  );
  assert.ok(seen.includes('PUT /apps/farapp/env'), seen.join(','));
  // Path routes only on the same server: refused for a domain served elsewhere,
  // and switched off (and not sent to either server) when the owner moves.
  await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Near site', slug: 'nearsite', repoUrl: 'acme/static-site', domain: 'nearsite.example.com' },
  });
  await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Near API', slug: 'nearapi', repoUrl: 'acme/web', domain: 'nearapi.example.com' },
  });
  await waitApp('nearsite', admin, (j) => j.app.status === 'live');
  await waitApp('nearapi', admin, (j) => j.app.status === 'live');
  const farRoute = await call('/api/apps/nearapi/routes', {
    method: 'PUT',
    cookie: admin,
    body: { routes: [{ domain: 'far.example.com', pathPrefix: '/api/' }] },
  });
  assert.equal(farRoute.status, 400);
  assert.equal(farRoute.json.code, 'ROUTE_OWNER_OTHER_SERVER');
  assert.equal(
    (
      await call('/api/apps/nearapi/routes', {
        method: 'PUT',
        cookie: admin,
        body: { routes: [{ domain: 'nearsite.example.com', pathPrefix: '/api/' }] },
      })
    ).status,
    200,
  );
  assert.equal(proxySyncs.at(-1)!.find((x: any) => x.domain === 'nearsite.example.com').routes.length, 1);
  const wdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  wdb.exec('PRAGMA busy_timeout = 5000');
  wdb.prepare('UPDATE apps SET server_id = ? WHERE slug = ?').run(s.id, 'nearsite');
  bodies.delete('PUT /proxy/sites');
  assert.equal(
    (await call('/api/apps/nearapi', { method: 'PATCH', cookie: admin, body: { proxyTimeout: 600 } })).status,
    200,
  );
  const moved = (await call('/api/apps/nearapi/routes', { cookie: admin })).json.routes[0];
  assert.equal(moved.state, 'other_server');
  assert.match(moved.message, /is on another server/);
  await waitFor(() => bodies.has('PUT /proxy/sites'));
  const there = bodies.get('PUT /proxy/sites').sites.find((x: any) => x.domain === 'nearsite.example.com');
  assert.ok(there, 'the owner is served by its new server');
  assert.equal(there.routes, undefined, 'without the route of an app on another server');
  assert.equal(
    proxySyncs.at(-1)!.find((x: any) => x.domain === 'nearsite.example.com'),
    undefined,
  );
  wdb.prepare('UPDATE apps SET server_id = NULL WHERE slug = ?').run('nearsite');
  wdb.close();
  assert.equal(
    (await call('/api/apps/nearapi', { method: 'PATCH', cookie: admin, body: { proxyTimeout: null } })).status,
    200,
  );
  assert.equal((await call('/api/apps/nearapi/routes', { cookie: admin })).json.routes[0].state, 'ok');
  for (const x of ['nearapi', 'nearsite'])
    assert.equal((await call(`/api/apps/${x}`, { method: 'DELETE', cookie: admin, body: { confirm: x } })).status, 200);
  const fs1 = await call('/api/services', {
    method: 'POST',
    cookie: admin,
    body: { template: 'redis', slug: 'farsvc', server: 'node-2' },
  });
  assert.ok(fs1.status < 300, fs1.text);
  await waitFor(() => seen.includes('POST /services/farsvc'));
  // The registry backup takes the joined server's env files too: asked for
  // exactly its slugs, passed to the main agent for the same tarball.
  const hangarRun = async () => {
    const n = hangarBackups.length;
    assert.equal((await call('/api/backups/run-nightly', { method: 'POST', cookie: admin })).status, 202);
    await waitFor(() => hangarBackups.length > n, 20_000);
    let last: any;
    await waitFor(async () => {
      const g = (await call('/api/backup-settings', { cookie: admin })).json;
      last = g.hangar;
      return !g.running && last?.status !== 'running';
    }, 20_000);
    return { body: hangarBackups.at(-1), row: last };
  };
  backupConfigured = true;
  const online = await hangarRun();
  assert.deepEqual(bodies.get('POST /backup/env-files'), { apps: ['farapp'], services: ['farsvc'] });
  assert.deepEqual(online.body.servers, [
    { name: 'node-2', apps: { farapp: 'A=1\n' }, services: { farsvc: 'REDIS_PASSWORD=pw\n' } },
  ]);
  // farapp is an upload app (no Git repo): the server uploads its code
  // itself, under the prefix the core then gives the main agent.
  assert.match(online.body.prefix, /^_hangar\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/);
  assert.deepEqual(bodies.get('POST /backup/app-sources'), {
    apps: ['farapp'],
    prefix: online.body.prefix,
    server: 'node-2',
  });
  assert.deepEqual(online.body.sources, { 'node-2': ['farapp'] });
  assert.equal(online.row.status, 'ok');
  assert.equal(online.row.message, '');
  // Restore drill: the joined server opens its own service's backup and
  // compares it with the live one there.
  const xdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  xdb
    .prepare(
      `INSERT INTO backups (project_slug, prefix, status, trigger, bytes) VALUES ('svc:farsvc', '_services/farsvc/2026-12-10/003000Z', 'ok', 'nightly', 100)`,
    )
    .run();
  xdb.close();
  backupConfigured = true;
  const drillRun = async () => {
    const r = await call('/api/restore-drill/run', {
      method: 'POST',
      cookie: admin,
      body: { identity: 'AGE-SECRET-KEY-1NODEDRILLKEY' },
    });
    assert.equal(r.status, 202, r.text);
    await waitFor(async () => !(await call('/api/restore-drill', { cookie: admin })).json.running, 20_000);
    return (await call('/api/restore-drill', { cookie: admin })).json.last;
  };
  // That backup has farapp's code next to it: the drill finds it.
  drillSourceMarkers = ['servers/node-2/apps/farapp/source'];
  const d1 = await drillRun();
  const farApp1 = d1.items.find((i: { key: string }) => i.key === 'app:farapp');
  assert.deepEqual(
    farApp1.checks.find((c: { name: string }) => c.name === 'source'),
    { name: 'source', level: 'ok', detail: 'the uploaded code is in the backup' },
  );
  drillSourceMarkers = [];
  const far1 = d1.items.find((i: { key: string }) => i.key === 'service:farsvc');
  assert.equal(far1.server, 'node-2');
  assert.equal(far1.ranOn, 'node-2');
  assert.equal(far1.level, 'ok', JSON.stringify(far1));
  assert.equal(bodies.get('POST /drill/item').item.live, true);
  assert.equal(bodies.get('POST /drill/item').identity, 'AGE-SECRET-KEY-1NODEDRILLKEY');
  assert.ok(
    seen.includes('POST /drill/preflight') && seen.includes('POST /drill/begin') && seen.includes('POST /drill/end'),
  );
  assert.deepEqual(d1.space.find((x: { server: string }) => x.server === 'node-2').missingImages, ['redis:8-alpine']);
  assert.ok(d1.estimate.servers.some((x: { name: string; main: boolean }) => x.name === 'node-2' && !x.main));
  // A disconnected server does not fail it: the rest is backed up, the row says what is missing.
  ws.close();
  await waitFor(
    async () =>
      !(await call('/api/servers', { cookie: admin })).json.servers.find((x: { name: string }) => x.name === 'node-2')
        .online,
  );
  const offline = await hangarRun();
  assert.deepEqual(offline.body.servers, []);
  assert.deepEqual(offline.body.sources, {});
  assert.equal(offline.row.status, 'ok');
  assert.match(
    offline.row.message,
    /server node-2 is not connected: the env files of its 1 apps and 1 services and the uploaded code of 1 apps are not in this backup/,
  );
  // While it is gone, the main server opens that backup instead (no live comparison).
  drillCalls.length = 0;
  const d2 = await drillRun();
  const far2 = d2.items.find((i: { key: string }) => i.key === 'service:farsvc');
  assert.notEqual(far2.ranOn, 'node-2');
  assert.equal(far2.level, 'warn');
  assert.match(far2.checks[0].detail, /node-2 is not connected: the backup was opened on the main server/);
  // Without its code in that backup: a warning, as before.
  const farApp2 = d2.items
    .find((i: { key: string }) => i.key === 'app:farapp')
    .checks.find((c: { name: string }) => c.name === 'source');
  assert.equal(farApp2.level, 'warn');
  assert.match(farApp2.detail, /the uploaded code is not in this backup \(was node-2/);
  assert.equal(drillCalls.find((c) => c.url === '/drill/item' && c.body.item.slug === 'farsvc')!.body.item.live, false);
  backupConfigured = false;
  const ydb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  ydb.prepare(`DELETE FROM backups WHERE prefix = '_services/farsvc/2026-12-10/003000Z'`).run();
  ydb.close();
  // After restore-all the main server keeps them; when the server connects it
  // gets back its own (not others'), a service it lost is created again with
  // its old passwords, and the kept copies are dropped.
  keptEnv = { apps: { farapp: 'A=1\n', notmine: 'B=2\n' }, services: { farsvc: 'REDIS_PASSWORD=pw\n' } };
  // With an address: the server's proxy may have it from the sync when it
  // connected; it goes before the empty service is made there.
  const farDomain = (domain: string | null) => {
    const x = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    x.prepare(`UPDATE services SET domain = ? WHERE slug = 'farsvc'`).run(domain);
    x.close();
  };
  // The last site list the server's proxy got before `call` reached it.
  const sitesBefore = (call: string) => {
    const i = seen.indexOf(call);
    assert.ok(i >= 0, seen.join(','));
    return nodeSites.filter((x) => x.at < i).at(-1)?.domains;
  };
  farDomain('farsvc.example.com');
  const farRow = () => {
    const x = new DatabaseSync(path.join(dir, 'hangar.db'), { readOnly: true, timeout: 10_000 });
    const row = x.prepare(`SELECT status, status_message, recovery_hold FROM services WHERE slug = 'farsvc'`).get() as {
      status: string;
      status_message: string;
      recovery_hold: number;
    };
    x.close();
    return row;
  };
  // Its nginx does not reload without the address (the sync itself
  // returned): nothing is made there, the service stays held and says why.
  withdrawFails = 'nginx: nginx did not reload without the removed sites: nginx -t failed: [emerg] bad directive';
  seen.length = 0;
  ({ ws, welcome } = join());
  await welcome;
  await waitFor(() => keptForgets.length > 0);
  withdrawFails = '';
  assert.deepEqual(withdrawnAsks.at(-1), ['farsvc.example.com']);
  assert.ok(seen.includes('POST /proxy/withdrawn'), seen.join(','));
  assert.ok(!seen.includes('POST /services/farsvc'), 'not created');
  assert.equal(farRow().status, 'error');
  assert.equal(farRow().recovery_hold, 1);
  assert.match(
    farRow().status_message,
    /not created again because the proxy there did not confirm that it no longer serves its address \(.*nginx -t failed/,
  );
  ws.close();
  await waitFor(
    async () =>
      !(await call('/api/servers', { cookie: admin })).json.servers.find((x: { name: string }) => x.name === 'node-2')
        .online,
  );
  // The reload is slow: the service is made only once it is confirmed.
  let letWithdraw = () => {};
  withdrawHold = new Promise<void>((ok) => (letWithdraw = ok));
  const forgets0 = keptForgets.length;
  seen.length = 0;
  nodeSites.length = 0;
  ({ ws, welcome } = join());
  await welcome;
  await waitFor(() => seen.includes('POST /proxy/withdrawn'));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!seen.includes('POST /services/farsvc'), 'waits for the confirmation');
  withdrawHold = null;
  letWithdraw();
  await waitFor(() => keptForgets.length > forgets0);
  assert.ok(sitesBefore('POST /services/farsvc'), 'a site list went there first');
  assert.ok(!sitesBefore('POST /services/farsvc')!.includes('farsvc.example.com'), seen.join(','));
  assert.ok(seen.indexOf('POST /proxy/withdrawn') < seen.indexOf('POST /services/farsvc'), seen.join(','));
  farDomain(null);
  assert.deepEqual(bodies.get('PUT /restore/env-files'), {
    apps: { farapp: 'A=1\n' },
    services: { farsvc: 'REDIS_PASSWORD=pw\n' },
  });
  assert.equal(bodies.get('POST /services/farsvc').restoreEnv, true);
  assert.deepEqual(keptForgets.at(-1), { apps: ['farapp'], services: ['farsvc'] });
  await waitFor(async () =>
    /created EMPTY and stopped with its old passwords/.test(
      (await call('/api/services/farsvc', { cookie: admin })).json.service.statusMessage ?? '',
    ),
  );
  // Empty: stopped and kept out of the scheduled backups until its data is restored.
  assert.ok(seen.includes('POST /services/farsvc/actions/stop'), seen.join(','));
  assert.equal((await call('/api/services/farsvc', { cookie: admin })).json.service.status, 'error');
  keptEnv = { apps: {}, services: {} };
  // Its public address is the joined server's IP, and texts name that server.
  const fsd = (await call('/api/services/farsvc', { cookie: admin })).json;
  assert.equal(fsd.publicHost, '198.51.100.9', JSON.stringify(fsd));
  assert.equal(fsd.serverLabel, 'node-2');
  // DNS settings list every server's addresses.
  const dov = (await call('/api/dns', { cookie: admin })).json;
  assert.equal(dov.servers[0].name, '');
  assert.deepEqual(
    dov.servers.find((x: { name: string }) => x.name === 'node-2'),
    { name: 'node-2', label: 'node-2', online: true, v4: '198.51.100.9', v6: null },
  );
  // The backup storage is tried from every server.
  seen.length = 0;
  const bt = await call('/api/backup-target/test', { method: 'POST', cookie: admin, body: { bucket: 'b' } });
  assert.equal(bt.json.ok, true);
  assert.deepEqual(
    bt.json.servers.map((x: { name: string; ok: boolean }) => [x.name, x.ok]),
    [
      ['Main server', true],
      ['node-2', true],
    ],
  );
  assert.ok(seen.includes('POST /backup/target/test'));
  // hangar_status: every server with its load, every service with its server.
  const atok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'servers' } })).json.token;
  const hs = JSON.parse(
    (await mcp(atok, 'tools/call', { name: 'hangar_status', arguments: {} })).json.result.content[0].text,
  );
  assert.equal(hs.servers.find((x: { name: string }) => x.name === 'node-2').load.cpus, 2);
  assert.ok(hs.servers[0].load, 'the main server has its load too');
  assert.equal(hs.services.find((x: { slug: string }) => x.slug === 'farsvc').server, 'node-2');
  // A service on another server cannot be linked to an app on the main one.
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: admin,
        body: { name: 'Near', slug: 'nearapp', domain: 'near.example.com', services: ['farsvc'] },
      })
    ).status,
    400,
  );
  // Overview has the joined server's picture; the list has the app's memory from there.
  const ovw = (await call('/api/overview', { cookie: admin })).json;
  assert.equal(ovw.servers[0].name, 'node-2');
  assert.equal(ovw.servers[0].groups[0].label, 'patio');
  assert.ok(Array.isArray(ovw.servers[0].history), 'per-server history');
  const sys = (await call('/api/system', { cookie: admin })).json;
  assert.equal(sys.servers[0].name, 'node-2');
  assert.equal(sys.servers[0].version, '0.1.0', 'a joined server reports its version');
  assert.ok(seen.includes('GET /maintenance/disk'), 'disk of the joined server');
  seen.length = 0;
  assert.equal((await call(`/api/system/cleanup?server=${s.id}`, { method: 'POST', cookie: admin })).status, 200);
  assert.ok(seen.includes('POST /maintenance/cleanup'), 'clean-up on the joined server');
  assert.ok(seen.length < 3);
  assert.equal(
    (await call('/api/apps', { cookie: admin })).json.apps.find((x: { slug: string }) => x.slug === 'farapp').memBytes,
    5e7,
  );
  // Supabase projects on a joined server too: their calls go there.
  seen.length = 0;
  const fp = await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Far DB', slug: 'farproj', domain: 'farproj.example.com', server: 'node-2' },
  });
  assert.ok(fp.status < 300, fp.text);
  await waitFor(() => seen.includes('POST /projects/farproj'));
  assert.equal(bodies.get('POST /projects/farproj').publicUrl, 'https://farproj.example.com');
  assert.equal(
    (await call('/api/projects', { cookie: admin })).json.projects.find((x: { slug: string }) => x.slug === 'farproj')
      .serverName,
    'node-2',
  );
  // Point-in-time copy of a joined server's project: made by that server's
  // agent (it has the WAL), so its port and its registry row are there too.
  seen.length = 0;
  const pr = await call('/api/projects/farproj/pitr/restore', {
    method: 'POST',
    cookie: admin,
    body: {
      time: new Date(Date.now() - 60_000).toISOString(),
      generation: '7451234567890123456-20261201T000000Z',
      identity: 'AGE-SECRET-KEY-1PITRTESTKEY',
      name: 'Far DB then',
      slug: 'farproj-then',
      domain: 'farproj-then.example.com',
    },
  });
  assert.ok(pr.status < 300, pr.text);
  assert.ok(seen.includes('POST /projects/farproj/pitr/restore'), seen.join(','));
  assert.ok(
    seen.some((x) => x.startsWith('GET /ports/')),
    'its port is checked on the joined server',
  );
  assert.equal(
    (await call('/api/projects', { cookie: admin })).json.projects.find(
      (x: { slug: string }) => x.slug === 'farproj-then',
    ).serverName,
    'node-2',
  );
  assert.ok(bodies.get('POST /projects/farproj/pitr/restore').time);
  assert.equal(bodies.get('POST /projects/farproj/pitr/restore').latest, undefined);
  // The report becomes its status message: without the secret it quoted.
  let thenMsg = '';
  await waitFor(async () => {
    const x = (await call('/api/projects', { cookie: admin })).json.projects.find(
      (y: { slug: string }) => y.slug === 'farproj-then',
    );
    thenMsg = x.statusMessage;
    return x.status === 'running';
  });
  assert.match(thenMsg, /password=\[redacted\]/);
  assert.doesNotMatch(thenMsg, /SYNTH-LOWER-SECRET/);
  // The archive period chosen explicitly goes along (the milliseconds too).
  assert.equal(bodies.get('POST /projects/farproj/pitr/restore').generation, '7451234567890123456-20261201T000000Z');
  assert.match(bodies.get('POST /projects/farproj/pitr/restore').time, /\.\d{3}Z$/);
  // The newest archived state is an explicit choice: no time is sent then.
  seen.length = 0;
  const newest = await call('/api/projects/farproj/pitr/restore', {
    method: 'POST',
    cookie: admin,
    body: {
      latest: true,
      identity: 'AGE-SECRET-KEY-1PITRTESTKEY',
      name: 'Far DB newest',
      slug: 'farproj-newest',
      domain: 'farproj-newest.example.com',
    },
  });
  assert.ok(newest.status < 300, newest.text);
  await waitFor(() => seen.includes('POST /projects/farproj/pitr/restore'));
  assert.equal(bodies.get('POST /projects/farproj/pitr/restore').latest, true);
  assert.equal(bodies.get('POST /projects/farproj/pitr/restore').time, undefined);
  // Without a domain a project is reachable only on its own server: an app on another server cannot link it.
  const pdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  pdb.prepare(`DELETE FROM projects WHERE slug IN ('farproj-then', 'farproj-newest')`).run();
  pdb.prepare(`UPDATE projects SET domain = NULL WHERE slug = 'farproj'`).run();
  const nearProj = await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Near', slug: 'nearapp', domain: 'near.example.com', supabaseProject: 'farproj' },
  });
  assert.equal(nearProj.status, 400, nearProj.text);
  assert.equal(nearProj.json.code, 'APP_PROJECT_OTHER_SERVER');
  pdb.prepare(`UPDATE projects SET domain = 'farproj.example.com' WHERE slug = 'farproj'`).run();
  pdb.close();
  // Renaming: the main server and a joined one; names are what "server" takes.
  assert.equal(
    (await call('/api/servers/0', { method: 'PATCH', cookie: admin, body: { name: 'node-2' } })).status,
    409,
  );
  assert.equal((await call('/api/servers/0', { method: 'PATCH', cookie: admin, body: { name: 'cax31' } })).status, 200);
  assert.equal(
    (await call(`/api/servers/${s.id}`, { method: 'PATCH', cookie: admin, body: { name: 'Bad Name' } })).status,
    400,
  );
  assert.equal(
    (await call(`/api/servers/${s.id}`, { method: 'PATCH', cookie: admin, body: { name: 'eu-2' } })).status,
    200,
  );
  const ch = (await call('/api/servers/choices', { cookie: member })).json;
  assert.equal(ch.main, 'cax31');
  assert.deepEqual(
    ch.servers.map((x: { name: string }) => x.name),
    ['eu-2'],
  );
  assert.equal(
    (await call('/api/apps/farapp/move', { method: 'POST', cookie: admin, body: { server: 'eu-2' } })).status,
    400,
    'already there',
  );
  assert.equal(
    (await call('/api/apps/farapp/move', { method: 'POST', cookie: member, body: { server: 'cax31' } })).status,
    403,
  );
  assert.equal(
    (await call('/api/projects/farproj/move', { method: 'POST', cookie: admin, body: { server: 'cax31' } })).status,
    400,
    'needs the backup key',
  );
  await call(`/api/servers/${s.id}`, { method: 'PATCH', cookie: admin, body: { name: 'node-2' } });
  await call('/api/servers/0', { method: 'PATCH', cookie: admin, body: { name: 'main' } });
  seen.length = 0;
  assert.equal(
    (await call('/api/projects/farproj', { method: 'DELETE', cookie: admin, body: { confirm: 'farproj' } })).status <
      300,
    true,
  );
  await waitFor(async () =>
    (await call('/api/projects', { cookie: admin })).json.projects.every((x: { slug: string }) => x.slug !== 'farproj'),
  );

  // The catch-all of a joined server is separate from the main server's and
  // goes to that server's proxy only; moving it next to another catch-all is refused.
  {
    const reg = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    reg.prepare(`UPDATE apps SET active_port = 54777 WHERE slug = 'farapp'`).run(); // as if live (upload apps wait for files)
    reg.close();
    const ca = await call('/api/apps/farapp', { method: 'PATCH', cookie: admin, body: { catchAll: true } });
    assert.equal(ca.status, 200, `one catch-all per server: ${ca.text}`);
    await waitFor(() =>
      (bodies.get('PUT /proxy/sites')?.sites ?? []).some(
        (x: any) => x.domain === 'far.example.com' && x.catchAll === true,
      ),
    );
    assert.ok(!proxySyncs.at(-1)!.some((x: any) => x.domain === 'far.example.com'), 'not on the main server');
    const mv = await call('/api/apps/farapp/move', { method: 'POST', cookie: admin, body: { server: 'main' } });
    assert.equal(mv.status, 409, mv.text);
    assert.match(mv.json.error, /\(saas\)/);
    assert.equal(
      (await call('/api/apps/saas', { method: 'DELETE', cookie: member, body: { confirm: 'saas' } })).status,
      200,
    );
    assert.ok(!proxySyncs.at(-1)!.some((x: any) => x.domain === 'saas.example.org'));
  }

  // The machine is lost: a new join command for the same server (the old
  // token stops at once), then everything that lived there comes back from
  // the backups, but never onto a server that still runs it.
  assert.equal(
    (
      await call(`/api/servers/${s.id}/rebuild`, {
        method: 'POST',
        cookie: admin,
        body: { identity: 'AGE-SECRET-KEY-1REBUILD' },
      })
    ).status,
    409,
    'farsvc still runs there',
  );
  assert.equal((await call(`/api/servers/${s.id}/rejoin`, { method: 'POST', cookie: member })).status, 403);
  const oldGone = closed(ws);
  const rj = await call(`/api/servers/${s.id}/rejoin`, { method: 'POST', cookie: admin });
  assert.equal(rj.status, 200, rj.text);
  assert.equal(await oldGone, 4401);
  assert.match(rj.json.command, /sudo sh -s -- hgn_[\w-]{43}$/);
  assert.notEqual(rj.json.token, token);
  assert.equal(
    (
      await call(`/api/servers/${s.id}/rebuild`, {
        method: 'POST',
        cookie: admin,
        body: { identity: 'AGE-SECRET-KEY-1REBUILD' },
      })
    ).status,
    409,
    'not connected',
  );
  freshNode = true;
  seen.length = 0;
  bodies.clear();
  // Both servers were lost: the restored main server still keeps this one's
  // env files. The new, empty machine gets them staged, but no empty service
  // is made there (it would block the rebuild below).
  keptEnv = { apps: { farapp: 'A=1\n' }, services: { farsvc: 'REDIS_PASSWORD=pw\n' } };
  const forgets = keptForgets.length;
  ({ ws, welcome } = join(rj.json.token));
  assert.equal(await welcome, 'node-2');
  await waitFor(() => keptForgets.length > forgets);
  keptEnv = { apps: {}, services: {} };
  assert.ok(bodies.has('PUT /restore/env-files'));
  assert.ok(!seen.includes('POST /services/farsvc'), seen.join(','));
  {
    const fv = (await call('/api/services/farsvc', { cookie: admin })).json.service;
    assert.equal(fv.status, 'error');
    assert.match(fv.statusMessage, /Rebuild it from the backups/);
  }
  assert.equal(
    (await call(`/api/servers/${s.id}/rebuild`, { method: 'POST', cookie: admin, body: {} })).status,
    400,
    'needs the key',
  );
  const rebuildRun = async () => {
    const rb = await call(`/api/servers/${s.id}/rebuild`, {
      method: 'POST',
      cookie: admin,
      body: { identity: 'AGE-SECRET-KEY-1REBUILD' },
    });
    assert.equal(rb.status, 202, rb.text);
    let v: any;
    await waitFor(
      async () => !!(v = (await call(`/api/servers/${s.id}/rebuild`, { cookie: admin })).json.rebuild)?.finished,
      20_000,
    );
    return v;
  };
  // Registry backups from before the uploaded code was kept (or an older
  // main agent): everything else still comes back; the upload app is named.
  serverSources = undefined;
  // As if the server was lost while it ran: the registry still serves its
  // service. The rebuild holds it before restoring (a restart in the middle
  // leaves it held) and takes its address off the proxy before anything is
  // made there.
  {
    const x = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    x.prepare(
      `UPDATE services SET status = 'running', recovery_hold = 0, domain = 'farsvc.example.com' WHERE slug = 'farsvc'`,
    ).run();
    x.close();
  }
  // Its nginx does not reload without the old address (the sync itself
  // returned): nothing is restored there; the service stays held, in error.
  withdrawFails = 'nginx: nginx did not reload without the removed sites: systemctl reload nginx failed';
  seen.length = 0;
  const rbFail = await rebuildRun();
  withdrawFails = '';
  assert.match(
    rbFail.log.join('\n'),
    /FAILED: the proxy on node-2 did not confirm that it no longer serves the old addresses \(.*systemctl reload nginx failed.*\); nothing was restored/,
  );
  assert.deepEqual(withdrawnAsks.at(-1), ['farsvc.example.com']);
  assert.ok(!seen.some((c) => /^POST \/(services|projects|apps)\//.test(c)), seen.join(','));
  assert.deepEqual(farRow().status, 'error');
  assert.equal(farRow().recovery_hold, 1);
  {
    const x = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    x.prepare(`UPDATE services SET status = 'running', recovery_hold = 0 WHERE slug = 'farsvc'`).run();
    x.close();
  }
  let heldWhileMade: number | undefined;
  onNodeReq = (c) => {
    if (c !== 'POST /services/farsvc') return;
    const x = new DatabaseSync(path.join(dir, 'hangar.db'), { readOnly: true, timeout: 10_000 });
    heldWhileMade = (x.prepare(`SELECT recovery_hold FROM services WHERE slug = 'farsvc'`).get() as any).recovery_hold;
    x.close();
  };
  seen.length = 0;
  nodeSites.length = 0;
  // A slow reload: nothing is made there until the proxy confirms.
  let letRebuildWithdraw = () => {};
  withdrawHold = new Promise<void>((ok) => (letRebuildWithdraw = ok));
  const rbPending = rebuildRun();
  await waitFor(() => seen.includes('POST /proxy/withdrawn'));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!seen.some((c) => /^POST \/(services|projects|apps)\//.test(c)), seen.join(','));
  withdrawHold = null;
  letRebuildWithdraw();
  const rbOld = await rbPending;
  onNodeReq = null;
  assert.ok(seen.indexOf('POST /proxy/withdrawn') < seen.indexOf('POST /services/farsvc'), seen.join(','));
  assert.equal(heldWhileMade, 1, 'held while it is rebuilt');
  assert.ok(!sitesBefore('POST /services/farsvc')!.includes('farsvc.example.com'), seen.join(','));
  assert.ok(!sitesBefore('POST /services/farsvc')!.includes('far.example.com'), 'the app is not served either');
  assert.ok(nodeSites.at(-1)!.domains.includes('farsvc.example.com'), 'served again once restored');
  farDomain(null);
  assert.ok(!seen.includes('POST /restore/app-sources'));
  assert.match(rbOld.log.join('\n'), /app farapp: no uploaded code in the backups, upload it again/);
  assert.match(rbOld.log.join('\n'), /done: projects 0\/0, services 1\/1, apps \d\/1/);
  seen.length = 0;
  bodies.clear();
  // Now with its code next to the registry backups (another app's is not sent there).
  const farKeys = [
    '_hangar/2026-12-09/010000Z/servers/node-2/apps/farapp/source.tar.age',
    '_hangar/2026-12-08/010000Z/servers/node-2/apps/farapp/source.tar.age',
  ];
  serverSources = { farapp: farKeys, other: ['_hangar/2026-12-09/010000Z/servers/node-2/apps/other/source.tar.age'] };
  const rbv = await rebuildRun();
  serverSources = undefined;
  assert.deepEqual(serverEnvAsks.at(-1), { identity: 'AGE-SECRET-KEY-1REBUILD', server: 'node-2' });
  // The code goes back before the app is deployed again.
  assert.deepEqual(bodies.get('POST /restore/app-sources'), {
    identity: 'AGE-SECRET-KEY-1REBUILD',
    sources: { farapp: farKeys },
  });
  assert.ok(
    seen.indexOf('POST /restore/app-sources') >= 0 &&
      seen.indexOf('POST /restore/app-sources') < seen.indexOf('POST /apps/farapp/deploy'),
    seen.join(','),
  );
  assert.match(rbv.log.join('\n'), /uploaded code from the backups: 1 app\(s\)/);
  assert.match(rbv.log.join('\n'), /app farapp: uploaded code from _hangar\/2026-12-09\/010000Z/);
  assert.doesNotMatch(rbv.log.join('\n'), /no uploaded code/);
  // Only its own env files go there; the service is made with its old passwords and its data restored.
  assert.deepEqual(bodies.get('PUT /restore/env-files'), {
    apps: { farapp: 'A=1\n' },
    services: { farsvc: 'REDIS_PASSWORD=pw\n' },
  });
  assert.ok(bodies.has('PUT /backup/target/file'));
  assert.equal(bodies.get('POST /services/farsvc').restoreEnv, true);
  assert.deepEqual(bodies.get('POST /services/farsvc/restore'), {
    source: '_services/farsvc/2026-12-09/010000Z',
    identity: 'AGE-SECRET-KEY-1REBUILD',
  });
  assert.ok(seen.includes('POST /apps/farapp/deploy'), seen.join(','));
  assert.match(rbv.log.join('\n'), /env files from _hangar\/2026-12-09\/010000Z: 1 app\(s\), 1 service\(s\)/);
  assert.match(rbv.log.join('\n'), /done: projects 0\/0, services 1\/1, apps \d\/1/);
  assert.equal((await call('/api/services/farsvc', { cookie: admin })).json.service.status, 'running');
  const rdb2 = new DatabaseSync(path.join(dir, 'hangar.db'), { readOnly: true, timeout: 10_000 });
  assert.equal(
    (rdb2.prepare(`SELECT count(*) AS n FROM audit WHERE detail LIKE '%REBUILD%'`).get() as { n: number }).n,
    0,
    'the key is not logged',
  );
  rdb2.close();
  // After a restore-all --at, a rebuild keeps its point in time: this
  // server's backups taken after it, up to that restore, belong to the
  // abandoned timeline and are not used (newer ones would be).
  {
    const reg = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    reg
      .prepare(
        `INSERT INTO kv (key, value) VALUES ('restore_all_cutoff', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(JSON.stringify({ at: '2026-12-08/120000Z', applied: '2026-12-31/000000Z' }));
    reg.close();
    serverSources = { farapp: farKeys };
    seen.length = 0;
    bodies.clear();
    const rbAt = await rebuildRun();
    serverSources = undefined;
    assert.deepEqual(serverEnvAsks.at(-1).skip, { after: '2026-12-08/120000Z', upTo: '2026-12-31/000000Z' });
    assert.deepEqual(bodies.get('POST /restore/app-sources').sources, { farapp: [farKeys[1]] });
    assert.match(rbAt.log.join('\n'), /service farsvc: NO BACKUP/, 'its only backup is from the abandoned timeline');
    assert.ok(!seen.includes('POST /services/farsvc/restore'), seen.join(','));
    const kv = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    kv.prepare(`DELETE FROM kv WHERE key = 'restore_all_cutoff'`).run();
    kv.close();
  }
  freshNode = false;
  {
    const reg = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
    reg.prepare(`UPDATE apps SET active_port = 54777 WHERE slug = 'farapp'`).run();
    reg.close();
  }

  // A server with apps on it cannot be removed.
  assert.equal((await call(`/api/servers/${s.id}`, { method: 'DELETE', cookie: admin })).status, 409);
  seen.length = 0;
  assert.equal(
    (await call('/api/apps/farapp', { method: 'DELETE', cookie: admin, body: { confirm: 'farapp' } })).status,
    200,
  );
  assert.ok(seen.includes('DELETE /apps/farapp'), seen.join(','));
  assert.ok(seen.includes('PUT /proxy/sites'), 'the joined server gets its site list');
  assert.equal(
    (await call('/api/services/farsvc', { method: 'DELETE', cookie: admin, body: { confirm: 'farsvc' } })).status,
    200,
  );
  await waitFor(() => seen.includes('DELETE /services/farsvc'));
  await waitFor(async () =>
    (await call('/api/services', { cookie: admin })).json.services.every((x: { slug: string }) => x.slug !== 'farsvc'),
  );

  // Removing it closes the connection and the token stops working.
  const gone = closed(ws);
  assert.equal((await call(`/api/servers/${s.id}`, { method: 'DELETE', cookie: admin })).status, 200);
  assert.equal(await gone, 4401);
  assert.equal(
    (await fetch(`${base}/source.tgz`, { headers: { ...H, authorization: `Bearer ${token}` } })).status,
    401,
  );
  assert.equal((await call('/api/servers', { cookie: admin })).json.servers.length, 0);
  assert.equal((await call(`/api/servers/${s.id}/update`, { method: 'POST', cookie: admin })).status, 404);
});

test('savings suggestions: only after the grace period, only for used projects, only zero-use components', async () => {
  const created = await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Saver', slug: 'saver', domain: 'saver.example.com' },
  });
  assert.ok(created.status < 300, created.text);
  await waitFor(async () => (await call('/api/projects/saver', { cookie: admin })).json.project?.status === 'running');
  // New project: nothing to suggest even without any use.
  assert.deepEqual((await call('/api/projects/saver/savings', { cookie: admin })).json.savings, []);
  // Twenty days later, with traffic only to the Data API.
  const sdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  sdb.prepare(`UPDATE projects SET created_at = datetime('now', '-20 days') WHERE slug = 'saver'`).run();
  const now = Math.floor(Date.now() / 1000);
  const add = sdb.prepare(
    'INSERT OR REPLACE INTO request_stats (key, ts, n, e4, e5, bytes, api) VALUES (?, ?, ?, 0, 0, 0, ?)',
  );
  add.run('project-saver', now - 19 * 86400 - 600, 1, JSON.stringify({ rest: 1 })); // Hangar has been counting for 19 days and a bit: this one is just outside of them
  add.run('project-saver', now - 3600, 150, JSON.stringify({ rest: 150 }));
  sdb.close();
  const sv = (await call('/api/projects/saver/savings', { cookie: admin })).json.savings;
  assert.deepEqual(
    sv.map((x: { component: string }) => x.component),
    ['auth', 'storage'],
    JSON.stringify(sv),
  );
  assert.equal(sv[1].mb, 85);
  assert.match(sv[1].message, /^150 requests in the last 19 days/);
  // "Don't suggest" hides it for good; the overview total follows.
  assert.equal(
    (
      await call('/api/projects/saver/savings/dismiss', {
        method: 'POST',
        cookie: admin,
        body: { component: 'storage' },
      })
    ).status,
    200,
  );
  assert.deepEqual(
    (await call('/api/projects/saver/savings', { cookie: admin })).json.savings.map(
      (x: { component: string }) => x.component,
    ),
    ['auth'],
  );
  const all = (await call('/api/savings', { cookie: admin })).json;
  assert.ok(all.projects.some((x: { slug: string }) => x.slug === 'saver'));
  assert.equal((await call('/api/savings', { cookie: member })).status, 403);
  await call('/api/projects/saver', { method: 'DELETE', cookie: admin, body: { confirm: 'saver' } });
});

test('groups: CRUD, access rules, suggestions (links, routes, same repo), delete keeps members, MCP', async () => {
  const waitSvc = async (slug: string) =>
    waitFor(async () => (await call(`/api/services/${slug}`, { cookie: member })).json.service?.status === 'running');
  // Patio: a website and an API from one repo (two folders), the API on /api/ of the site's domain and with a Redis.
  assert.equal(
    (await call('/api/services', { method: 'POST', cookie: member, body: { template: 'redis', slug: 'plcache' } }))
      .status,
    201,
  );
  await waitSvc('plcache');
  const mk = async (cookie: string, body: Record<string, unknown>) => {
    const r = await call('/api/apps', { method: 'POST', cookie, body });
    assert.equal(r.status, 201, r.text);
    await waitApp(String(body.slug), cookie, (j) => j.app.status === 'live');
  };
  await mk(member, { slug: 'patio-web', repoUrl: 'acme/patio', rootDir: 'web', domain: 'patio.example.com' });
  await mk(member, {
    slug: 'patio-api',
    repoUrl: 'https://github.com/acme/patio.git',
    rootDir: 'api',
    domain: 'plapi.example.com',
    services: ['plcache'],
  });
  const route = await call('/api/apps/patio-api/routes', {
    method: 'PUT',
    cookie: member,
    body: { routes: [{ domain: 'patio.example.com', pathPrefix: '/api/' }] },
  });
  assert.equal(route.status, 200, route.text);
  // Merch: two apps from two repos, nothing links them.
  await mk(member, { slug: 'merch-web', repoUrl: 'acme/merch-web', domain: 'merch.example.com' });
  await mk(member, { slug: 'merch-api', repoUrl: 'acme/merch-api', domain: 'mlapi.example.com' });
  // The admin's app on the admin's Supabase project.
  await mk(admin, {
    slug: 'admsite',
    repoUrl: 'acme/admsite',
    domain: 'admsite.example.com',
    supabaseProject: 'adminproj',
  });

  type Sug = {
    key: string;
    name: string;
    members: { type: string; slug: string }[];
    links: { a: string; b: string; kind: string }[];
  };
  const sugs = async (cookie: string) => (await call('/api/groups', { cookie })).json.suggestions as Sug[];
  const has = (s: Sug, ...ids: string[]) => ids.every((id) => s.members.some((m) => `${m.type}:${m.slug}` === id));
  let ms = await sugs(member);
  const pl = ms.find((s) => has(s, 'app:patio-web'))!;
  assert.ok(pl, JSON.stringify(ms));
  assert.equal(pl.key, 'app:patio-api,app:patio-web,service:plcache');
  assert.equal(pl.name, 'patio', 'common prefix of the app names (the service is "plcache")');
  // Service members carry their template and its category (the panel shows ready-made web apps as apps).
  assert.deepEqual(
    pl.members.filter((m) => m.type === 'service'),
    [{ type: 'service', slug: 'plcache', name: 'Redis', template: 'redis', category: 'database' }],
  );
  assert.deepEqual([...new Set(pl.links.map((l) => l.kind))].sort(), ['repo', 'route', 'service']);
  assert.ok(!ms.some((s) => has(s, 'app:merch-web') || has(s, 'app:merch-api')), 'no link, no suggestion');
  assert.ok(!ms.some((s) => has(s, 'app:admsite')), "the admin's resources are not suggested to a member");
  let as = await sugs(admin);
  const adm = as.find((s) => has(s, 'app:admsite', 'project:adminproj'));
  assert.ok(
    adm && adm.links.some((l) => l.kind === 'supabase' && l.a === 'app:admsite' && l.b === 'project:adminproj'),
    JSON.stringify(as),
  );
  const admEnv = (await call('/api/apps/admsite/env', { cookie: admin })).json.sources;
  assert.equal(admEnv.length, 1);
  assert.equal(admEnv[0].kind, 'supabase');
  assert.equal(admEnv[0].slug, 'adminproj');
  assert.ok(
    admEnv[0].names.includes('NEXT_PUBLIC_SUPABASE_URL') && !admEnv[0].names.includes('SUPABASE_SECRET_KEY'),
    JSON.stringify(admEnv),
  );
  // "Don't suggest": gone for good.
  assert.equal(
    (await call('/api/groups/suggestions/dismiss', { method: 'POST', cookie: admin, body: { key: adm!.key } })).status,
    200,
  );
  as = await sugs(admin);
  assert.ok(!as.some((s) => s.key === adm!.key));

  // Create (one click from the suggestion) and validation.
  assert.equal((await call('/api/groups', { method: 'POST', cookie: member, body: { name: '  ' } })).status, 400);
  assert.equal(
    (await call('/api/groups', { method: 'POST', cookie: member, body: { name: 'x'.repeat(41) } })).status,
    400,
  );
  assert.equal(
    (
      await call('/api/groups', {
        method: 'POST',
        cookie: member,
        body: { name: 'X', members: [{ type: 'app', slug: 'admsite' }] },
      })
    ).status,
    404,
    "someone else's app",
  );
  assert.equal(
    (
      await call('/api/groups', {
        method: 'POST',
        cookie: member,
        body: { name: 'X', members: [{ type: 'nope', slug: 'admsite' }] },
      })
    ).status,
    400,
  );
  const c = await call('/api/groups', { method: 'POST', cookie: member, body: { name: 'Patio', members: pl.members } });
  assert.equal(c.status, 201, c.text);
  assert.equal(c.json.group.slug, 'patio');
  assert.deepEqual(
    c.json.group.members.map((m: any) => `${m.type}:${m.slug}`),
    ['app:patio-api', 'app:patio-web', 'service:plcache'],
  );
  assert.equal(
    (await call('/api/groups', { method: 'POST', cookie: admin, body: { name: 'Patio' } })).json.group.slug,
    'patio-2',
    'unique slug',
  );
  ms = await sugs(member);
  assert.ok(!ms.some((s) => has(s, 'app:patio-web')), 'grouped resources are not suggested');
  // The group is shown with each resource.
  assert.deepEqual((await call('/api/apps/patio-web', { cookie: member })).json.app.group, {
    slug: 'patio',
    name: 'Patio',
  });
  assert.equal((await call('/api/services/plcache', { cookie: member })).json.service.group.slug, 'patio');
  assert.equal(
    (await call('/api/apps', { cookie: member })).json.apps.find((a: any) => a.slug === 'merch-web').group,
    null,
  );
  // Detail with members' containers (the overview panel).
  const det = (await call('/api/groups/patio', { cookie: member })).json;
  assert.deepEqual(
    det.members.map((m: any) => [m.type, m.slug, Array.isArray(m.containers)]),
    [
      ['app', 'patio-api', true],
      ['app', 'patio-web', true],
      ['service', 'plcache', true],
    ],
  );

  // Access: the admin adds an app of theirs; the member does not see it and can no longer rename or delete the group.
  assert.equal(
    (await call('/api/apps/admsite/group', { method: 'PUT', cookie: member, body: { group: 'patio' } })).status,
    404,
  );
  assert.equal(
    (await call('/api/apps/admsite/group', { method: 'PUT', cookie: admin, body: { group: 'patio' } })).status,
    200,
  );
  const mine = (await call('/api/groups', { cookie: member })).json.groups.find((g: any) => g.slug === 'patio');
  assert.equal(mine.members.length, 3);
  assert.equal(mine.canEdit, false);
  assert.ok(!JSON.stringify((await call('/api/groups/patio', { cookie: member })).json).includes('admsite'));
  assert.equal((await call('/api/groups/patio', { cookie: admin })).json.group.members.length, 4);
  assert.equal(
    (await call('/api/groups/patio', { method: 'PATCH', cookie: member, body: { name: 'PL' } })).status,
    403,
  );
  assert.equal((await call('/api/groups/patio', { method: 'DELETE', cookie: member })).status, 403);
  // A group with none of the member's resources is invisible to them.
  assert.equal(
    (
      await call('/api/groups', {
        method: 'POST',
        cookie: admin,
        body: { name: 'Internal', members: [{ type: 'project', slug: 'adminproj' }] },
      })
    ).status,
    201,
  );
  assert.ok(
    !(await call('/api/groups', { cookie: member })).json.groups.some(
      (g: any) => g.slug === 'internal' || g.slug === 'patio-2',
    ),
  );
  assert.equal((await call('/api/groups/internal', { cookie: member })).status, 404);
  assert.equal(
    (await call('/api/apps/merch-web/group', { method: 'PUT', cookie: member, body: { group: 'internal' } })).status,
    404,
  );
  assert.equal((await call('/api/projects/adminproj', { cookie: admin })).json.project.group.slug, 'internal');
  // Out again: the member can edit.
  assert.deepEqual(
    (await call('/api/apps/admsite/group', { method: 'PUT', cookie: admin, body: { group: null } })).json,
    { group: null },
  );
  const ren = await call('/api/groups/patio', { method: 'PATCH', cookie: member, body: { name: 'Patio App' } });
  assert.equal(ren.status, 200, ren.text);
  assert.equal(ren.json.group.slug, 'patio', 'renaming keeps the slug');

  // A new group from a resource page; a resource is in one group at most.
  const ng = await call('/api/projects/demo/group', { method: 'PUT', cookie: member, body: { newGroup: 'Merch' } });
  assert.deepEqual(ng.json, { group: { slug: 'merch', name: 'Merch' } }, ng.text);
  assert.equal(
    (await call('/api/apps/merch-web/group', { method: 'PUT', cookie: member, body: { group: 'merch' } })).status,
    200,
  );
  assert.equal(
    (await call('/api/apps/patio-api/group', { method: 'PUT', cookie: member, body: { group: 'Merch' } })).status,
    200,
    'by name too',
  );
  const after = (await call('/api/groups', { cookie: member })).json.groups;
  assert.deepEqual(
    after.find((g: any) => g.slug === 'patio').members.map((m: any) => m.slug),
    ['patio-web', 'plcache'],
  );
  assert.deepEqual(
    after
      .find((g: any) => g.slug === 'merch')
      .members.map((m: any) => m.slug)
      .sort(),
    ['demo', 'merch-web', 'patio-api'],
  );

  // "Add members": several at once, moving them out of their group; validation and access.
  const add = await call('/api/groups/patio/members', {
    method: 'POST',
    cookie: member,
    body: {
      members: [
        { type: 'app', slug: 'merch-web' },
        { type: 'project', slug: 'demo' },
        { type: 'app', slug: 'patio-web' },
      ],
    },
  });
  assert.equal(add.status, 200, add.text);
  assert.deepEqual(add.json.group.members.map((m: any) => m.slug).sort(), [
    'demo',
    'merch-web',
    'patio-web',
    'plcache',
  ]);
  assert.deepEqual(
    (await call('/api/groups/merch', { cookie: member })).json.group.members.map((m: any) => m.slug),
    ['patio-api'],
  );
  assert.equal(
    (await call('/api/groups/patio/members', { method: 'POST', cookie: member, body: { members: [] } })).status,
    400,
  );
  assert.equal(
    (
      await call('/api/groups/patio/members', {
        method: 'POST',
        cookie: member,
        body: { members: [{ type: 'app', slug: 'admsite' }] },
      })
    ).status,
    404,
    "someone else's app",
  );
  assert.equal(
    (
      await call('/api/groups/internal/members', {
        method: 'POST',
        cookie: member,
        body: { members: [{ type: 'app', slug: 'merch-web' }] },
      })
    ).status,
    404,
    'an invisible group',
  );
  assert.equal((await call('/api/apps/patio-web', { cookie: member })).json.app.group.slug, 'patio');
  const back = await call('/api/groups/merch/members', {
    method: 'POST',
    cookie: member,
    body: {
      members: [
        { type: 'app', slug: 'merch-web' },
        { type: 'project', slug: 'demo' },
      ],
    },
  });
  assert.equal(back.json.group.members.length, 3, back.text);

  // MCP: list, set, the group in list tools and hangar_status; read-only tokens only list.
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'groups' } })).json.token;
  const ro = (
    await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'groups-ro', readOnly: true } })
  ).json.token;
  const tool = async (t: string, name: string, args: Record<string, unknown>) => {
    const r = (await mcp(t, 'tools/call', { name, arguments: args })).json.result;
    return {
      error: r.isError === true,
      text: r.content[0].text as string,
      json: r.isError ? null : JSON.parse(r.content[0].text),
    };
  };
  const listed = await tool(tok, 'hangar_groups', { action: 'list' });
  assert.ok(
    listed.json.groups.some((g: any) => g.slug === 'merch' && g.members.length === 3),
    listed.text,
  );
  assert.ok(!listed.text.includes('internal'));
  const set = await tool(tok, 'hangar_groups', { action: 'set', type: 'app', slug: 'merch-api', group: 'merch' });
  assert.equal(set.json.group.slug, 'merch', set.text);
  assert.equal(
    (await tool(tok, 'hangar_groups', { action: 'set', type: 'app', slug: 'admsite', group: 'merch' })).error,
    true,
  );
  assert.equal((await tool(tok, 'app_list', {})).json.find((a: any) => a.slug === 'merch-api').group.slug, 'merch');
  assert.equal((await tool(tok, 'service_list', {})).json.find((s: any) => s.slug === 'plcache').group.slug, 'patio');
  const st = await tool(tok, 'hangar_status', {});
  assert.equal(st.json.apps.find((a: any) => a.slug === 'merch-api').group, 'merch');
  assert.ok(st.json.groups.some((g: any) => g.slug === 'patio'));
  assert.equal((await tool(ro, 'hangar_groups', { action: 'list' })).error, false);
  assert.equal((await tool(ro, 'hangar_groups', { action: 'create', name: 'Nope' })).error, true);
  const mc = await tool(tok, 'hangar_groups', {
    action: 'create',
    name: 'Tmp',
    members: [{ type: 'service', slug: 'plcache' }],
  });
  assert.equal(mc.json.created.slug, 'tmp', mc.text);
  assert.equal((await tool(tok, 'hangar_groups', { action: 'delete', group: 'tmp' })).json.deleted, 'tmp');
  assert.equal(
    (await call('/api/services/plcache', { cookie: member })).json.service.group,
    null,
    'deleting a group keeps its members',
  );

  // Deleting a group keeps its members (ungrouped); deleting a resource leaves its group.
  assert.equal((await call('/api/groups/merch', { method: 'DELETE', cookie: admin })).status, 200);
  assert.equal((await call('/api/groups/merch', { cookie: member })).status, 404);
  assert.equal((await call('/api/projects/demo', { cookie: member })).json.project.group, null);
  assert.equal((await call('/api/apps/merch-web', { cookie: member })).json.app.group, null);
  assert.equal(
    (await call('/api/apps/patio-web', { method: 'DELETE', cookie: member, body: { confirm: 'patio-web' } })).status,
    200,
  );
  const left = (await call('/api/groups/patio', { cookie: member })).json.group;
  assert.equal(left.members.length, 0, JSON.stringify(left));
  assert.equal(left.canEdit, true);
  // Audit.
  const log = (await call('/api/audit?kind=group&limit=100', { cookie: admin })).json.entries as {
    action: string;
    target: string;
  }[];
  for (const a of ['group.create', 'group.rename', 'group.delete', 'group.member', 'group.suggestion.dismiss'])
    assert.ok(
      log.some((e) => e.action === a),
      a,
    );
  for (const s of ['patio-api', 'merch-web', 'merch-api', 'admsite'])
    await call(`/api/apps/${s}`, { method: 'DELETE', cookie: s === 'admsite' ? admin : member, body: { confirm: s } });
  await call('/api/services/plcache', { method: 'DELETE', cookie: member, body: { confirm: 'plcache' } });
});

test('group canvas: graph (service links, Supabase, path routes, workers, cron), access, shared layout, MCP get', async () => {
  const waitSvc = async (slug: string) =>
    waitFor(async () => (await call(`/api/services/${slug}`, { cookie: member })).json.service?.status === 'running');
  for (const [template, slug] of [
    ['postgres', 'stdb'],
    ['redis', 'stcache'],
  ]) {
    assert.equal(
      (await call('/api/services', { method: 'POST', cookie: member, body: { template, slug } })).status,
      201,
    );
    await waitSvc(slug);
  }
  const mk = async (cookie: string, body: Record<string, unknown>) => {
    const r = await call('/api/apps', { method: 'POST', cookie, body });
    assert.equal(r.status, 201, r.text);
    await waitApp(String(body.slug), cookie, (j) => j.app.status === 'live');
  };
  await mk(member, { slug: 'store-web', repoUrl: 'acme/store', rootDir: 'web', domain: 'store.example.com' });
  await mk(member, {
    slug: 'store-api',
    repoUrl: 'acme/store',
    rootDir: 'api',
    domain: 'stapi.example.com',
    services: ['stdb', 'stcache'],
    supabaseProject: 'demo',
  });
  // The admin's back office uses the member's database.
  await mk(admin, {
    slug: 'store-admin',
    repoUrl: 'acme/store-admin',
    domain: 'stadmin.example.com',
    services: ['stdb'],
  });
  const rt = await call('/api/apps/store-api/routes', {
    method: 'PUT',
    cookie: member,
    body: {
      routes: [
        { domain: 'store.example.com', pathPrefix: '/api/' },
        { domain: 'store.example.com', pathPrefix: '/ws/' },
      ],
    },
  });
  assert.equal(rt.status, 200, rt.text);
  assert.equal(
    (
      await call('/api/apps/store-api/jobs', {
        method: 'POST',
        cookie: member,
        body: { kind: 'worker', name: 'queue', command: 'node worker.js' },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await call('/api/apps/store-api/jobs', {
        method: 'POST',
        cookie: member,
        body: { kind: 'cron', name: 'nightly', command: 'npm run cleanup', schedule: '0 3 * * *' },
      })
    ).status,
    201,
  );
  const members = [
    ['app', 'store-web'],
    ['app', 'store-api'],
    ['service', 'stdb'],
    ['service', 'stcache'],
    ['project', 'demo'],
  ].map(([type, slug]) => ({ type, slug }));
  assert.equal(
    (await call('/api/groups', { method: 'POST', cookie: member, body: { name: 'Store', members } })).status,
    201,
  );
  assert.equal(
    (await call('/api/apps/store-admin/group', { method: 'PUT', cookie: admin, body: { group: 'store' } })).status,
    200,
  );

  type G = {
    nodes: any[];
    edges: { from: string; to: string; kind: string; label: string }[];
    layout: Record<string, [number, number]>;
  };
  const graph = async (cookie: string) => {
    const r = await call('/api/groups/store/graph', { cookie });
    assert.equal(r.status, 200, r.text);
    return r.json as G;
  };
  let g = await graph(member);
  assert.deepEqual(g.nodes.map((n) => n.id).sort(), [
    'app:store-api',
    'app:store-web',
    'job:store-api:nightly',
    'job:store-api:queue',
    'project:demo',
    'service:stcache',
    'service:stdb',
  ]);
  const edges = (x: G) => x.edges.map((e) => `${e.kind} ${e.from} > ${e.to}${e.label ? ` [${e.label}]` : ''}`).sort();
  assert.deepEqual(edges(g), [
    'job job:store-api:nightly > app:store-api',
    'job job:store-api:queue > app:store-api',
    'route app:store-web > app:store-api [/api/, /ws/]',
    'service app:store-api > service:stcache [uses]',
    'service app:store-api > service:stdb [uses]',
    'supabase app:store-api > project:demo [Supabase]',
  ]);
  const node = (x: G, id: string) => x.nodes.find((n) => n.id === id);
  assert.equal(node(g, 'app:store-web').domain, 'store.example.com');
  assert.equal(node(g, 'app:store-api').lastDeploy.status, 'live');
  assert.deepEqual(node(g, 'service:stdb').volumes, [
    { name: 'stdb-data', path: '/var/lib/postgresql/data', container: 'postgres' },
  ]);
  assert.equal(node(g, 'service:stdb').templateName, 'PostgreSQL');
  assert.deepEqual(node(g, 'service:stcache').volumes, [], 'no volumes known (template without them)');
  assert.ok(node(g, 'project:demo').components.includes('auth'));
  assert.equal(node(g, 'job:store-api:nightly').type, 'cron');
  assert.equal(node(g, 'job:store-api:nightly').schedule, '0 3 * * *');
  assert.equal(node(g, 'job:store-api:queue').type, 'worker');
  assert.ok(!JSON.stringify(g).includes('store-admin'), 'the member does not see the admin app or its edge');
  // The admin sees everything, the back office's edge included.
  const ga = await graph(admin);
  assert.equal(ga.nodes.length, 8);
  assert.ok(edges(ga).includes('service app:store-admin > service:stdb [uses]'));

  // Layout: merged, rounded, only visible nodes; the same for everyone; reset touches only what one sees.
  const put = (cookie: string, positions: unknown) =>
    call('/api/groups/store/layout', { method: 'PUT', cookie, body: { positions } });
  let r = await put(member, { 'app:store-web': [10.4, -20.6], 'app:store-admin': [5, 5], bogus: [1, 1] });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.layout, { 'app:store-web': [10, -21] });
  assert.equal((await put(member, { 'app:store-web': ['x', 1] })).status, 400);
  assert.equal((await put(member, { 'app:store-web': [1e9, 1] })).status, 400);
  assert.equal((await put(member, 'abc')).status, 400);
  await put(admin, { 'app:store-admin': [300, 400], 'service:stdb': [0, 500] });
  assert.deepEqual((await graph(admin)).layout, {
    'app:store-web': [10, -21],
    'app:store-admin': [300, 400],
    'service:stdb': [0, 500],
  });
  assert.deepEqual(
    (await graph(member)).layout,
    { 'app:store-web': [10, -21], 'service:stdb': [0, 500] },
    'shared, filtered',
  );
  r = await put(member, null);
  assert.deepEqual(r.json.layout, {});
  assert.deepEqual(
    (await graph(admin)).layout,
    { 'app:store-admin': [300, 400] },
    "the member's reset keeps what they cannot see",
  );

  // A group the member cannot see; an empty group.
  assert.equal((await call('/api/groups', { method: 'POST', cookie: admin, body: { name: 'Empty' } })).status, 201);
  assert.equal((await call('/api/groups/empty/graph', { cookie: member })).status, 404);
  assert.equal(
    (await call('/api/groups/empty/layout', { method: 'PUT', cookie: member, body: { positions: null } })).status,
    404,
  );
  const empty = (await call('/api/groups/empty/graph', { cookie: admin })).json;
  assert.deepEqual([empty.nodes, empty.edges, empty.layout], [[], [], {}]);

  // MCP: the same graph for an AI; read-only tokens may read it.
  const ro = (
    await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'canvas-ro', readOnly: true } })
  ).json.token;
  const res = (await mcp(ro, 'tools/call', { name: 'hangar_groups', arguments: { action: 'get', group: 'Store' } }))
    .json.result;
  assert.equal(res.isError, undefined, res.content[0].text);
  const got = JSON.parse(res.content[0].text);
  assert.equal(got.slug, 'store');
  assert.equal(got.nodes.length, 7);
  assert.ok(
    got.edges.some(
      (e: any) =>
        e.kind === 'route' && e.from === 'app:store-web' && e.to === 'app:store-api' && e.label === '/api/, /ws/',
    ),
  );
  assert.ok(got.nodes.find((n: any) => n.id === 'service:stdb').volumes.includes('stdb-data'));
  assert.ok(!res.content[0].text.includes('store-admin'));

  // Deleting a resource drops its node, its edges and (on the next save) its position.
  assert.equal(
    (await call('/api/apps/store-web', { method: 'DELETE', cookie: member, body: { confirm: 'store-web' } })).status,
    200,
  );
  g = await graph(member);
  assert.ok(!g.nodes.some((n) => n.id === 'app:store-web') && !g.edges.some((e) => e.kind === 'route'));
  for (const [s, c] of [
    ['store-api', member],
    ['store-admin', admin],
  ])
    await call(`/api/apps/${s}`, { method: 'DELETE', cookie: c, body: { confirm: s } });
  for (const s of ['stdb', 'stcache'])
    await call(`/api/services/${s}`, { method: 'DELETE', cookie: member, body: { confirm: s } });
  for (const s of ['store', 'empty'])
    assert.equal((await call(`/api/groups/${s}`, { method: 'DELETE', cookie: admin })).status, 200);
});

test('quotas: counts, memory, CPU ceiling, allowed servers and domains, soft disk, admin unrestricted, MCP', async () => {
  // Defaults for new members; a member cannot set them.
  assert.equal(
    (await call('/api/quota-defaults', { method: 'PUT', cookie: member, body: { quota: null } })).status,
    403,
  );
  let r = await call('/api/quota-defaults', {
    method: 'PUT',
    cookie: admin,
    body: { quota: { preset: 'small', cpuTotal: 2, domains: ['*.friends.example.com'] } },
  });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(
    [
      r.json.defaults.preset,
      r.json.defaults.apps,
      r.json.defaults.memoryMb,
      r.json.defaults.cpuMax,
      r.json.defaults.cpuTotal,
    ],
    ['custom', 2, 1024, 1, 2],
  );
  assert.equal(
    (await call('/api/quota-defaults', { method: 'PUT', cookie: admin, body: { quota: { apps: -1 } } })).status,
    400,
  );
  assert.equal(
    (await call('/api/quota-defaults', { method: 'PUT', cookie: admin, body: { quota: { cpuMax: 0.01 } } })).status,
    400,
  );
  assert.equal(
    (
      await call('/api/quota-defaults', {
        method: 'PUT',
        cookie: admin,
        body: { quota: { domains: ['not a domain'] } },
      })
    ).status,
    400,
  );
  // A new member gets them; existing members stay unlimited; admins are never limited.
  const inv = await call('/api/users/invite', { method: 'POST', cookie: admin, body: { email: 'friend@example.com' } });
  const acc = await call('/api/invites/accept', {
    method: 'POST',
    body: { token: inv.json.url.split('#token=')[1], password: 'friend-password-1' },
  });
  assert.equal(acc.status, 200, acc.text);
  const friend = cookieOf(acc.setCookie);
  let mine = (await call('/api/me/quota', { cookie: friend })).json;
  assert.deepEqual(
    [mine.unlimited, mine.quota.preset, mine.quota.memoryMb, mine.cpuDefault, mine.usage.apps],
    [false, 'custom', 1024, 1, 0],
  );
  assert.equal((await call('/api/me/quota', { cookie: member })).json.unlimited, true);
  assert.equal((await call('/api/me/quota', { cookie: admin })).json.unlimited, true);
  const listed = (await call('/api/users', { cookie: admin })).json;
  const friendRow = listed.users.find((u: { email: string }) => u.email === 'friend@example.com');
  assert.equal(friendRow.quota.apps, 2);
  assert.deepEqual(Object.keys(listed.presets), ['small', 'medium', 'large']);
  assert.equal(listed.users.find((u: { role: string }) => u.role === 'admin').unlimited, true);
  const adminId = listed.users.find((u: { role: string }) => u.role === 'admin').id;
  assert.equal(
    (await call(`/api/users/${adminId}/quota`, { method: 'PUT', cookie: admin, body: { quota: { preset: 'small' } } }))
      .status,
    400,
    'admins have no quota',
  );

  // Domains: only under the allowed suffixes, for main and redirect domains.
  const appBody = { name: 'F1', slug: 'fapp1', repoUrl: 'acme/web' };
  r = await call('/api/apps', { method: 'POST', cookie: friend, body: { ...appBody, domain: 'fapp1.example.com' } });
  assert.equal(r.status, 403, r.text);
  assert.equal(r.json.code, 'QUOTA_DOMAIN_NOT_ALLOWED');
  assert.deepEqual(r.json.params, {
    owner: 'friend@example.com',
    domain: 'fapp1.example.com',
    allowed: '*.friends.example.com',
  });
  r = await call('/api/apps', {
    method: 'POST',
    cookie: friend,
    body: { ...appBody, domain: 'fapp1.friends.example.com', redirectDomains: ['www.fapp1.example.com'] },
  });
  assert.equal(r.status, 403, 'redirect domain outside the suffix');
  r = await call('/api/apps', {
    method: 'POST',
    cookie: friend,
    body: { ...appBody, domain: 'fapp1.friends.example.com', redirectDomains: ['www.fapp1.friends.example.com'] },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.app.cpus, 1, 'the CPU ceiling is the default');
  await waitApp('fapp1', friend, (j) => j.app.status === 'live');
  assert.equal((appDeploys.at(-1) as any).cpus, 1, 'sent to the agent');
  assert.equal(
    (
      await call('/api/apps/fapp1', {
        method: 'PATCH',
        cookie: friend,
        body: { redirectDomains: ['fapp1.example.org'] },
      })
    ).status,
    403,
  );
  assert.equal(
    (await call('/api/apps/fapp1', { method: 'PATCH', cookie: friend, body: { domain: 'friends.example.com' } }))
      .status,
    403,
    '*.x does not cover x',
  );

  // CPU: at most the ceiling, never without a limit.
  r = await call('/api/apps/fapp1', { method: 'PATCH', cookie: friend, body: { cpus: 2 } });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'QUOTA_CPU_PER_RESOURCE');
  assert.equal(r.json.params.max, 1);
  assert.equal(
    (await call('/api/apps/fapp1', { method: 'PATCH', cookie: friend, body: { cpus: null } })).json.code,
    'QUOTA_CPU_LIMIT_REQUIRED',
  );
  assert.equal((await call('/api/apps/fapp1', { method: 'PATCH', cookie: friend, body: { cpus: '0,5' } })).status, 200);
  assert.equal(
    (await call('/api/apps/fapp1', { method: 'PATCH', cookie: friend, body: { cpus: 'lots' } })).status,
    400,
  );
  // Memory: the total of the running resources.
  r = await call('/api/apps/fapp1', { method: 'PATCH', cookie: friend, body: { memory: '2g' } });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'QUOTA_MEMORY_LIMIT');
  assert.deepEqual(r.json.params, { owner: 'friend@example.com', limit: '1 GB', used: '0 MB', requested: '2 GB' });
  assert.equal(
    (await call('/api/apps/fapp1', { method: 'PATCH', cookie: friend, body: { memory: '512m', name: 'F1 again' } }))
      .status,
    200,
    'unchanged memory is no change',
  );
  // A worker counts too.
  r = await call('/api/apps/fapp1/jobs', {
    method: 'POST',
    cookie: friend,
    body: { kind: 'worker', name: 'big', command: 'node w.js', memory: '768m' },
  });
  assert.equal(r.status, 403, r.text);
  r = await call('/api/apps', {
    method: 'POST',
    cookie: friend,
    body: { name: 'F2', slug: 'fapp2', repoUrl: 'acme/web', domain: 'fapp2.friends.example.com', memory: '256m' },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.app.cpus, 1);
  await waitApp('fapp2', friend, (j) => j.app.status === 'live');
  // Count: at most 2 apps.
  r = await call('/api/apps', {
    method: 'POST',
    cookie: friend,
    body: { name: 'F3', slug: 'fapp3', repoUrl: 'acme/web', domain: 'fapp3.friends.example.com', memory: '64m' },
  });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'QUOTA_APPS_LIMIT');
  assert.equal(r.json.params.max, 2);

  // Services: no unlimited size with a memory quota; size within the memory left.
  assert.equal(
    (
      await call('/api/services', {
        method: 'POST',
        cookie: friend,
        body: { template: 'postgres', slug: 'fcache', size: 'unlimited' },
      })
    ).json.code,
    'QUOTA_UNLIMITED_SIZE_NOT_ALLOWED',
  );
  assert.equal(
    (
      await call('/api/services', {
        method: 'POST',
        cookie: friend,
        body: { template: 'redis', slug: 'fcache', size: 'large' },
      })
    ).json.code,
    'QUOTA_MEMORY_LIMIT',
  );
  r = await call('/api/services', { method: 'POST', cookie: friend, body: { template: 'redis', slug: 'fcache' } });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.service.cpus, 0.5, 'what is left of the CPU total (2): 0.5 + 1 used');
  await waitFor(() => fakeServices.get('fcache')?.cpus === '0.5');
  await waitFor(async () => (await call('/api/services/fcache', { cookie: friend })).json.service.status === 'running');
  assert.equal(
    (await call('/api/services/fcache/size', { method: 'PUT', cookie: friend, body: { size: 'large' } })).json.code,
    'QUOTA_MEMORY_LIMIT',
  );
  const cpuTotal = (
    await call('/api/services/fcache/size', { method: 'PUT', cookie: friend, body: { size: 'small', cpus: 1 } })
  ).json;
  assert.equal(cpuTotal.code, 'QUOTA_CPU_TOTAL_LIMIT');
  assert.equal(cpuTotal.params.total, 2);
  // Supabase project: its estimate (370 MB with the default components) does not fit next to 512 + 256 + 128 MB...
  r = await call('/api/projects', {
    method: 'POST',
    cookie: friend,
    body: { name: 'FP', slug: 'fproj', domain: 'fproj.friends.example.com' },
  });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'QUOTA_MEMORY_LIMIT');
  assert.deepEqual(r.json.params, { owner: 'friend@example.com', limit: '1 GB', used: '896 MB', requested: '370 MB' });
  // ...until an app stops (stopped resources take no memory).
  assert.equal((await call('/api/apps/fapp2/actions/stop', { method: 'POST', cookie: friend })).status, 200);
  r = await call('/api/projects', {
    method: 'POST',
    cookie: friend,
    body: { name: 'FP', slug: 'fproj', domain: 'fproj.friends.example.com' },
  });
  assert.equal(r.status, 201, r.text);
  await waitFor(() => projectBodies.some((x) => x.slug === 'fproj'));
  assert.equal(projectBodies.find((x) => x.slug === 'fproj')!.body.cpus, '1', 'the CPU cap goes to the agent');
  await waitFor(async () => (await call('/api/projects/fproj', { cookie: friend })).json.project.status === 'running');
  assert.equal(
    (await call('/api/apps/fapp2/actions/start', { method: 'POST', cookie: friend })).json.code,
    'QUOTA_MEMORY_LIMIT',
  );
  assert.equal(
    (
      await call('/api/projects', {
        method: 'POST',
        cookie: friend,
        body: { name: 'FP2', slug: 'fproj2', domain: 'fproj2.friends.example.com', components: {} },
      })
    ).json.code,
    'QUOTA_PROJECTS_LIMIT',
  );
  assert.equal(
    (
      await call('/api/projects/fproj/clone', {
        method: 'POST',
        cookie: friend,
        body: { name: 'FPc', slug: 'fprojc', domain: 'fprojc.friends.example.com' },
      })
    ).json.code,
    'QUOTA_PROJECTS_LIMIT',
  );
  const notAllowed = (
    await call('/api/projects/fproj/domains', {
      method: 'POST',
      cookie: friend,
      body: { domain: 'fproj.example.net' },
    })
  ).json;
  assert.equal(notAllowed.code, 'QUOTA_DOMAIN_NOT_ALLOWED');
  assert.equal(notAllowed.params.domain, 'fproj.example.net');
  assert.equal(
    (
      await call('/api/projects/fproj/domains', {
        method: 'POST',
        cookie: friend,
        body: { domain: 'db.fproj.friends.example.com' },
      })
    ).status,
    201,
  );
  assert.equal(
    (await call('/api/projects/fproj/features', { method: 'PUT', cookie: friend, body: { realtime: true } })).json.code,
    'QUOTA_MEMORY_LIMIT',
    'more components, more memory',
  );
  mine = (await call('/api/me/quota', { cookie: friend })).json;
  assert.deepEqual(
    [mine.usage.projects, mine.usage.apps, mine.usage.services, mine.usage.memoryMb, mine.usage.cpuTotal],
    [1, 2, 1, 1010, 2],
  );

  // The quota is the owner's: an admin changing the member's app stays inside it...
  r = await call('/api/apps/fapp1', { method: 'PATCH', cookie: admin, body: { memory: '2g' } });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'QUOTA_MEMORY_LIMIT');
  assert.equal(r.json.params.owner, 'friend@example.com');
  // ...while the admin's own resources are unlimited (any domain, CPU, size).
  r = await call('/api/services', {
    method: 'POST',
    cookie: admin,
    body: { template: 'postgres', slug: 'admbig', size: 'unlimited', cpus: 8 },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.service.cpus, 8);
  // A bigger quota lets it through; changes are audited.
  const friendId = friendRow.id;
  r = await call(`/api/users/${friendId}/quota`, {
    method: 'PUT',
    cookie: admin,
    body: { quota: { preset: 'medium', domains: ['*.friends.example.com'] } },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.quota.memoryMb, 4096);
  assert.equal((await call('/api/apps/fapp1', { method: 'PATCH', cookie: admin, body: { memory: '1g' } })).status, 200);
  assert.equal((await call('/api/apps/fapp2/actions/start', { method: 'POST', cookie: friend })).status, 200);
  const auditRows = (await call('/api/audit?kind=quota&limit=200', { cookie: admin })).json.entries as {
    action: string;
    target: string;
    detail: string;
  }[];
  assert.ok(
    auditRows.some((e) => e.action === 'quota.set' && e.target === 'friend@example.com' && /^Medium/.test(e.detail)),
    JSON.stringify(auditRows.slice(0, 3)),
  );
  assert.ok(auditRows.some((e) => e.action === 'quota.defaults'));
  assert.ok(
    auditRows.some(
      (e) => e.action === 'quota.denied' && e.target === 'friend@example.com' && /at most 2 apps/.test(e.detail),
    ),
  );

  // Soft disk limit: over it, no new deploys or resources (an admin's are not affected).
  fakeDisk = { 'app:fapp1': 50e9, 'service:fcache': 1e9, 'app:web': 99e9 };
  assert.equal((await call('/api/quota/disk/refresh', { method: 'POST', cookie: friend })).status, 403);
  assert.equal((await call('/api/quota/disk/refresh', { method: 'POST', cookie: admin })).status, 200);
  mine = (await call('/api/me/quota', { cookie: friend })).json;
  assert.equal(mine.usage.diskBytes, 51e9);
  r = await call('/api/apps/fapp1/deploy', { method: 'POST', cookie: friend });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'QUOTA_DISK_LIMIT');
  assert.deepEqual(r.json.params, { owner: 'friend@example.com', used: 51, limit: 40 });
  assert.equal(
    (await call('/api/services', { method: 'POST', cookie: friend, body: { template: 'postgres', slug: 'fpg' } })).json
      .code,
    'QUOTA_DISK_LIMIT',
  );
  const firstLive = (await call('/api/apps/fapp1', { cookie: friend })).json.deployments.find(
    (d: { status: string }) => d.status === 'live',
  );
  assert.equal(
    (await call(`/api/apps/fapp1/rollback/${firstLive.id}`, { method: 'POST', cookie: friend })).status,
    202,
    'a rollback needs no new disk',
  );
  await waitApp(
    'fapp1',
    friend,
    (j) =>
      j.deployments[0].trigger === 'rollback' &&
      j.deployments[0].status !== 'queued' &&
      j.deployments[0].status !== 'building',
  );
  fakeDisk = {};
  await call('/api/quota/disk/refresh', { method: 'POST', cookie: admin });
  assert.equal((await call('/api/apps/fapp1/deploy', { method: 'POST', cookie: friend })).status, 202);
  await waitApp('fapp1', friend, (j) => j.deployments[0].trigger === 'manual' && j.deployments[0].status === 'live');

  // Allowed servers: pickers, creation (default and explicit) and moves.
  const add = await call('/api/servers', { method: 'POST', cookie: admin, body: { name: 'qnode' } });
  assert.equal(add.status, 200, add.text);
  const seenQ: string[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${CORE_PORT}/api/nodes/connect`);
  const welcome = new Promise<void>((ok) => {
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.t === 'welcome') ok();
      if (m.t !== 'req') return;
      seenQ.push(`${m.method} ${m.path}`);
      const body = m.path.startsWith('/ports/')
        ? { free: true }
        : m.path === '/services'
          ? { services: [] }
          : m.path === '/disk/usage'
            ? { bytes: {} }
            : m.path.endsWith('/folders')
              ? { folders: [] }
              : {};
      ws.send(JSON.stringify({ t: 'res', id: m.id, status: 200, body }));
    };
  });
  ws.onopen = () =>
    ws.send(
      JSON.stringify({
        t: 'hello',
        token: add.json.token,
        info: {
          hostname: 'q',
          arch: 'arm64',
          cpus: 2,
          memTotal: 4e9,
          commit: 'x',
          proxyMode: 'nginx',
          ipv4: '198.51.100.20',
          ipv6: null,
        },
      }),
    );
  await welcome;
  assert.deepEqual((await call('/api/servers/choices', { cookie: friend })).json, {
    main: 'Main server',
    mainNamed: false,
    mainAllowed: true,
    servers: [{ name: 'qnode', online: true, arch: 'arm64' }],
  });
  assert.equal(
    (
      await call(`/api/users/${friendId}/quota`, {
        method: 'PUT',
        cookie: admin,
        body: { quota: { preset: 'medium', domains: ['*.friends.example.com'], servers: ['qnode'] } },
      })
    ).status,
    200,
  );
  const choices = (await call('/api/servers/choices', { cookie: friend })).json;
  assert.deepEqual([choices.mainAllowed, choices.servers.map((x: { name: string }) => x.name)], [false, ['qnode']]);
  assert.equal(
    (await call('/api/servers/choices', { cookie: member })).json.mainAllowed,
    true,
    'other members see every server',
  );
  r = await call('/api/services', {
    method: 'POST',
    cookie: friend,
    body: { template: 'redis', slug: 'fq1', server: 'main' },
  });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'QUOTA_SERVER_NOT_ALLOWED');
  assert.equal(r.json.params.allowed, 'qnode');
  r = await call('/api/services', { method: 'POST', cookie: friend, body: { template: 'redis', slug: 'fq1' } });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.service.serverName, 'qnode', 'no choice: the first allowed server');
  await waitFor(() => seenQ.includes('POST /services/fq1'));
  // Moving the member's app (admin only) follows the owner's servers too.
  const qid = (await call('/api/servers', { cookie: admin })).json.servers.find(
    (x: { name: string }) => x.name === 'qnode',
  ).id;
  assert.equal(
    (
      await call(`/api/users/${friendId}/quota`, {
        method: 'PUT',
        cookie: admin,
        body: { quota: { preset: 'medium', domains: ['*.friends.example.com'], servers: [0] } },
      })
    ).status,
    200,
  );
  r = await call('/api/apps/fapp2/move', { method: 'POST', cookie: admin, body: { server: 'qnode' } });
  assert.equal(r.status, 403, r.text);
  assert.equal(r.json.code, 'QUOTA_SERVER_NOT_ALLOWED');
  assert.equal(r.json.params.server, 'qnode');

  // MCP: the member's quota in hangar_status, tools refused over it; admins read and set quotas.
  const ftok = (await call('/api/mcp/tokens', { method: 'POST', cookie: friend, body: { name: 'quota' } })).json.token;
  let res = (await mcp(ftok, 'tools/call', { name: 'hangar_status', arguments: {} })).json.result;
  const st = JSON.parse(res.content[0].text);
  assert.equal(st.quota.apps, '2 of 5');
  assert.equal(st.quota.cpu_per_resource, 2);
  assert.deepEqual(st.quota.servers, ['Main server']);
  assert.deepEqual(st.quota.domains.allowed, ['*.friends.example.com']);
  res = (
    await mcp(ftok, 'tools/call', {
      name: 'app_create',
      arguments: { slug: 'fmcp', repo_url: 'acme/web', domain: 'fmcp.example.com' },
    })
  ).json.result;
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /\[QUOTA_DOMAIN_NOT_ALLOWED\].*fmcp\.example\.com is not allowed/);
  res = (await mcp(ftok, 'tools/call', { name: 'app_update', arguments: { app: 'fapp2', cpus: 3 } })).json.result;
  assert.match(res.content[0].text, /\[QUOTA_CPU_PER_RESOURCE\].*at most 2 CPU cores per resource/);
  res = (
    await mcp(ftok, 'tools/call', {
      name: 'service_create',
      arguments: { type: 'redis', slug: 'fmcpsvc', server: 'qnode' },
    })
  ).json.result;
  assert.match(res.content[0].text, /\[QUOTA_SERVER_NOT_ALLOWED\].*the server qnode is not allowed/);
  const ftools = (await mcp(ftok, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  assert.ok(!ftools.includes('hangar_user_quota'), 'admin only');
  const atok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'quota-admin' } })).json
    .token;
  res = (await mcp(atok, 'tools/call', { name: 'hangar_status', arguments: {} })).json.result;
  assert.equal(JSON.parse(res.content[0].text).quota, 'unlimited');
  res = (
    await mcp(atok, 'tools/call', {
      name: 'hangar_user_quota',
      arguments: { action: 'get', user: 'friend@example.com' },
    })
  ).json.result;
  const got = JSON.parse(res.content[0].text);
  assert.equal(got.quota.limits.preset, 'medium');
  assert.equal(got.quota.usage.services, '2 of 5');
  res = (
    await mcp(atok, 'tools/call', {
      name: 'hangar_user_quota',
      arguments: {
        action: 'set',
        user: 'friend@example.com',
        quota: { preset: 'large', servers: null, domains: null },
      },
    })
  ).json.result;
  assert.equal(res.isError, undefined, res.content[0].text);
  assert.equal(JSON.parse(res.content[0].text).quota.limits.apps, 10);
  assert.equal((await call('/api/servers/choices', { cookie: friend })).json.mainAllowed, true);
  res = (await mcp(atok, 'tools/call', { name: 'hangar_user_quota', arguments: { action: 'list' } })).json.result;
  assert.ok(
    JSON.parse(res.content[0].text).members.some(
      (m: { email: string; quota: string }) => m.email === 'member@example.com' && m.quota === 'unlimited (no quota)',
    ),
  );
  assert.ok(
    (await call('/api/audit?kind=quota&limit=5', { cookie: admin })).json.entries.some(
      (e: { action: string; detail: string }) => e.action === 'quota.set' && /^Large/.test(e.detail),
    ),
  );

  // Clean-up (the server goes last).
  for (const t of (await call('/api/mcp/tokens', { cookie: friend })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: friend });
  for (const t of (await call('/api/mcp/tokens', { cookie: admin })).json.tokens.filter(
    (x: { name: string }) => x.name === 'quota-admin',
  ))
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: admin });
  for (const a of ['fapp1', 'fapp2'])
    assert.equal(
      (await call(`/api/apps/${a}`, { method: 'DELETE', cookie: friend, body: { confirm: a } })).status,
      200,
    );
  for (const x of ['fcache', 'fq1'])
    assert.equal(
      (await call(`/api/services/${x}`, { method: 'DELETE', cookie: friend, body: { confirm: x } })).status,
      200,
    );
  assert.equal(
    (await call('/api/services/admbig', { method: 'DELETE', cookie: admin, body: { confirm: 'admbig' } })).status,
    200,
  );
  assert.equal(
    (await call('/api/projects/fproj', { method: 'DELETE', cookie: friend, body: { confirm: 'fproj' } })).status,
    200,
  );
  await waitFor(
    async () =>
      !(await call('/api/services', { cookie: admin })).json.services.some((x: { slug: string }) =>
        ['fq1', 'fcache', 'admbig'].includes(x.slug),
      ),
  );
  assert.equal((await call(`/api/servers/${qid}`, { method: 'DELETE', cookie: admin })).status, 200);
  ws.close();
  assert.equal(
    (await call('/api/quota-defaults', { method: 'PUT', cookie: admin, body: { quota: null } })).status,
    200,
  );
});

test('addresses: one list grouped by host, add (main, redirect, path, path-only host), edit, remove, create with a path, access, quota, MCP', async () => {
  const sitesOf = (domain: string) => proxySyncs.at(-1)!.filter((x: any) => x.domain === domain);
  const list = async (cookie: string, q = '') => (await call(`/api/domains${q}`, { cookie })).json;
  const add = (cookie: string, body: unknown) => call('/api/domains', { method: 'POST', cookie, body });
  const edit = (cookie: string, body: unknown) => call('/api/domains', { method: 'PATCH', cookie, body });
  const remove = (cookie: string, address: string) =>
    call(`/api/domains?address=${encodeURIComponent(address)}`, { method: 'DELETE', cookie });
  const group = (j: any, host: string) => j.hosts.find((h: any) => h.host === host);
  const rowsOf = (g: any) => g.rows.map((r: any) => [r.address, r.type, `${r.target.kind}:${r.target.slug}`]);
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { readOnly: true, timeout: 10_000 });
  const count = (sql: string) => (rdb.prepare(sql).get() as { n: number }).n;

  // A Patio-like setup: the static website owns the host, the API app serves paths of it.
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'PL web', slug: 'plweb', repoUrl: 'acme/static-site', domain: 'patio.example.com' },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'PL api', slug: 'plapi', repoUrl: 'acme/web', domain: 'plapi.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('plweb', member, (j) => j.app.status === 'live');
  await waitApp('plapi', member, (j) => j.app.status === 'live');
  const port = (await call('/api/apps/plapi', { cookie: member })).json.deployments[0].host_port;

  // Address parsing.
  for (const address of [
    '',
    'a b',
    'nodot',
    'example.com:8080/x',
    'example.com/a b',
    'example.com/api?x=1',
    'example.com/#x',
    'example.com/../x',
    'example.com/a;b',
    'https://',
  ])
    assert.equal((await add(member, { address, type: 'app', slug: 'plapi' })).status, 400, address);

  // Host + path, the host's root owned by another app on the same server: a route on it.
  let r = await add(member, {
    address: 'https://Patio.example.com/api',
    type: 'app',
    slug: 'plapi',
    stripPrefix: true,
    timeoutS: 120,
  });
  assert.equal(r.status, 201, r.text);
  assert.deepEqual(
    [r.json.action, r.json.address, r.json.host, r.json.dnsServer],
    ['path', 'patio.example.com/api/', 'patio.example.com', ''],
  );
  assert.match(r.json.message, /stays with the app "plweb"/);
  r = await add(member, { address: 'patio.example.com/socket.io/', type: 'app', slug: 'plapi', timeoutS: 86400 });
  assert.equal(r.status, 201, r.text);
  assert.deepEqual(sitesOf('patio.example.com')[0].routes, [
    { prefix: '/api/', strip: true, port, timeout: 120, slug: 'plapi' },
    { prefix: '/socket.io/', strip: false, port, timeout: 86400, slug: 'plapi' },
  ]);
  // A redirect domain of an app that has a main domain; a redirect to a main domain.
  r = await add(member, { address: 'www.patio.example.com', type: 'app', slug: 'plweb' });
  assert.equal(r.json.action, 'redirect', r.text);
  r = await add(member, { address: 'pl.example.com', type: 'redirect', to: 'patio.example.com' });
  assert.equal(r.json.action, 'redirect', r.text);
  assert.deepEqual(sitesOf('pl.example.com')[0], {
    domain: 'pl.example.com',
    kind: 'redirect',
    target: 'patio.example.com',
  });
  assert.deepEqual((await call('/api/apps/plweb', { cookie: member })).json.app.redirectDomains, [
    'pl.example.com',
    'www.patio.example.com',
  ]);
  // One list, grouped by host: the root first, then its paths.
  const j = await list(member);
  let g = group(j, 'patio.example.com');
  assert.deepEqual(rowsOf(g), [
    ['patio.example.com', 'main', 'app:plweb'],
    ['patio.example.com/api/', 'path', 'app:plapi'],
    ['patio.example.com/socket.io/', 'path', 'app:plapi'],
  ]);
  assert.deepEqual(
    g.rows.slice(1).map((x: any) => [x.strip, x.timeout, x.state]),
    [
      [true, 120, 'ok'],
      [false, 86400, 'ok'],
    ],
  );
  assert.deepEqual([g.pathOnly, g.tls.state, g.server, g.rootOwner.slug], [false, 'ok', null, 'plweb']);
  assert.deepEqual(rowsOf(group(j, 'www.patio.example.com')), [['www.patio.example.com', 'redirect', 'app:plweb']]);
  assert.equal(group(j, 'www.patio.example.com').rows[0].redirectTo, 'patio.example.com');
  assert.ok(
    j.targets.apps.some((a: any) => a.slug === 'plapi') && j.targets.projects.some((p: any) => p.slug === 'demo'),
  );
  assert.ok(!j.targets.projects.some((p: any) => p.slug === 'adminproj'), "someone else's project is not a target");
  // One resource's addresses (the read-only lists on resource pages).
  const own = await list(member, '?resource=app:plapi');
  assert.deepEqual(
    own.hosts.flatMap(rowsOf).map((x: string[]) => x[0]),
    ['patio.example.com/api/', 'patio.example.com/socket.io/', 'plapi.example.com'],
  );
  // Refusals: a path on a project, a path for a project, a taken path, a static site serving a path.
  assert.equal(
    (await add(member, { address: 'demo.example.com/api', type: 'app', slug: 'plapi' })).json.code,
    'ROUTE_DOMAIN_NOT_APP_MAIN',
  );
  assert.equal(
    (await add(member, { address: 'patio.example.com/x', type: 'project', slug: 'demo' })).json.code,
    'ADDRESS_PATH_APP_ONLY_DETAIL',
  );
  assert.equal(
    (await add(member, { address: 'plapi.example.com/docs', type: 'app', slug: 'plweb' })).json.code,
    'ROUTE_STATIC_SITE',
  );
  assert.equal(
    (await add(member, { address: 'pl2.example.com', type: 'redirect', to: 'nope.example.com' })).status,
    400,
  );
  assert.equal(
    (await add(member, { address: 'patio.example.com', type: 'app', slug: 'plapi' })).status,
    409,
    'taken host',
  );

  // Host + path, nothing on the host yet: a path-only host (root 404, only the routes).
  r = await add(member, { address: 'hooks.example.com/v1', type: 'app', slug: 'plapi', stripPrefix: true });
  assert.equal(r.status, 201, r.text);
  assert.match(r.json.message, /is a new path-only address/);
  assert.deepEqual(sitesOf('hooks.example.com'), [
    {
      domain: 'hooks.example.com',
      kind: 'routes',
      routes: [{ prefix: '/v1/', strip: true, port, timeout: 60, slug: 'plapi' }],
    },
  ]);
  g = group(await list(member), 'hooks.example.com');
  assert.deepEqual(
    [g.pathOnly, g.rootOwner, rowsOf(g)],
    [true, null, [['hooks.example.com/v1/', 'path', 'app:plapi']]],
  );
  assert.equal(count(`SELECT COUNT(*) AS n FROM route_hosts WHERE domain = 'hooks.example.com'`), 1);
  // The host is taken for everything else; it is removed with its paths, not by itself.
  assert.equal(
    (await add(member, { address: 'hooks.example.com', type: 'app', slug: 'plweb' })).status,
    409,
    'not a redirect',
  );
  assert.equal(
    (await add(member, { address: 'hooks.example.com', type: 'project', slug: 'demo' })).status,
    409,
    'not a project address',
  );
  assert.equal((await remove(member, 'hooks.example.com')).json.code, 'ADDRESS_PATH_ONLY_HOST');
  // The app's own routes API takes an existing path-only host, but makes no new one.
  const own2 = (await call('/api/apps/plapi/routes', { cookie: member })).json.routes.map((x: any) => ({
    domain: x.domain,
    pathPrefix: x.pathPrefix,
    stripPrefix: x.stripPrefix,
    timeoutS: x.timeoutS,
  }));
  assert.equal(
    (
      await call('/api/apps/plapi/routes', {
        method: 'PUT',
        cookie: member,
        body: { routes: [...own2, { domain: 'fresh.example.com', pathPrefix: '/x/' }] },
      })
    ).json.code,
    'ROUTE_HOST_UNUSED',
  );
  assert.equal(
    (await call('/api/apps/plapi/routes', { method: 'PUT', cookie: member, body: { routes: own2 } })).status,
    200,
  );
  assert.equal(
    (await call('/api/apps/plapi/routes', { cookie: member })).json.routes.find(
      (x: any) => x.domain === 'hooks.example.com',
    ).state,
    'ok',
  );

  // Edit: prefix stripping and timeout; then another app serves the path.
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'PL api 2', slug: 'plapi2', repoUrl: 'acme/web', domain: 'plapi2.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('plapi2', member, (x) => x.app.status === 'live');
  const port2 = (await call('/api/apps/plapi2', { cookie: member })).json.deployments[0].host_port;
  r = await edit(member, { address: 'hooks.example.com/v1/', stripPrefix: false, timeoutS: 300 });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(sitesOf('hooks.example.com')[0].routes, [
    { prefix: '/v1/', strip: false, port, timeout: 300, slug: 'plapi' },
  ]);
  assert.equal((await edit(member, { address: 'hooks.example.com/v1/', timeoutS: 5 })).status, 400);
  r = await edit(member, { address: 'hooks.example.com/v1', slug: 'plapi2' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(sitesOf('hooks.example.com')[0].routes, [
    { prefix: '/v1/', strip: false, port: port2, timeout: 300, slug: 'plapi2' },
  ]);
  // An app on the same server takes the root: it adopts the host, the path stays.
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'Hooks web', slug: 'hookweb', repoUrl: 'acme/web', domain: 'hooks.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('hookweb', member, (x) => x.app.status === 'live');
  assert.deepEqual(
    sitesOf('hooks.example.com').map((x: any) => [x.kind, x.slug, x.routes?.map((y: any) => y.slug)]),
    [['app', 'hookweb', ['plapi2']]],
  );
  assert.equal(count(`SELECT COUNT(*) AS n FROM route_hosts`), 0);
  assert.equal((await call('/api/apps/plapi2/routes', { cookie: member })).json.routes[0].state, 'ok');
  // Removing the owner's main address keeps the paths: the host is path-only again.
  r = await remove(member, 'hooks.example.com');
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.message, /the paths on it keep working/);
  assert.deepEqual(
    sitesOf('hooks.example.com').map((x: any) => [x.kind, x.routes.map((y: any) => y.slug)]),
    [['routes', ['plapi2']]],
  );
  assert.equal((await call('/api/apps/hookweb', { cookie: member })).json.app.domain, null);
  // Removing the last path removes the host.
  assert.equal((await remove(member, 'hooks.example.com/v1/')).status, 200);
  assert.deepEqual(sitesOf('hooks.example.com'), []);
  assert.equal(count(`SELECT COUNT(*) AS n FROM route_hosts`), 0);
  // An app's main address cannot go while its redirects point at it, nor with the catch-all.
  assert.equal((await remove(member, 'patio.example.com')).json.code, 'APP_DOMAIN_HAS_REDIRECTS');
  // Make a redirect the main address: the old main redirects to it, the paths on it stop (and say so).
  r = await edit(member, { address: 'pl.example.com', makeMain: true });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.message, /2 path\(s\) on patio\.example\.com no longer work/);
  assert.deepEqual(sitesOf('patio.example.com'), [
    { domain: 'patio.example.com', kind: 'redirect', target: 'pl.example.com' },
  ]);
  assert.equal((await edit(member, { address: 'patio.example.com', makeMain: true })).status, 200);
  assert.equal(sitesOf('patio.example.com')[0].routes.length, 2, 'back: the paths return');
  assert.equal((await remove(member, 'pl.example.com')).status, 200);

  // Creating an app with an address that has a path: no main domain, a route instead.
  r = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'PL ws', slug: 'plws', repoUrl: 'acme/web', domain: 'patio.example.com/ws' },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.app.domain, null);
  await waitApp('plws', member, (x) => x.app.status === 'live');
  const portWs = (await call('/api/apps/plws', { cookie: member })).json.deployments[0].host_port;
  assert.deepEqual(
    sitesOf('patio.example.com')[0].routes.find((x: any) => x.slug === 'plws'),
    { prefix: '/ws/', strip: false, port: portWs, timeout: 60, slug: 'plws' },
  );
  // On a host nothing uses yet (explicit address field): a path-only host.
  r = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'New', slug: 'plnew', repoUrl: 'acme/web', address: 'newhost.example.com/api' },
  });
  assert.equal(r.status, 201, r.text);
  assert.ok(
    proxySyncs.some((l) =>
      l.some(
        (x: any) =>
          x.domain === 'newhost.example.com' &&
          x.kind === 'routes' &&
          x.routes[0].prefix === '/api/' &&
          x.routes[0].port === null,
      ),
    ),
    '503 until deployed',
  );
  await waitApp('plnew', member, (x) => x.app.status === 'live');
  assert.ok(sitesOf('newhost.example.com')[0].routes[0].port > 0);
  // A taken path is refused before anything is made; no redirects without a main domain.
  r = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: { name: 'Bad', slug: 'plbad', repoUrl: 'acme/web', domain: 'patio.example.com/api' },
  });
  assert.equal(r.status, 409, r.text);
  assert.equal((await call('/api/apps/plbad', { cookie: member })).status, 404);
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: {
          name: 'Bad',
          slug: 'plbad',
          repoUrl: 'acme/web',
          domain: 'x2.example.com/api',
          redirectDomains: ['y2.example.com'],
        },
      })
    ).status,
    400,
  );

  // Supabase: an extra address, made the main one and back; the main one cannot go; a redirect to it.
  r = await add(member, { address: 'demo2.example.com', type: 'project', slug: 'demo' });
  assert.equal(r.json.action, 'supabase', r.text);
  assert.ok(domainCalls.at(-1)?.extraHosts.includes('demo2.example.com'));
  assert.equal((await edit(member, { address: 'demo2.example.com', makeMain: true })).status, 200);
  assert.equal(domainCalls.at(-1)?.publicUrl, 'https://demo2.example.com');
  assert.equal((await edit(member, { address: 'demo.example.com', makeMain: true })).status, 200);
  assert.equal(domainCalls.at(-1)?.publicUrl, 'https://demo.example.com');
  assert.equal((await remove(member, 'demo.example.com')).json.code, 'PROJECT_PRIMARY_ADDRESS_REMOVE');
  assert.equal((await remove(member, 'demo2.example.com')).status, 200);
  r = await add(member, { address: 'go.example.com', type: 'redirect', to: 'demo.example.com' });
  assert.equal(r.status, 201, r.text);
  assert.deepEqual(sitesOf('go.example.com'), [
    { domain: 'go.example.com', kind: 'redirect', target: 'demo.example.com' },
  ]);
  assert.deepEqual(rowsOf(group(await list(member), 'go.example.com')), [
    ['go.example.com', 'redirect', 'project:demo'],
  ]);
  assert.equal((await remove(member, 'go.example.com')).status, 200);
  assert.deepEqual(sitesOf('go.example.com'), []);
  // A web service: a redirect, then made its address (the old one redirects to it).
  assert.equal(
    (
      await call('/api/services', {
        method: 'POST',
        cookie: member,
        body: { template: 'umami', slug: 'plstats', domain: 'plstats.example.com' },
      })
    ).status,
    201,
  );
  await waitFor(
    async () => (await call('/api/services/plstats', { cookie: member })).json.service.status === 'running',
  );
  r = await add(member, { address: 'st.example.com', type: 'service', slug: 'plstats' });
  assert.deepEqual([r.json.action, sitesOf('st.example.com')[0].target], ['redirect', 'plstats.example.com'], r.text);
  assert.equal((await edit(member, { address: 'st.example.com', makeMain: true })).status, 200);
  assert.equal((await call('/api/services/plstats', { cookie: member })).json.service.domain, 'st.example.com');
  assert.deepEqual(sitesOf('plstats.example.com'), [
    { domain: 'plstats.example.com', kind: 'redirect', target: 'st.example.com' },
  ]);
  assert.equal(group(await list(member), 'st.example.com').rows[0].type, 'service');
  assert.equal((await remove(member, 'st.example.com')).json.code, 'SERVICE_ADDRESS_REMOVE');

  // Access: admins see everything, members only their own; someone else's app is not a host for paths.
  assert.ok(group(await list(admin), 'adm.example.com'), 'admin sees the admin project');
  assert.ok(group(await list(admin), 'patio.example.com'), "and the member's addresses");
  assert.equal(group(await list(member), 'adm.example.com'), undefined);
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: admin,
        body: { name: 'Adm web', slug: 'admweb2', repoUrl: 'acme/web', domain: 'admweb2.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('admweb2', admin, (x) => x.app.status === 'live');
  assert.equal(
    (await add(member, { address: 'admweb2.example.com/api', type: 'app', slug: 'plapi' })).json.code,
    'ROUTE_DOMAIN_NOT_APP_MAIN',
  );
  assert.equal((await remove(member, 'admweb2.example.com')).status, 404);
  assert.equal(
    (await add(member, { address: 'x3.example.com', type: 'redirect', to: 'admweb2.example.com' })).status,
    400,
  );
  assert.equal((await add(member, { address: 'x3.example.com', type: 'app', slug: 'admweb2' })).status, 404);
  // The admin may add paths to anyone's hosts.
  assert.equal((await add(admin, { address: 'patio.example.com/admin', type: 'app', slug: 'admweb2' })).status, 201);
  assert.equal((await remove(admin, 'patio.example.com/admin/')).status, 200);

  // Quotas: a member's allowed domain patterns hold for paths and path-only hosts too.
  const inv = await call('/api/users/invite', { method: 'POST', cookie: admin, body: { email: 'addr@example.com' } });
  const acc = await call('/api/invites/accept', {
    method: 'POST',
    body: { token: inv.json.url.split('#token=')[1], password: 'addr-password-1' },
  });
  const addr = cookieOf(acc.setCookie);
  const addrId = (await call('/api/users', { cookie: admin })).json.users.find(
    (u: { email: string }) => u.email === 'addr@example.com',
  ).id;
  assert.equal(
    (
      await call(`/api/users/${addrId}/quota`, {
        method: 'PUT',
        cookie: admin,
        body: { quota: { domains: ['*.friends.example.com'] } },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: addr,
        body: { name: 'Fr', slug: 'fraddr', repoUrl: 'acme/web', domain: 'fraddr.friends.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('fraddr', addr, (x) => x.app.status === 'live');
  r = await add(addr, { address: 'elsewhere.example.com/api', type: 'app', slug: 'fraddr' });
  assert.equal(r.status, 403, r.text);
  assert.equal(r.json.code, 'QUOTA_DOMAIN_NOT_ALLOWED');
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: addr,
        body: { name: 'Fr2', slug: 'fraddr2', repoUrl: 'acme/web', domain: 'elsewhere.example.com/api' },
      })
    ).status,
    403,
  );
  assert.equal((await add(addr, { address: 'api.friends.example.com/v1', type: 'app', slug: 'fraddr' })).status, 201);
  assert.deepEqual(
    (await list(addr)).hosts.map((h: any) => h.host),
    ['api.friends.example.com', 'fraddr.friends.example.com'],
  );
  // Another member cannot use that path-only host.
  assert.equal(
    (await add(member, { address: 'api.friends.example.com/x', type: 'app', slug: 'plapi' })).json.code,
    'ROUTE_DOMAIN_NOT_APP_MAIN',
  );
  assert.equal((await remove(member, 'api.friends.example.com/v1/')).status, 404);

  // MCP: hangar_domains (list, add, update, remove); read-only tokens only list.
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'domains' } })).json.token;
  const ro = (
    await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'domains-ro', readOnly: true } })
  ).json.token;
  const tool = async (t: string, args: Record<string, unknown>) => {
    const res = (await mcp(t, 'tools/call', { name: 'hangar_domains', arguments: args })).json.result;
    return {
      error: res.isError === true,
      text: res.content[0].text as string,
      json: res.isError ? null : JSON.parse(res.content[0].text),
    };
  };
  let m = await tool(ro, { action: 'list', resource: 'app:plapi' });
  assert.ok(!m.error, m.text);
  assert.deepEqual(
    m.json.hosts
      .find((h: any) => h.host === 'patio.example.com')
      .addresses.map((x: any) => [x.address, x.type, x.strip_prefix]),
    [
      ['patio.example.com/api/', 'path', true],
      ['patio.example.com/socket.io/', 'path', false],
    ],
  );
  assert.match(
    (await tool(ro, { action: 'add', address: 'mcp.example.com/a', target_type: 'app', target: 'plapi' })).text,
    /read-only/,
  );
  m = await tool(tok, {
    action: 'add',
    address: 'mcp.example.com/a',
    target_type: 'app',
    target: 'plapi',
    strip_prefix: true,
  });
  assert.ok(!m.error, m.text);
  assert.match(m.json.next, /hangar_check_domain/);
  assert.equal(sitesOf('mcp.example.com')[0].kind, 'routes');
  m = await tool(tok, { action: 'update', address: 'mcp.example.com/a/', timeout_s: 90 });
  assert.ok(!m.error, m.text);
  assert.equal(sitesOf('mcp.example.com')[0].routes[0].timeout, 90);
  assert.ok(!(await tool(tok, { action: 'remove', address: 'mcp.example.com/a' })).error);
  assert.deepEqual(sitesOf('mcp.example.com'), []);
  // app_create with a path.
  const mc = (
    await mcp(tok, 'tools/call', {
      name: 'app_create',
      arguments: { name: 'MCP path', slug: 'plmcp', repo_url: 'acme/web', domain: 'patio.example.com/mcp' },
    })
  ).json.result;
  assert.ok(!mc.isError, mc.content[0].text);
  await waitApp('plmcp', member, (x) => x.app.status === 'live');
  assert.ok(sitesOf('patio.example.com')[0].routes.some((x: any) => x.prefix === '/mcp/' && x.slug === 'plmcp'));

  // Clean-up: apps (their paths and path-only hosts go with them), the service, tokens.
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
  for (const s of ['plmcp', 'plws', 'plnew', 'plapi', 'plapi2', 'hookweb', 'plweb'])
    assert.equal(
      (await call(`/api/apps/${s}`, { method: 'DELETE', cookie: member, body: { confirm: s } })).status,
      200,
      s,
    );
  assert.equal(
    (await call('/api/apps/fraddr', { method: 'DELETE', cookie: addr, body: { confirm: 'fraddr' } })).status,
    200,
  );
  assert.equal(
    (await call('/api/apps/admweb2', { method: 'DELETE', cookie: admin, body: { confirm: 'admweb2' } })).status,
    200,
  );
  assert.equal(
    (await call('/api/services/plstats', { method: 'DELETE', cookie: member, body: { confirm: 'plstats' } })).status,
    200,
  );
  await waitFor(() => count('SELECT COUNT(*) AS n FROM resource_redirects') === 0);
  assert.equal(count('SELECT COUNT(*) AS n FROM route_hosts'), 0);
  assert.equal(count('SELECT COUNT(*) AS n FROM app_routes'), 0);
  for (const d of ['patio.example.com', 'newhost.example.com', 'api.friends.example.com', 'plstats.example.com'])
    assert.deepEqual(sitesOf(d), [], d);
  rdb.close();
});

test('addresses: redirects to any URL (host and path), validation, keep_path, 301/302, edit, access, quota, domainTaken, MCP', async () => {
  const sitesOf = (domain: string) => proxySyncs.at(-1)!.filter((x: any) => x.domain === domain);
  const list = async (cookie: string) => (await call('/api/domains', { cookie })).json;
  const add = (cookie: string, body: unknown) => call('/api/domains', { method: 'POST', cookie, body });
  const edit = (cookie: string, body: unknown) => call('/api/domains', { method: 'PATCH', cookie, body });
  const remove = (cookie: string, address: string) =>
    call(`/api/domains?address=${encodeURIComponent(address)}`, { method: 'DELETE', cookie });
  const group = (j: any, host: string) => j.hosts.find((h: any) => h.host === host);
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { readOnly: true, timeout: 10_000 });
  const count = (sql: string) => (rdb.prepare(sql).get() as { n: number }).n;

  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'RD web', slug: 'rdweb', repoUrl: 'acme/web', domain: 'rd.example.com' },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'RD api', slug: 'rdapi', repoUrl: 'acme/web', domain: 'rdapi.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('rdweb', member, (j) => j.app.status === 'live');
  await waitApp('rdapi', member, (j) => j.app.status === 'live');
  const port = (await call('/api/apps/rdapi', { cookie: member })).json.deployments[0].host_port;

  // Validation: only plain http(s) URLs; nothing that could break out of proxy config.
  const bad = [
    '',
    'ftp://x.example.org',
    'javascript:alert(1)',
    'mailto:a@example.org',
    'https://a b.example.org',
    'https://x.example.org/a b',
    'https://x.example.org/"; return 200 "x',
    "https://x.example.org/'x",
    'https://x.example.org/{uri}',
    'https://x.example.org/$host',
    'https://x.example.org/a;b',
    'https://x.example.org/a\nb',
    'https://x.example.org/a\r\nSet-Cookie: x=1',
    'https://x.example.org/a\\b',
    'https://x.example.org/#frag',
    'https://x.example.org/`x`',
    'https://x.example.org/<b>',
    'https://x.example.org/ü',
    `https://x.example.org/${'a'.repeat(2001)}`,
    'https://localhost/x',
    'https://x.example.org:99999/',
  ];
  for (const url of bad)
    assert.equal(
      (await add(member, { address: 'bad.example.com', type: 'redirect', url })).status,
      400,
      JSON.stringify(url),
    );
  assert.equal(
    (await add(member, { address: 'bad.example.com', url: 'https://x.example.org/?a=1', keepPath: true })).json.code,
    'REDIRECT_TARGET_QUERY_WITH_KEEP_PATH',
  );
  // Loops.
  assert.equal(
    (await add(member, { address: 'loop.example.com', url: 'https://loop.example.com/x' })).json.code,
    'REDIRECT_LOOP',
  );
  assert.equal(
    (await add(member, { address: 'rd.example.com/old', url: 'https://rd.example.com/old/new' })).json.code,
    'REDIRECT_LOOP',
  );
  assert.equal(count('SELECT COUNT(*) AS n FROM redirects'), 0);

  // A whole host: 301, the path kept by default; https:// added, the host in lower case.
  let r = await add(member, { address: 'moved.example.com', type: 'redirect', url: 'New.Example.org/home/' });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.action, 'redirect');
  assert.match(r.json.message, /moved\.example\.com → https:\/\/new\.example\.org\/home\/ \(permanent\)/);
  assert.deepEqual(sitesOf('moved.example.com'), [
    {
      domain: 'moved.example.com',
      kind: 'redirect',
      to: { url: 'https://new.example.org/home/', status: 301, keepPath: true },
    },
  ]);
  // The host is taken for everything else.
  assert.equal((await add(member, { address: 'moved.example.com', type: 'app', slug: 'rdweb' })).status, 409);
  assert.equal((await add(member, { address: 'moved.example.com', url: 'https://x.example.org' })).status, 409);
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: member,
        body: { name: 'Taken', slug: 'rdtaken', repoUrl: 'acme/web', domain: 'moved.example.com' },
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await call('/api/projects/demo/domains', {
        method: 'POST',
        cookie: member,
        body: { domain: 'moved.example.com' },
      })
    ).status,
    409,
  );

  // A path on an app's main domain: only that path, 302; the path is not kept by default.
  r = await add(member, { address: 'rd.example.com/eski-sayfa', url: 'https://google.com', permanent: false });
  assert.equal(r.status, 201, r.text);
  assert.match(r.json.message, /\(temporary\)/);
  assert.deepEqual(sitesOf('rd.example.com')[0].redirects, [
    { prefix: '/eski-sayfa/', url: 'https://google.com', status: 302, keepPath: false },
  ]);
  // A path is a route or a redirect, never both.
  assert.equal(
    (await add(member, { address: 'rd.example.com/api', type: 'app', slug: 'rdapi', stripPrefix: true })).status,
    201,
  );
  assert.equal((await add(member, { address: 'rd.example.com/api', url: 'https://x.example.org' })).status, 409);
  assert.equal((await add(member, { address: 'rd.example.com/eski-sayfa', type: 'app', slug: 'rdapi' })).status, 409);
  assert.equal((await add(member, { address: 'rd.example.com/eski-sayfa', url: 'https://x.example.org' })).status, 409);
  assert.deepEqual(sitesOf('rd.example.com')[0].routes, [
    { prefix: '/api/', strip: true, port, timeout: 60, slug: 'rdapi' },
  ]);
  // Not on a Supabase project's address.
  assert.equal(
    (await add(member, { address: 'demo.example.com/x', url: 'https://x.example.org' })).json.code,
    'REDIRECT_PATH_HOST_NOT_ALLOWED',
  );

  // One list: the root, the route and the redirect under one host.
  const g = group(await list(member), 'rd.example.com');
  assert.deepEqual(
    g.rows.map((x: any) => [x.address, x.type, x.target?.slug ?? null, x.url ?? null]),
    [
      ['rd.example.com', 'main', 'rdweb', null],
      ['rd.example.com/api/', 'path', 'rdapi', null],
      ['rd.example.com/eski-sayfa/', 'redirect', null, 'https://google.com'],
    ],
  );
  assert.deepEqual([g.rows[2].permanent, g.rows[2].keepPath, g.rows[2].path], [false, false, '/eski-sayfa/']);
  const mv = group(await list(member), 'moved.example.com');
  assert.deepEqual(
    [mv.rows[0].type, mv.rows[0].url, mv.rows[0].permanent, mv.rows[0].keepPath, mv.rows[0].target, mv.pathOnly],
    ['redirect', 'https://new.example.org/home/', true, true, null, false],
  );
  assert.ok('check' in mv, 'a DNS check field per host');
  // Not on resource pages (no Hangar resource behind it).
  assert.ok(
    !(await call('/api/domains?resource=app:rdweb', { cookie: member })).json.hosts
      .flatMap((h: any) => h.rows)
      .some((x: any) => x.url),
  );

  // Edit in place: keep the path, 301; a query with keep_path is refused.
  r = await edit(member, { address: 'rd.example.com/eski-sayfa/', keepPath: true, permanent: true });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(sitesOf('rd.example.com')[0].redirects, [
    { prefix: '/eski-sayfa/', url: 'https://google.com', status: 301, keepPath: true },
  ]);
  assert.equal(
    (await edit(member, { address: 'rd.example.com/eski-sayfa', url: 'https://google.com/?q=1' })).status,
    400,
  );
  assert.equal((await edit(member, { address: 'rd.example.com/eski-sayfa', makeMain: true })).status, 400);
  // A route becomes a redirect and back (same address, another kind).
  r = await edit(member, {
    address: 'rd.example.com/api/',
    type: 'redirect',
    url: 'https://api.example.org',
    keepPath: true,
  });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(sitesOf('rd.example.com')[0].routes, undefined);
  assert.deepEqual(
    sitesOf('rd.example.com')[0].redirects.map((x: any) => x.prefix),
    ['/api/', '/eski-sayfa/'],
  );
  r = await edit(member, { address: 'rd.example.com/api/', type: 'app', slug: 'rdapi', stripPrefix: true });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(
    sitesOf('rd.example.com')[0].routes.map((x: any) => x.prefix),
    ['/api/'],
  );
  assert.deepEqual(
    sitesOf('rd.example.com')[0].redirects.map((x: any) => x.prefix),
    ['/eski-sayfa/'],
  );
  // A whole-host redirect becomes an app's address and back.
  r = await edit(member, { address: 'moved.example.com', type: 'app', slug: 'rdapi' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(sitesOf('moved.example.com'), [
    { domain: 'moved.example.com', kind: 'redirect', target: 'rdapi.example.com' },
  ]);
  r = await edit(member, {
    address: 'moved.example.com',
    type: 'redirect',
    url: 'https://new.example.org',
    permanent: false,
    keepPath: false,
  });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(sitesOf('moved.example.com')[0].to, {
    url: 'https://new.example.org',
    status: 302,
    keepPath: false,
  });
  assert.deepEqual((await call('/api/apps/rdapi', { cookie: member })).json.app.redirectDomains, []);

  // A path on a host nothing uses: a path-only host (root 404) with just the redirect.
  r = await add(member, { address: 'go.example.com/docs', url: 'https://docs.example.org', keepPath: true });
  assert.equal(r.status, 201, r.text);
  assert.match(r.json.message, /is a new path-only address/);
  assert.deepEqual(sitesOf('go.example.com'), [
    {
      domain: 'go.example.com',
      kind: 'routes',
      routes: [],
      redirects: [{ prefix: '/docs/', url: 'https://docs.example.org', status: 301, keepPath: true }],
    },
  ]);
  assert.equal(group(await list(member), 'go.example.com').pathOnly, true);
  assert.equal(
    (await add(member, { address: 'go.example.com', url: 'https://x.example.org' })).status,
    409,
    'the host is taken',
  );
  // An app route may join it; the last path takes the host with it.
  assert.equal((await add(member, { address: 'go.example.com/api', type: 'app', slug: 'rdapi' })).status, 201);
  assert.equal((await remove(member, 'go.example.com/docs/')).status, 200);
  assert.deepEqual(sitesOf('go.example.com')[0].redirects, undefined);
  assert.equal((await remove(member, 'go.example.com/api/')).status, 200);
  assert.deepEqual(sitesOf('go.example.com'), []);
  assert.equal(count(`SELECT COUNT(*) AS n FROM route_hosts WHERE domain = 'go.example.com'`), 0);

  // A path on a redirecting host; the whole-host redirect goes, its path stays (path-only host).
  assert.equal(
    (await add(member, { address: 'moved.example.com/keep', url: 'https://other.example.org/k' })).status,
    201,
  );
  assert.deepEqual(sitesOf('moved.example.com')[0].redirects, [
    { prefix: '/keep/', url: 'https://other.example.org/k', status: 301, keepPath: false },
  ]);
  assert.equal((await remove(member, 'moved.example.com')).status, 200);
  assert.deepEqual(sitesOf('moved.example.com'), [
    {
      domain: 'moved.example.com',
      kind: 'routes',
      routes: [],
      redirects: [{ prefix: '/keep/', url: 'https://other.example.org/k', status: 301, keepPath: false }],
    },
  ]);
  assert.equal((await remove(member, 'moved.example.com/keep/')).status, 200);
  assert.deepEqual(sitesOf('moved.example.com'), []);
  // An app's paths on a legacy redirect host (www -> main) work too.
  assert.equal((await add(member, { address: 'www.rd.example.com', type: 'app', slug: 'rdweb' })).status, 201);
  assert.equal(
    (await add(member, { address: 'www.rd.example.com/promo', url: 'https://promo.example.org' })).status,
    201,
  );
  assert.deepEqual(
    sitesOf('www.rd.example.com')[0].redirects.map((x: any) => x.prefix),
    ['/promo/'],
  );
  assert.equal((await remove(member, 'www.rd.example.com/promo')).status, 200);
  assert.equal((await remove(member, 'www.rd.example.com')).status, 200);

  // The app takes another address: its host keeps the redirect (path-only), nobody else gets the name.
  r = await call('/api/apps/rdweb', { method: 'PATCH', cookie: member, body: { domain: 'rd2.example.com' } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(
    sitesOf('rd.example.com').map((x: any) => [x.kind, x.redirects?.map((y: any) => y.prefix)]),
    [['routes', ['/eski-sayfa/']]],
  );
  assert.equal(
    (await call('/api/projects/demo/domains', { method: 'POST', cookie: member, body: { domain: 'rd.example.com' } }))
      .status,
    409,
  );
  // ...and the app may take it back (the redirect joins its site again).
  r = await call('/api/apps/rdweb', { method: 'PATCH', cookie: member, body: { domain: 'rd.example.com' } });
  assert.equal(r.status, 200, r.text);
  await waitFor(() => sitesOf('rd.example.com')[0]?.kind === 'app');
  assert.deepEqual(
    sitesOf('rd.example.com')[0].redirects.map((x: any) => x.prefix),
    ['/eski-sayfa/'],
  );

  // Access: the admin sees it all; another member neither sees nor changes them.
  assert.ok(group(await list(admin), 'rd.example.com').rows.some((x: any) => x.url === 'https://google.com'));
  const inv = await call('/api/users/invite', { method: 'POST', cookie: admin, body: { email: 'redir@example.com' } });
  const acc = await call('/api/invites/accept', {
    method: 'POST',
    body: { token: inv.json.url.split('#token=')[1], password: 'redir-password-1' },
  });
  const rq = cookieOf(acc.setCookie);
  const rqId = (await call('/api/users', { cookie: admin })).json.users.find(
    (u: { email: string }) => u.email === 'redir@example.com',
  ).id;
  assert.equal(group(await list(rq), 'rd.example.com'), undefined);
  assert.equal((await remove(rq, 'rd.example.com/eski-sayfa/')).status, 404);
  assert.equal(
    (await add(rq, { address: 'rd.example.com/x', url: 'https://x.example.org' })).json.code,
    'REDIRECT_PATH_HOST_NOT_ALLOWED',
  );
  // Quotas: the member's domain patterns hold for the host; any target is fine.
  assert.equal(
    (
      await call(`/api/users/${rqId}/quota`, {
        method: 'PUT',
        cookie: admin,
        body: { quota: { domains: ['*.friends.example.com'] } },
      })
    ).status,
    200,
  );
  r = await add(rq, { address: 'elsewhere2.example.com', url: 'https://anything.example.net' });
  assert.equal(r.status, 403, r.text);
  assert.equal(r.json.code, 'QUOTA_DOMAIN_NOT_ALLOWED');
  assert.equal((await add(rq, { address: 'other2.example.com/x', url: 'https://anything.example.net' })).status, 403);
  assert.equal(
    (await add(rq, { address: 'r.friends.example.com', url: 'https://anything.example.net/x' })).status,
    201,
  );
  assert.equal(
    (await add(rq, { address: 'p.friends.example.com/x', url: 'https://anything.example.net' })).status,
    201,
  );
  assert.deepEqual(
    (await list(rq)).hosts.map((h: any) => h.host),
    ['p.friends.example.com', 'r.friends.example.com'],
  );
  assert.equal(group(await list(member), 'r.friends.example.com'), undefined);
  assert.equal((await remove(member, 'r.friends.example.com')).status, 404);
  assert.equal(
    (await add(member, { address: 'r.friends.example.com/y', url: 'https://x.example.org' })).json.code,
    'REDIRECT_PATH_HOST_NOT_ALLOWED',
  );
  assert.equal((await remove(rq, 'r.friends.example.com')).status, 200);
  assert.equal((await remove(rq, 'p.friends.example.com/x')).status, 200);

  // MCP: hangar_domains with {redirect, permanent, keep_path}.
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'redirects' } })).json
    .token;
  const tool = async (args: Record<string, unknown>) => {
    const res = (await mcp(tok, 'tools/call', { name: 'hangar_domains', arguments: args })).json.result;
    return {
      error: res.isError === true,
      text: res.content[0].text as string,
      json: res.isError ? null : JSON.parse(res.content[0].text),
    };
  };
  let m = await tool({
    action: 'add',
    address: 'mcp-r.example.com',
    redirect: 'https://example.org',
    permanent: false,
    keep_path: false,
  });
  assert.ok(!m.error, m.text);
  assert.deepEqual(sitesOf('mcp-r.example.com')[0].to, { url: 'https://example.org', status: 302, keepPath: false });
  m = await tool({ action: 'list' });
  const row = m.json.hosts.find((h: any) => h.host === 'mcp-r.example.com').addresses[0];
  assert.deepEqual(
    [row.type, row.target, row.redirect],
    ['redirect', null, { url: 'https://example.org', permanent: false, keep_path: false }],
  );
  m = await tool({
    action: 'update',
    address: 'mcp-r.example.com',
    redirect: 'https://example.org/b',
    permanent: true,
  });
  assert.ok(!m.error, m.text);
  assert.deepEqual(sitesOf('mcp-r.example.com')[0].to, { url: 'https://example.org/b', status: 301, keepPath: false });
  assert.ok(
    (await tool({ action: 'add', address: 'mcp-r.example.com/x', redirect: 'https://example.org/";\nreturn 200 "x' }))
      .error,
  );
  m = await tool({ action: 'add', address: 'rd.example.com/mcp', redirect: 'https://example.org/m', keep_path: true });
  assert.ok(!m.error, m.text);
  assert.ok(sitesOf('rd.example.com')[0].redirects.some((x: any) => x.prefix === '/mcp/' && x.keepPath));
  assert.ok(!(await tool({ action: 'remove', address: 'mcp-r.example.com' })).error);
  assert.deepEqual(sitesOf('mcp-r.example.com'), []);

  // Clean-up: the apps go; the host with path redirects stays path-only until they are removed.
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
  for (const s of ['rdweb', 'rdapi'])
    assert.equal(
      (await call(`/api/apps/${s}`, { method: 'DELETE', cookie: member, body: { confirm: s } })).status,
      200,
      s,
    );
  await waitFor(() => sitesOf('rd.example.com')[0]?.kind === 'routes');
  assert.deepEqual(
    sitesOf('rd.example.com')[0].redirects.map((x: any) => x.prefix),
    ['/eski-sayfa/', '/mcp/'],
  );
  assert.equal((await remove(member, 'rd.example.com/eski-sayfa/')).status, 200);
  assert.equal((await remove(member, 'rd.example.com/mcp/')).status, 200);
  assert.deepEqual(sitesOf('rd.example.com'), []);
  assert.equal(count('SELECT COUNT(*) AS n FROM redirects'), 0);
  assert.equal(count('SELECT COUNT(*) AS n FROM route_hosts'), 0);
  rdb.close();
});

test('versions: semver order, stable tags, changelog sections, commit groups', () => {
  // semver.org precedence: numbers compare as numbers, a pre-release is older than its release.
  const sorted = [
    '0.10.0',
    '0.9.0',
    '1.0.0-rc.1',
    '1.0.0',
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '0.2.0',
  ].sort(compareSemver);
  assert.deepEqual(sorted, [
    '0.2.0',
    '0.9.0',
    '0.10.0',
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0-rc.1',
    '1.0.0',
  ]);
  assert.equal(compareSemver('v1.2.3', '1.2.3'), 0);
  assert.ok(compareSemver('nonsense', '0.0.1') < 0);
  const tags = ['v0.9.0', 'v0.10.0', 'v1.0.0-rc.1', 'v0.2.0', 'release-2026', 'v1.0', 'latest', 'v01.2.3'].map(
    (name, i) => ({ name, commit: String(i).repeat(40) }),
  );
  assert.deepEqual(
    stableReleases(tags).map((r) => r.tag),
    ['v0.10.0', 'v0.9.0', 'v0.2.0'],
    'pre-releases and other tags left out',
  );
  assert.equal(stableReleases(tags)[0].version, '0.10.0');
  assert.deepEqual(stableReleases([]), []);

  const md = [
    '# Changelog',
    'Intro text.',
    '## [Unreleased]',
    '- next',
    '## [0.10.0] - 2026-12-20',
    '### Added',
    '- **Big** thing',
    '## 0.9.0 (2026-12-18)',
    '- Nine',
    '## [0.2.0] - 2026-12-11',
    '- Two',
    '[0.10.0]: https://github.com/acme/hangar/compare/v0.9.0...v0.10.0',
  ].join('\r\n');
  const sections = parseChangelog(md);
  assert.deepEqual(
    sections.map((s) => [s.version, s.date]),
    [
      ['Unreleased', null],
      ['0.10.0', '2026-12-20'],
      ['0.9.0', '2026-12-18'],
      ['0.2.0', '2026-12-11'],
    ],
  );
  assert.equal(sections[1].body, '### Added\n- **Big** thing');
  assert.equal(sections[3].body, '- Two', 'link definitions are not part of a section');
  assert.deepEqual(
    sectionsBetween(sections, '0.2.0', '0.10.0').map((s) => s.version),
    ['0.10.0', '0.9.0'],
    'after the current version, up to the target, newest first',
  );
  assert.deepEqual(sectionsBetween(sections, '0.9.0', '0.9.0'), []);
  // The repo's own CHANGELOG.md parses, and its newest release is the VERSION file.
  const own = parseChangelog(fs.readFileSync(path.resolve(import.meta.dirname, '../../../CHANGELOG.md'), 'utf8'));
  const version = fs.readFileSync(path.resolve(import.meta.dirname, '../../../VERSION'), 'utf8').trim();
  // Before its release the VERSION section is headed "## [X.Y.Z] - Unreleased" (no date yet).
  const pending = /^## \[[^\]]+\] - Unreleased$/m.test(
    fs.readFileSync(path.resolve(import.meta.dirname, '../../../CHANGELOG.md'), 'utf8'),
  );
  assert.equal(own[0].version, pending ? version : 'Unreleased');
  assert.equal(own.find((s) => s.version !== 'Unreleased')?.version, version);
  assert.ok(
    own.every(
      (s) =>
        s.version === 'Unreleased' || (pending && s.version === version) || /^\d{4}-\d{2}-\d{2}$/.test(s.date ?? ''),
    ),
    'every release has a date',
  );

  const c = (subject: string) => ({ commit: subject, subject });
  const g = groupCommits(
    [c('Panel: a'), c("Merge branch 'x'"), c('Fix b'), c('Apps: c'), c('panel: d'), c('Merge main: e')],
    3,
  );
  assert.deepEqual(
    g.groups.map((x) => [x.id, x.title, x.commits.map((y) => y.subject)]),
    [
      ['panel', 'Panel', ['Panel: a']],
      ['apps', 'Apps', ['Apps: c']],
      ['other', 'Other', ['Fix b']],
    ],
  );
  assert.deepEqual([g.total, g.shown], [4, 3], 'merges left out, at most max');
});

test('hangar versions: running version, update channel, main and stable checks, release notes, update, MCP', async () => {
  // Signed-in users see the version; strangers do not.
  assert.equal((await call('/api/state')).json.version, undefined);
  assert.equal((await call('/api/state', { cookie: member })).json.version, '0.2.0');
  assert.equal((await call('/api/system', { cookie: member })).status, 403);
  assert.equal(
    (await call('/api/system/update-channel', { method: 'PUT', cookie: member, body: { channel: 'stable' } })).status,
    403,
  );
  assert.equal((await call('/api/system/changelog', { cookie: member })).status, 403);

  fakeHangar = { githubRepo: 'acme/hangar' };
  let sys = (await call('/api/system', { cookie: admin })).json;
  assert.deepEqual(
    [sys.hangar.version, sys.hangar.commit, sys.hangar.channel, sys.version.version],
    ['0.2.0', HEAD, 'stable', '0.2.0'],
  );
  // New installs follow release tags; an install that existed before that
  // default (migration 32 marks it) keeps following main.
  const sdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  sdb.prepare(`INSERT INTO kv (key, value) VALUES ('update_channel_default', 'main')`).run();
  sys = (await call('/api/system', { cookie: admin })).json;
  assert.equal(sys.hangar.channel, 'main');

  // A check saved before channels existed still reads (main channel).
  sdb
    .prepare(
      `INSERT INTO kv (key, value) VALUES ('update_check', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(
      JSON.stringify({
        git: true,
        commit: HEAD,
        behind: [{ commit: 'b'.repeat(40), date: '2026-12-10T00:00:00Z', author: 'x', subject: 'Panel: old' }],
        ahead: 0,
        dirty: [],
        checkedAt: '2026-12-10T00:00:00Z',
      }),
    );
  sdb.close();
  sys = (await call('/api/system', { cookie: admin })).json;
  assert.equal(sys.update.channel, 'main');
  assert.equal(sys.update.available.commit, 'b'.repeat(40));
  assert.deepEqual(
    sys.update.groups.map((x: { title: string }) => x.title),
    ['Panel'],
  );

  // Main channel: the new commits grouped by area, merges left out, the target's VERSION, a compare link.
  let r = await call('/api/system/update-check', { method: 'POST', cookie: admin });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.channel, 'main');
  assert.equal(hangarCalls.at(-1)!.body.tag, undefined);
  assert.deepEqual(r.json.current, { version: '0.2.0', commit: HEAD });
  assert.deepEqual(r.json.available, { version: '0.3.0', commit: '1'.repeat(40), tag: null });
  assert.deepEqual(
    r.json.groups.map((x: { title: string; commits: { subject: string }[] }) => [
      x.title,
      x.commits.map((c) => c.subject),
    ]),
    [
      ['Panel', ['Panel: new Sistem page', 'Panel: footer']],
      ['Apps', ['Apps: faster deploys']],
      ['Other', ['Fix a typo']],
    ],
  );
  assert.equal(r.json.totalCommits, 75);
  assert.equal(r.json.compareUrl, `https://github.com/acme/hangar/compare/${HEAD}...${'1'.repeat(40)}`);
  assert.equal(r.json.target, undefined, "the agent's own fields stay inside");

  // Main channel, a repository git may not read (private, no GitHub App): the same clear error as stable's.
  fakeHangar.fetchError = {
    error: "git fetch failed: fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    code: 'UPDATE_GITHUB_REPO_NOT_FOUND',
  };
  r = await call('/api/system/update-check', { method: 'POST', cookie: admin });
  assert.equal(r.status, 502, r.text);
  assert.equal(r.json.code, 'UPDATE_GITHUB_REPO_NOT_FOUND');
  assert.doesNotMatch(r.json.message, /git fetch|Username/);
  fakeHangar.fetchError = {
    error: 'git fetch failed: Could not resolve host: github.com',
    code: 'UPDATE_REMOTE_UNREACHABLE',
  };
  r = await call('/api/system/update-check', { method: 'POST', cookie: admin });
  assert.equal(r.json.code, 'UPDATE_REMOTE_UNREACHABLE');
  delete fakeHangar.fetchError;

  // The channel: admins only, two values, the old check is dropped, the change is in the audit log.
  assert.equal(
    (await call('/api/system/update-channel', { method: 'PUT', cookie: admin, body: { channel: 'nightly' } })).status,
    400,
  );
  assert.equal(
    (await call('/api/system/update-channel', { method: 'PUT', cookie: admin, body: { channel: 'stable' } })).json
      .channel,
    'stable',
  );
  sys = (await call('/api/system', { cookie: admin })).json;
  assert.equal(sys.hangar.channel, 'stable');
  assert.equal(sys.update, null, 'the check of the other channel is gone');
  assert.ok(
    (await call('/api/audit?q=update_channel', { cookie: admin })).json.entries.some(
      (e: { action: string; target: string }) => e.action === 'hangar.update_channel' && e.target === 'stable',
    ),
  );

  // Stable: no release yet, then none newer than the running version.
  hangarTags = [];
  const calls = hangarCalls.length;
  r = await call('/api/system/update-check', { method: 'POST', cookie: admin });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.available, r.json.latestRelease], [null, null]);
  hangarTags = ['v0.1.0', 'v0.2.0', 'v0.2.0-rc.1', 'nightly'].map((name, i) => ({
    name,
    commit: { sha: String(i).repeat(40) },
  }));
  r = await call('/api/system/update-check', { method: 'POST', cookie: admin });
  assert.deepEqual([r.json.available, r.json.latestRelease], [null, '0.2.0']);
  assert.equal(hangarCalls.length, calls, 'nothing newer: the agent is not asked');

  // Stable: the newest vX.Y.Z by semver (0.10.0 > 0.9.0; pre-releases skipped), notes of every version in between.
  hangarTags = ['v0.1.0', 'v0.2.0', 'v0.2.1', 'v0.9.0', 'v0.10.0', 'v0.11.0-rc.1', 'v1.0.0-beta.1', 'release'].map(
    (name, i) => ({ name, commit: { sha: String(i).repeat(40) } }),
  );
  hangarChangelogs['v0.10.0'] =
    '# Changelog\n\n## [Unreleased]\n\n## [0.10.0] - 2026-12-20\n\n### Added\n\n- **Big** thing\n\n## [0.9.0] - 2026-12-18\n\n- Nine\n\n## [0.2.0] - 2026-12-11\n\n- Two\n';
  hangarReleases = [
    {
      tag_name: 'v0.2.1',
      body: '- Hotfix from the release page',
      draft: false,
      prerelease: false,
      published_at: '2026-12-12T09:00:00Z',
    },
    {
      tag_name: 'v0.9.0',
      body: '- not used: the changelog has 0.9.0',
      draft: false,
      prerelease: false,
      published_at: '2026-12-18T09:00:00Z',
    },
  ];
  const gh = ghCalls.length;
  r = await call('/api/system/update-check', { method: 'POST', cookie: admin });
  assert.equal(r.status, 200, r.text);
  assert.equal(hangarCalls.at(-1)!.body.tag, 'v0.10.0');
  assert.deepEqual(r.json.available, { version: '0.10.0', commit: '9'.repeat(40), tag: 'v0.10.0' });
  assert.equal(r.json.latestRelease, '0.10.0');
  assert.deepEqual(
    r.json.notes.map((n: { version: string; date: string; source: string }) => [n.version, n.date, n.source]),
    [
      ['0.10.0', '2026-12-20', 'changelog'],
      ['0.9.0', '2026-12-18', 'changelog'],
      ['0.2.1', '2026-12-12', 'release'],
    ],
  );
  assert.equal(r.json.notes[0].body, '### Added\n\n- **Big** thing');
  assert.equal(r.json.notes[2].body, '- Hotfix from the release page');
  assert.equal(r.json.compareUrl, `https://github.com/acme/hangar/compare/${HEAD}...v0.10.0`);
  const repoCalls = ghCalls.slice(gh).filter((x) => x.includes('/repos/acme/hangar/'));
  assert.ok(repoCalls.some((x) => x.includes('CHANGELOG.md?ref=v0.10.0')));
  assert.ok(
    repoCalls.every((x) => x.endsWith(' ')),
    'a public repo is read without a token',
  );
  assert.equal(
    (await call('/api/system', { cookie: admin })).json.update.available.tag,
    'v0.10.0',
    'the check is kept',
  );

  // MCP: the version for everyone, the channel and a pending update for admins.
  const atok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'versions' } })).json
    .token;
  const mtok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'versions-m' } })).json
    .token;
  const hs = JSON.parse(
    (await mcp(atok, 'tools/call', { name: 'hangar_status', arguments: {} })).json.result.content[0].text,
  ).hangar;
  assert.equal(hs.version, '0.2.0');
  assert.equal(hs.commit, HEAD);
  assert.match(hs.update_channel, /^stable/);
  assert.deepEqual(hs.update_available, { version: '0.10.0', commit: '9999999', release: 'v0.10.0' });
  const hm = JSON.parse(
    (await mcp(mtok, 'tools/call', { name: 'hangar_status', arguments: {} })).json.result.content[0].text,
  ).hangar;
  assert.deepEqual(hm, { version: '0.2.0', commit: HEAD });

  // Update: the agent gets the release tag; the audit log names it.
  r = await call('/api/system/update', { method: 'POST', cookie: admin });
  assert.equal(r.status, 202, r.text);
  assert.equal(r.json.started, true);
  assert.deepEqual(hangarCalls.at(-1), { path: '/hangar/update', body: { tag: 'v0.10.0' } });
  assert.ok(
    (await call('/api/audit?q=v0.10.0', { cookie: admin })).json.entries.some(
      (e: { action: string }) => e.action === 'hangar.update',
    ),
  );

  // A private repo: tags, changelog and releases with the GitHub App's installation token.
  fakeHangar = { githubRepo: 'example-org/private-site' };
  const gh2 = ghCalls.length;
  hangarReleases = [];
  r = await call('/api/system/update-check', { method: 'POST', cookie: admin });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.available.tag, 'v0.10.0');
  const privCalls = ghCalls.slice(gh2).filter((x) => x.includes('/repos/example-org/private-site/'));
  assert.ok(privCalls.length >= 2 && privCalls.every((x) => x.endsWith(' token')), privCalls.join('\n'));
  assert.equal(hangarCalls.at(-1)!.body.token, 'ghs_testtoken', 'the agent fetches with the token too');

  // The running version's changelog.
  const cl = (await call('/api/system/changelog', { cookie: admin })).json;
  assert.equal(cl.version, '0.2.0');
  assert.equal(
    cl.text,
    fs.readFileSync(path.resolve(import.meta.dirname, '../../../CHANGELOG.md'), 'utf8'),
    "the repo's CHANGELOG.md",
  );

  // Back to main (the default), the fake agent as before.
  assert.equal(
    (await call('/api/system/update-channel', { method: 'PUT', cookie: admin, body: { channel: 'main' } })).status,
    200,
  );
  for (const t of (await call('/api/mcp/tokens', { cookie: admin })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: admin });
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
  fakeHangar = null;
});

test('delete needs the slug as confirmation', async () => {
  assert.equal(
    (await call('/api/projects/demo', { method: 'DELETE', cookie: member, body: { confirm: 'nope' } })).status,
    400,
  );
  assert.equal(
    (await call('/api/projects/demo', { method: 'DELETE', cookie: member, body: { confirm: 'demo' } })).status,
    200,
  );
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await call('/api/projects/demo', { cookie: member })).status, 404);
  assert.ok(agentCalls.includes('DELETE /projects/demo'));
});

test('audit log', async () => {
  assert.equal((await call('/api/audit', { cookie: member })).status, 403);
  const all = (await call('/api/audit?limit=5', { cookie: admin })).json;
  assert.equal(all.entries.length, 5);
  assert.equal(all.more, true);
  const older = (await call(`/api/audit?limit=5&before=${all.entries[4].id}`, { cookie: admin })).json;
  assert.ok(older.entries[0].id < all.entries[4].id);
  const apps = (await call('/api/audit?kind=app,mcp&limit=500', { cookie: admin })).json.entries as {
    action: string;
    email: string;
  }[];
  assert.ok(apps.length > 0 && apps.every((e) => /^(app|mcp)\./.test(e.action)), JSON.stringify(apps.slice(0, 3)));
  assert.ok(apps.some((e) => e.action === 'mcp.app.deploy'));
  const search = (await call('/api/audit?q=mcpweb', { cookie: admin })).json.entries as { target: string }[];
  assert.ok(search.length > 0 && search.every((e) => JSON.stringify(e).includes('mcpweb')));
  assert.equal((await call('/api/audit?q=%25', { cookie: admin })).status, 200);
});

test('languages: a user panel language and the notification language', async () => {
  const state = async (cookie: string) => (await call('/api/state', { cookie })).json.user;
  assert.equal((await state(member)).locale, null);
  const set = await call('/api/account', { method: 'PATCH', cookie: member, body: { locale: 'tr-TR' } });
  assert.deepEqual(set.json, { ok: true, locale: 'tr' });
  assert.equal((await state(member)).locale, 'tr');
  const bad = await call('/api/account', { method: 'PATCH', cookie: member, body: { locale: 'xx' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'LOCALE_UNSUPPORTED');
  assert.equal(bad.json.params.locale, 'xx');
  assert.equal(
    (await call('/api/account', { method: 'PATCH', cookie: member, body: { locale: null } })).json.locale,
    null,
  );
  assert.equal((await state(member)).locale, null);

  // Channel notifications: English unless an admin picks another language.
  assert.equal((await call('/api/notifications', { cookie: member })).status, 403);
  const n = (await call('/api/notifications', { cookie: admin })).json;
  assert.equal(n.locale, 'en');
  assert.deepEqual(n.locales.slice(0, 1), ['en']);
  assert.ok(n.locales.includes('tr'));
  assert.equal(
    (await call('/api/notifications/locale', { method: 'PUT', cookie: member, body: { locale: 'tr' } })).status,
    403,
  );
  assert.equal(
    (await call('/api/notifications/locale', { method: 'PUT', cookie: admin, body: { locale: 'xx' } })).json.code,
    'LOCALE_UNSUPPORTED',
  );
  assert.equal(
    (await call('/api/notifications/locale', { method: 'PUT', cookie: admin, body: { locale: 'tr' } })).json.locale,
    'tr',
  );
  assert.equal((await call('/api/notifications', { cookie: admin })).json.locale, 'tr');
  await call('/api/notifications/locale', { method: 'PUT', cookie: admin, body: { locale: 'en' } });
});

test('moves: write freeze, dependency checks, destination receipts, failures and restarts', async () => {
  backupConfigured = true;
  const KEY = 'AGE-SECRET-KEY-1MOVETESTKEY';
  const reg = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  const svcRow = (slug: string) =>
    reg.prepare('SELECT status, status_message, server_id, port FROM services WHERE slug = ?').get(slug) as {
      status: string;
      status_message: string;
      server_id: number | null;
      port: number;
    };
  const appRow = (slug: string) =>
    reg.prepare('SELECT status, server_id FROM apps WHERE slug = ?').get(slug) as {
      status: string;
      server_id: number | null;
    };
  const moves = () =>
    JSON.parse((reg.prepare(`SELECT value FROM kv WHERE key = 'moves'`).get() as { value: string })?.value ?? '[]');

  // The target: a joined server whose answers the test controls.
  const add = await call('/api/servers', { method: 'POST', cookie: admin, body: { name: 'mvnode' } });
  assert.equal(add.status, 200, add.text);
  const seenN: string[] = [];
  const nodeHas = new Set<string>();
  const nodeProxy: Record<string, { state: string; message: string; at: string }> = {};
  const nodeEnv = new Map<string, string>();
  const nodeStaged = new Map<string, string>();
  const createBodies: any[] = [];
  const deleteBodies: { path: string; body: any }[] = [];
  let nodeIgnoresEnv = false;
  let nodeDeployFails = false;
  let nodeProxyFails = false;
  let restoreFails = false;
  let nodePitrFails = false;
  let nodePitrOn = false;
  // Turning PITR on there waits (the journal is read meanwhile).
  let nodePitrHold: Promise<void> | null = null;
  // An older agent there: it does not answer `strict: true` to a move's restore.
  let nodeNotStrict = false;
  // The original there does not start (a failed "start original again").
  let nodeStartFails = false;
  // The target's answer whether it has the resource, held (a move's
  // admission is tested meanwhile).
  let destHold: Promise<void> | null = null;
  // A restore on the target that waits (the fence is tested meanwhile).
  let restoreHold: Promise<void> | null = null;
  const restoreBodies: any[] = [];
  const nodeMarks = new Map<string, string>();
  // Persistent folders there: an agent that does not know them, a restore that fails or waits.
  let nodeNoFolders = false;
  let folderRestoreFails = false;
  let folderHold: Promise<void> | null = null;
  const folderRestores: any[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${CORE_PORT}/api/nodes/connect`);
  const welcome = new Promise<void>((ok) => {
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.t === 'welcome') ok();
      if (m.t !== 'req') return;
      seenN.push(`${m.method} ${m.path}`);
      if (m.method === 'DELETE') deleteBodies.push({ path: m.path, body: m.body });
      let status = 200;
      let body: any = {};
      const mk = /^\/origins\/(apps|services|projects)\/([^/]+)$/.exec(m.path);
      const vf = /^\/origins\/(apps|services|projects)\/([^/]+)\/verify$/.exec(m.path);
      if (vf) {
        const ok = nodeMarks.get(`${vf[1]}:${vf[2]}`) === m.body.mark;
        ws.send(
          JSON.stringify({
            t: 'res',
            id: m.id,
            status: ok ? 200 : 409,
            body: ok ? { verified: m.body.mark } : { error: 'not the original', code: 'MOVE_ORIGIN_MISMATCH' },
          }),
        );
        return;
      }
      if (nodeStartFails && m.path === '/services/mvdb/actions/start') {
        ws.send(JSON.stringify({ t: 'res', id: m.id, status: 500, body: { error: 'container exited (1)' } }));
        return;
      }
      const byMark =
        m.method === 'DELETE' && m.body?.origin !== undefined
          ? /^\/(apps|services|projects)\/([^/]+)$/.exec(m.path)
          : null;
      if (mk) {
        nodeMarks.set(`${mk[1]}:${mk[2]}`, m.body.mark);
        ws.send(JSON.stringify({ t: 'res', id: m.id, status, body: { marked: m.body.mark } }));
        return;
      }
      if (byMark && nodeMarks.get(`${byMark[1]}:${byMark[2]}`) !== m.body.origin) {
        ws.send(
          JSON.stringify({
            t: 'res',
            id: m.id,
            status: 409,
            body: { error: 'not the original', code: 'MOVE_ORIGIN_MISMATCH' },
          }),
        );
        return;
      }
      const res = /^\/(services|projects)\/([^/]+)(\/restore)?$/.exec(m.path);
      const app = /^\/apps\/([^/]+)\/deploy$/.exec(m.path);
      let bk: RegExpExecArray | null;
      if (/^\/projects\/[^/]+\/pitr$/.test(m.path)) {
        if (m.method === 'PUT' && nodePitrFails) [status, body] = [502, { error: 'backup storage unreachable' }];
        else {
          if (m.method === 'PUT') nodePitrOn = !!m.body.enabled;
          body =
            m.method === 'PUT'
              ? { enabled: nodePitrOn, base: { finishedAt: '2026-12-12T10:00:00.000Z' } }
              : { enabled: nodePitrOn, windows: nodePitrOn ? [{ generation: 'g', current: true, bases: 1 }] : [] };
        }
      } else if (m.path.startsWith('/ports/')) body = { free: true };
      else if (m.path === '/restore/env-files') {
        for (const [x, text] of Object.entries((m.body.services ?? {}) as Record<string, string>))
          nodeStaged.set(x, text);
        body = { apps: {}, services: Object.fromEntries(Object.keys(m.body.services ?? {}).map((x) => [x, 'staged'])) };
      } else if (m.path === '/backup/env-files')
        body = {
          apps: {},
          services: Object.fromEntries(
            ((m.body.services ?? []) as string[]).filter((x) => nodeEnv.has(x)).map((x) => [x, nodeEnv.get(x)]),
          ),
        };
      else if (res && !res[3]) {
        const key = `${res[1]}:${res[2]}`;
        if (m.method === 'POST' && res[1] === 'services') {
          createBodies.push(m.body);
          // An agent that ignores the staged .env makes new passwords.
          const staged = m.body.restoreEnv && !nodeIgnoresEnv ? nodeStaged.get(res[2]) : undefined;
          nodeEnv.set(res[2], staged ?? `POSTGRES_PASSWORD=fresh-${Math.random()}\n`);
          nodeStaged.delete(res[2]);
        }
        if (m.method === 'DELETE' && res[1] === 'services') nodeEnv.delete(res[2]);
        if (m.method === 'POST') nodeHas.add(key);
        if (m.method === 'DELETE') nodeHas.delete(key);
        body = { slug: res[2], exists: nodeHas.has(key), containers: [], services: [] };
      } else if (res && res[3]) {
        if (res[1] === 'projects') {
          nodeHas.add(`projects:${res[2]}`);
          restoreBodies.push(m.body);
        }
        if (restoreFails) [status, body] = [500, { error: 'restore failed: disk full' }];
        else body = { report: ['restored'], ...(m.body.strict && !nodeNotStrict ? { strict: true } : {}) };
      } else if (app && nodeDeployFails) [status, body] = [500, { error: 'build failed' }];
      else if (app)
        body = {
          image: `hangar-app/${app[1]}:${m.body.deployId}`,
          container: `hangar-app-${app[1]}-${m.body.deployId}`,
          commit: 'abc123',
          commitMessage: 'init',
          kind: 'node',
          containerPort: 3000,
          baseImages: {},
        };
      else if (m.path === '/proxy/sites' && nodeProxyFails) [status, body] = [500, { error: 'nginx did not reload' }];
      else if (m.path === '/proxy/sites') {
        for (const site of m.body.sites)
          nodeProxy[site.domain] = { state: 'ok', message: 'active', at: new Date().toISOString() };
      } else if (m.path === '/proxy/status') body = nodeProxy;
      else if (/\/secret-files$/.test(m.path)) body = { count: 0, hash: '' };
      else if (/\/folders$/.test(m.path))
        [status, body] = nodeNoFolders ? [404, { error: 'not found' }] : [200, { folders: [] }];
      else if (/\/folders\/restore$/.test(m.path)) {
        folderRestores.push(m.body);
        [status, body] = folderRestoreFails
          ? [400, { error: 'the backup is damaged' }]
          : [200, { restored: m.body.folders, left: [] }];
      } else if ((bk = /^\/services\/([^/]+)\/backup$/.exec(m.path)))
        body = { prefix: `_services/${bk[1]}/2026-12-10/010000Z`, objects: { 'db.dump.age': 1 } };
      const reply = () => ws.send(JSON.stringify({ t: 'res', id: m.id, status, body }));
      if (res && res[3] && restoreHold) void restoreHold.then(reply);
      else if (m.path.endsWith('/folders/restore') && folderHold) void folderHold.then(reply);
      else if (m.method === 'PUT' && /^\/projects\/[^/]+\/pitr$/.test(m.path) && nodePitrHold)
        void nodePitrHold.then(reply);
      else if (res && !res[3] && m.method === 'GET' && destHold) void destHold.then(reply);
      else reply();
    };
  });
  ws.onopen = () =>
    ws.send(
      JSON.stringify({
        t: 'hello',
        token: add.json.token,
        info: {
          hostname: 'mv',
          arch: 'x64',
          cpus: 2,
          memTotal: 4e9,
          commit: 'x',
          proxyMode: 'nginx',
          ipv4: '198.51.100.30',
          ipv6: null,
        },
      }),
    );
  await welcome;
  const nodeId = (await call('/api/servers', { cookie: admin })).json.servers.find(
    (x: { name: string }) => x.name === 'mvnode',
  ).id;

  // A database, a cache and two apps on the main server.
  for (const [template, slug] of [
    ['postgres', 'mvdb'],
    ['redis', 'mvcache'],
  ]) {
    const r = await call('/api/services', { method: 'POST', cookie: admin, body: { template, slug } });
    assert.equal(r.status, 201, r.text);
  }
  await waitFor(() => svcRow('mvdb').status === 'running' && svcRow('mvcache').status === 'running');
  for (const [slug, services] of [
    ['mvapp', ['mvdb']],
    ['mvapp2', ['mvdb', 'mvcache']],
  ] as const) {
    const r = await call('/api/apps', {
      method: 'POST',
      cookie: admin,
      body: { name: slug, slug, repoUrl: 'acme/web', domain: `${slug}.example.com`, services },
    });
    assert.equal(r.status, 201, r.text);
    await waitApp(slug, admin, (j) => j.app.status === 'live');
  }
  const move = (body: Record<string, unknown>) =>
    call('/api/services/mvdb/move', {
      method: 'POST',
      cookie: admin,
      body: { server: 'mvnode', identity: KEY, ...body },
    });

  // An app that uses another service on the main server could not follow:
  // refused before anything stops.
  const callsBefore = agentCalls.length;
  let r = await move({});
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.code, 'MOVE_APP_DEPENDENCY_ELSEWHERE');
  assert.deepEqual(r.json.params, { app: 'mvapp2', service: 'mvcache', server: 'Main server' });
  assert.ok(!agentCalls.slice(callsBefore).some((c) => /actions\/stop|containers\/.*\/stop|\/backup$/.test(c)));
  assert.equal(
    (await call('/api/apps/mvapp2', { method: 'DELETE', cookie: admin, body: { confirm: 'mvapp2' } })).status,
    200,
  );

  // Open to the internet: writers outside Hangar cannot be stopped.
  assert.equal(
    (await call('/api/services/mvdb/public', { method: 'PUT', cookie: admin, body: { public: true } })).status,
    200,
  );
  r = await move({});
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_SERVICE_PUBLIC');
  await call('/api/services/mvdb/public', { method: 'PUT', cookie: admin, body: { public: false } });
  // Opened while the move's checks wait for the target: the admission reads
  // it again right before the fence and refuses; nothing stops.
  let letCheck = () => {};
  destHold = new Promise<void>((ok) => (letCheck = ok));
  seenN.length = 0;
  const admitAt = agentCalls.length;
  const pendingMove = move({});
  await waitFor(() => seenN.includes('GET /services/mvdb'));
  assert.equal(
    (await call('/api/services/mvdb/public', { method: 'PUT', cookie: admin, body: { public: true } })).status,
    200,
  );
  destHold = null;
  letCheck();
  r = await pendingMove;
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_SERVICE_PUBLIC');
  assert.ok(!agentCalls.slice(admitAt).some((c) => /\/stop$|\/backup$|\/origins\//.test(c)), 'nothing stopped');
  assert.ok(!moves().some((x: { status: string }) => x.status === 'running'));
  await call('/api/services/mvdb/public', { method: 'PUT', cookie: admin, body: { public: false } });

  // Something of that name on the target that no move of Hangar left there:
  // refused, nothing stopped, nothing deleted.
  nodeHas.add('services:mvdb');
  const at = agentCalls.length;
  seenN.length = 0;
  r = await move({});
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_DESTINATION_EXISTS');
  assert.equal(r.json.params.server, 'mvnode');
  assert.ok(!agentCalls.slice(at).some((c) => /\/stop$|\/mvdb\/backup$/.test(c)), agentCalls.slice(at).join(','));
  assert.ok(!seenN.some((c) => c.startsWith('DELETE')), 'the existing copy is not touched');
  nodeHas.delete('services:mvdb');

  // The restore fails on the target: the source and its app start again, the
  // copy this move made is removed. Writes stopped before the backup: the
  // app first, then the backup itself freezes the service.
  restoreFails = true;
  const start = agentCalls.length;
  seenN.length = 0;
  serviceBackupBodies.length = 0;
  r = await move({});
  assert.equal(r.status, 202, r.text);
  await waitFor(() => svcRow('mvdb').status !== 'restoring');
  assert.equal(svcRow('mvdb').status, 'running');
  assert.match(svcRow('mvdb').status_message, /^The move failed; the service stayed where it was: .*restore failed/);
  assert.equal(svcRow('mvdb').server_id, null);
  const calls = agentCalls.slice(start);
  const idx = (re: RegExp) => calls.findIndex((c) => re.test(c));
  assert.ok(idx(/^POST \/apps\/mvapp\/containers\/.*\/stop$/) >= 0, calls.join('\n'));
  assert.ok(
    idx(/^POST \/apps\/mvapp\/containers\/.*\/stop$/) < idx(/^POST \/services\/mvdb\/backup$/),
    'app stops first',
  );
  assert.ok(idx(/^POST \/services\/mvdb\/backup$/) < idx(/^POST \/services\/mvdb\/actions\/stop$/));
  assert.deepEqual(serviceBackupBodies, [{ slug: 'mvdb', body: { freeze: true } }]);
  assert.ok(idx(/^POST \/services\/mvdb\/actions\/start$/) > idx(/^POST \/services\/mvdb\/actions\/stop$/));
  assert.ok(idx(/^POST \/apps\/mvapp\/containers\/.*\/start$/) >= 0, 'its app starts again');
  assert.equal(appRow('mvapp').status, 'live');
  assert.ok(seenN.includes('DELETE /services/mvdb'), 'the copy it made goes');
  assert.ok(!nodeHas.has('services:mvdb'));
  assert.equal(moves()[0].status, 'failed');
  assert.equal(moves()[0].created, false);
  // Made and removed under the move's own receipt.
  assert.equal(createBodies.at(-1).receipt, moves()[0].id);
  assert.deepEqual(deleteBodies.at(-1), {
    path: '/services/mvdb',
    body: { confirm: 'mvdb', receipt: moves()[0].id },
  });

  // The source does not start again: an error that says so.
  svcStartFails = true;
  r = await move({});
  assert.equal(r.status, 202, r.text);
  await waitFor(() => svcRow('mvdb').status !== 'restoring');
  svcStartFails = false;
  assert.equal(svcRow('mvdb').status, 'error');
  assert.match(svcRow('mvdb').status_message, /did not start again on Main server: start it there/);
  reg.prepare(`UPDATE services SET status = 'running' WHERE slug = 'mvdb'`).run();

  // A target agent that makes new passwords instead of taking the old ones:
  // the move stops before the switch and the original stays.
  restoreFails = false;
  nodeIgnoresEnv = true;
  r = await move({});
  assert.equal(r.status, 202, r.text);
  await waitFor(() => svcRow('mvdb').status !== 'restoring');
  nodeIgnoresEnv = false;
  assert.equal(svcRow('mvdb').status, 'running');
  assert.equal(svcRow('mvdb').server_id, null);
  assert.match(svcRow('mvdb').status_message, /did not keep its passwords and keys \(POSTGRES_PASSWORD\)/);
  assert.ok(!nodeHas.has('services:mvdb'), 'the copy it made goes');

  // A cron job of its app still runs on the server (started before a restart
  // of the core, so the core does not know it): the move stops before the
  // backup and everything starts again.
  agentJobsRunning.add('mvapp');
  const fence = agentCalls.length;
  r = await move({});
  assert.equal(r.status, 202, r.text);
  await waitFor(() => svcRow('mvdb').status !== 'restoring');
  agentJobsRunning.delete('mvapp');
  assert.equal(svcRow('mvdb').server_id, null);
  assert.match(svcRow('mvdb').status_message, /a cron job of mvapp is still running/);
  assert.ok(!agentCalls.slice(fence).includes('POST /services/mvdb/backup'), 'no backup taken');
  assert.equal(appRow('mvapp').status, 'live', 'its app runs again');

  // A deploy of an app that uses it is under way: refused before anything stops.
  const busy = Number(
    reg
      .prepare(
        `INSERT INTO deployments (app_id, status, trigger) SELECT id, 'queued', 'push' FROM apps WHERE slug = 'mvapp'`,
      )
      .run().lastInsertRowid,
  );
  r = await move({});
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_APP_DEPLOYING');
  assert.deepEqual(r.json.params, { app: 'mvapp' });
  reg.prepare(`UPDATE deployments SET status = 'cancelled' WHERE id = ?`).run(busy);

  // The service moves but its app's deploy on the target fails: the app
  // stays (stopped) on the main server, and the original service stays
  // there too, stopped and marked with the move's id. No move removes it.
  restoreFails = false;
  nodeDeployFails = true;
  const ok = agentCalls.length;
  r = await move({});
  assert.equal(r.status, 202, r.text);
  assert.deepEqual(r.json.apps, ['mvapp']);
  const svcMove = () => moves().find((x: { kind: string }) => x.kind === 'service');
  await waitFor(() => svcMove().status !== 'running', 20_000);
  nodeDeployFails = false;
  const half = svcMove();
  assert.equal(half.kind, 'service');
  assert.equal(half.status, 'failed', JSON.stringify(half));
  assert.deepEqual(half.waitingApps, ['mvapp']);
  assert.equal(half.sourceDeleted, false);
  assert.equal(half.marked, true);
  assert.equal(mainMarks.get('services:mvdb'), half.id, 'the original carries the move id');
  assert.equal(svcRow('mvdb').server_id, nodeId);
  assert.match(
    svcRow('mvdb').status_message,
    /The original of the service is kept on Main server, stopped; it can be removed once that is sorted out\./,
  );
  assert.equal(appRow('mvapp').server_id, null);
  assert.equal(appRow('mvapp').status, 'stopped');
  const frozen = agentCalls.slice(ok);
  // Write fence: the app and its workers stop before the backup.
  assert.ok(
    frozen.indexOf('PUT /apps/mvapp/workers') >= 0 &&
      frozen.indexOf('PUT /apps/mvapp/workers') < frozen.indexOf('POST /services/mvdb/backup'),
    frozen.join('\n'),
  );
  assert.ok(!frozen.includes('DELETE /services/mvdb'), 'the original stays');
  // The original's port stays held while it is kept (nobody else can take it).
  const heldPort = half.ports.a;
  assert.ok(
    reg
      .prepare('SELECT 1 FROM port_reservations WHERE port = ? AND until > ?')
      .get(heldPort, Date.now() + 365 * 86400_000),
    'port held',
  );

  // Shown as kept, with what it waits for; removing it is refused meanwhile.
  const kept = async (q: string) => (await call(`/api/moves/kept${q}`, { cookie: admin })).json.kept;
  let k = await kept('?kind=service&slug=mvdb');
  assert.equal(k.length, 1);
  assert.equal(k[0].id, half.id);
  assert.equal(k[0].role, 'original');
  assert.equal(k[0].server, 'Main server');
  assert.equal(k[0].stopped, true);
  assert.deepEqual(k[0].removeBlockers, [
    { code: 'MOVE_KEPT_APPS_BEHIND', params: { apps: 'mvapp', server: 'Main server' } },
  ]);
  assert.equal((await call('/api/moves/kept', { cookie: member })).status, 403);
  // The copy the removal was confirmed for: its role and server, as the list shows them.
  type Target = { role?: string; server?: number | null };
  const removeKept = (id: string, confirm: string, target: Target, cookie = admin) =>
    call(`/api/moves/${id}/kept`, { method: 'DELETE', cookie, body: { confirm, ...target } });
  const onMain = { role: 'original', server: null };
  const startOriginal = (id: string, confirm: string) =>
    call(`/api/moves/${id}/start-original`, { method: 'POST', cookie: admin, body: { confirm } });
  assert.equal((await removeKept(half.id, 'mvdb', onMain, member)).status, 403);
  r = await removeKept(half.id, 'wrong', onMain);
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.code, 'MOVE_KEPT_CONFIRM_MISMATCH');
  r = await removeKept(half.id, 'mvdb', onMain);
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_KEPT_APPS_BEHIND');
  assert.ok(!agentCalls.includes('DELETE /services/mvdb'), 'nothing removed');

  // Not while disaster recovery has not brought its service back (held): the
  // move is refused, and a hold that comes while the move runs cancels its
  // own deploy on the target (the app stays where it was).
  const appMove = () => moves().find((x: { kind: string; slug: string }) => x.kind === 'app' && x.slug === 'mvapp');
  const holdMvdb = (on: boolean) =>
    reg.prepare('UPDATE services SET recovery_hold = ? WHERE slug = ?').run(on ? 1 : 0, 'mvdb');
  holdMvdb(true);
  r = await call('/api/apps/mvapp/move', { method: 'POST', cookie: admin, body: { server: 'mvnode' } });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'APP_RECOVERY_INCOMPLETE');
  holdMvdb(false);
  {
    let letEnv = () => {};
    agentHold = { call: 'GET /apps/mvapp/env', until: new Promise<void>((go) => (letEnv = go)) };
    const envAt = agentCalls.length;
    const pending = call('/api/apps/mvapp/move', { method: 'POST', cookie: admin, body: { server: 'mvnode' } });
    await waitFor(() => agentCalls.slice(envAt).includes('GET /apps/mvapp/env'));
    holdMvdb(true);
    agentHold = null;
    letEnv();
    r = await pending;
    assert.equal(r.status, 202, r.text);
    await waitFor(() => appMove()?.status === 'failed', 20_000);
    const dep = reg.prepare('SELECT status, error FROM deployments WHERE id = ?').get(r.json.deploymentId) as {
      status: string;
      error: string;
    };
    assert.equal(dep.status, 'cancelled');
    assert.match(dep.error, /disaster recovery did not bring back service mvdb/);
    assert.equal(appRow('mvapp').server_id, null, 'back where it was');
    holdMvdb(false);
  }

  // The app follows on its own: the original service is still kept (only an
  // admin removes it), and the app's own original stops on the main server.
  const follow = agentCalls.length;
  const actionsBefore = containerActions.length;
  r = await call('/api/apps/mvapp/move', { method: 'POST', cookie: admin, body: { server: 'mvnode' } });
  assert.equal(r.status, 202, r.text);
  await waitFor(() => appMove()?.status === 'done' && appMove()?.sourceStopped === true, 20_000);
  assert.equal(svcRow('mvdb').server_id, nodeId);
  assert.equal(svcRow('mvdb').status, 'running');
  assert.equal(appRow('mvapp').server_id, nodeId);
  assert.equal(appRow('mvapp').status, 'live');
  await waitFor(() => moves().find((x: { id: string }) => x.id === half.id).waitingApps.length === 0);
  assert.ok(!agentCalls.slice(follow).includes('DELETE /services/mvdb'), 'the original service is kept');
  assert.ok(!agentCalls.slice(ok).includes('DELETE /apps/mvapp'), 'the original app is kept');
  assert.ok(containerActions.slice(actionsBefore).includes('mvapp stop'), 'the original app stopped');
  assert.match(appMove().message, /The original is kept on Main server, stopped, until you remove it\./);
  // Its proxy wait was recorded with the switch (restart-safe) and cleared once the original stopped.
  assert.equal(appMove().waitingProxy, false);
  assert.equal(mainMarks.get('apps:mvapp'), appMove().id);
  // Same passwords there: its .env went along and the agent created it from it.
  assert.equal(createBodies.at(-1).restoreEnv, true);
  assert.match(nodeEnv.get('mvdb') ?? '', /^POSTGRES_PASSWORD=pw-mvdb$/m);
  k = await kept('?kind=service&slug=mvdb');
  assert.deepEqual(k[0].removeBlockers, [], 'nothing depends on it any more');
  // Neither can be started again: the app did not move with this service
  // move, and the app's own original needs its service on the main server.
  assert.deepEqual(k[0].startBlockers, [{ code: 'MOVE_ORIGINAL_APPS_CANNOT_RETURN', params: { apps: 'mvapp' } }]);
  r = await startOriginal(half.id, 'mvdb');
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_ORIGINAL_APPS_CANNOT_RETURN');
  const appKept = (await kept('?kind=app&slug=mvapp'))[0];
  assert.deepEqual(appKept.startBlockers, [
    { code: 'MOVE_ORIGINAL_SERVICES_ELSEWHERE', params: { services: 'mvdb', server: 'Main server' } },
  ]);

  // Moving it back onto its kept original is refused: remove it (or start it) first.
  r = await call('/api/services/mvdb/move', { method: 'POST', cookie: admin, body: { server: 'main', identity: KEY } });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_DESTINATION_KEPT');
  // (its app's original is kept there too)
  assert.deepEqual(r.json.params, { slug: 'mvapp', server: 'Main server' });

  // "Remove original": only the folder carrying the move's mark goes. A copy
  // that replaced it under the same name (no mark) is refused by the agent.
  mainMarks.set('apps:mvapp', 'app-mvapp-someone-else');
  r = await removeKept(appKept.id, 'mvapp', onMain);
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_ORIGIN_MISMATCH');
  assert.equal((await kept('?kind=app&slug=mvapp')).length, 1, 'still kept');
  mainMarks.set('apps:mvapp', appKept.id);
  r = await removeKept(appKept.id, 'mvapp', onMain);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(mainOriginDeletes.at(-1), { path: '/apps/mvapp', body: { origin: appKept.id } });
  // A confirmation names the copy: without it, or for another one, nothing is removed.
  for (const target of [
    {},
    { role: 'original' },
    { role: 'copy', server: null },
    { role: 'original', server: nodeId },
  ]) {
    r = await removeKept(half.id, 'mvdb', target);
    assert.equal(r.status, 409, r.text);
    assert.equal(r.json.code, 'MOVE_KEPT_CHANGED');
    assert.deepEqual(r.json.params, { server: 'Main server' });
  }
  r = await removeKept(half.id, 'mvdb', onMain);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(mainOriginDeletes.at(-1), { path: '/services/mvdb', body: { confirm: 'mvdb', origin: half.id } });
  assert.equal(moves().find((x: { id: string }) => x.id === half.id).sourceDeleted, true);
  assert.deepEqual(await kept('?slug=mvdb'), []);
  assert.ok(!reg.prepare('SELECT 1 FROM port_reservations WHERE port = ?').get(heldPort), 'its port is free again');
  r = await removeKept(half.id, 'mvdb', onMain);
  assert.equal(r.status, 404);
  assert.equal(r.json.code, 'MOVE_KEPT_NOT_FOUND');
  const audits = (
    reg.prepare(`SELECT action, target FROM audit WHERE action LIKE '%.move.remove_kept'`).all() as {
      action: string;
      target: string;
    }[]
  ).map((x) => `${x.action} ${x.target}`);
  assert.deepEqual(audits.sort(), ['app.move.remove_kept mvapp', 'service.move.remove_kept mvdb']);

  // Back to the main server, where an interrupted move had left its
  // unfinished copy (its journal record and receipt vouch for it): that copy
  // goes first. The app goes with the service.
  const journal = moves();
  journal.unshift({
    id: 'leftover-mvdb-k1-aaaaaa',
    kind: 'service',
    slug: 'mvdb',
    from: nodeId,
    to: null,
    fromName: 'mvnode',
    toName: 'main',
    phase: 'restore',
    status: 'interrupted',
    created: true,
    switched: false,
    sourceStopped: true,
    sourceDeleted: false,
    stoppedApps: [],
    receipts: true,
    startedAt: new Date().toISOString(),
  });
  reg.prepare(`UPDATE kv SET value = ? WHERE key = 'moves'`).run(JSON.stringify(journal));
  fakeServices.set('mvdb', { template: 'postgres', port: 55555, public: false, url: '' });
  const back = agentCalls.length;
  const backN = seenN.length;
  r = await call('/api/services/mvdb/move', { method: 'POST', cookie: admin, body: { server: 'main', identity: KEY } });
  assert.equal(r.status, 202, r.text);
  const backMove = () =>
    moves().find(
      (x: { id: string; kind: string; to: number | null }) =>
        x.kind === 'service' && x.to === null && x.id !== 'leftover-mvdb-k1-aaaaaa',
    );
  await waitFor(() => backMove()?.status === 'done', 20_000);
  const backCalls = agentCalls.slice(back);
  assert.ok(
    backCalls.indexOf('DELETE /services/mvdb') < backCalls.indexOf('POST /services/mvdb'),
    backCalls.join('\n'),
  );
  assert.equal(moves().find((x: { id: string }) => x.id === 'leftover-mvdb-k1-aaaaaa').created, false);
  assert.equal(svcRow('mvdb').server_id, null);
  await waitFor(() => appRow('mvapp').server_id === null && appRow('mvapp').status === 'live', 20_000);
  const bm = backMove();
  assert.equal(nodeMarks.get('services:mvdb'), bm.id);
  assert.equal(bm.waitingProxy, false, 'no address to wait for');
  assert.ok(
    !seenN.slice(backN).some((c) => c === 'DELETE /services/mvdb' || c === 'DELETE /apps/mvapp'),
    'originals kept on mvnode',
  );
  k = await kept('?slug=mvapp');
  assert.equal(k.length, 1);
  assert.equal(k[0].withService, 'mvdb', 'it moved with the service');
  assert.equal(k[0].server, 'mvnode');

  // The move turned out wrong: "Start original again". The moved copies
  // stop on the main server (kept), Hangar points at the originals on
  // mvnode again, and they start there. The app went along with the service.
  k = await kept('?kind=service&slug=mvdb');
  assert.deepEqual(k[0].startBlockers, []);
  const svcPortOnMain = svcRow('mvdb').port;
  const appOnMain = appMove();
  const recordOf = (id: string) => moves().find((x: { id: string }) => x.id === id);
  // The original there is not the one this move kept (a rebuilt server, a
  // same-named copy put there since): refused before anything stops or switches.
  nodeMarks.set('services:mvdb', 'service-mvdb-someone-else');
  let rev = agentCalls.length;
  seenN.length = 0;
  r = await startOriginal(bm.id, 'mvdb');
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_ORIGINAL_UNVERIFIED');
  assert.equal(r.json.params.server, 'mvnode');
  assert.deepEqual(
    agentCalls.slice(rev).filter((c) => !c.startsWith('GET')),
    [],
    'nothing stopped on the main server',
  );
  assert.deepEqual(seenN, ['POST /origins/services/mvdb/verify']);
  assert.equal(svcRow('mvdb').server_id, null);
  assert.equal(recordOf(bm.id).status, 'done');
  nodeMarks.set('services:mvdb', bm.id);
  // The original does not start there: Hangar points at it again (the moved
  // copy stopped) and says it failed; the moved copy, the only one that ran,
  // cannot be removed until the original runs.
  nodeStartFails = true;
  rev = agentCalls.length;
  seenN.length = 0;
  r = await startOriginal(bm.id, 'mvdb');
  nodeStartFails = false;
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.started, false);
  assert.match(r.json.message, /did not start there: start it/);
  assert.equal(svcRow('mvdb').status, 'error');
  assert.equal(recordOf(bm.id).status, 'failed');
  k = await kept('?slug=mvdb');
  assert.equal(k[0].role, 'copy');
  assert.deepEqual(k[0].removeBlockers, [{ code: 'MOVE_KEPT_ORIGINAL_NOT_RUNNING', params: { server: 'mvnode' } }]);
  const copyOnMain = { role: 'copy', server: null };
  r = await removeKept(bm.id, 'mvdb', copyOnMain);
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_KEPT_ORIGINAL_NOT_RUNNING');
  assert.ok(!agentCalls.slice(rev).some((c) => c.startsWith('DELETE')), 'the moved copy stays');
  // Started there by hand: from now on it is the copy in use.
  r = await call('/api/services/mvdb/actions/start', { method: 'POST', cookie: admin });
  assert.equal(r.status, 200, r.text);
  await waitFor(() => svcRow('mvdb').status === 'running');
  const revCalls = agentCalls.slice(rev);
  assert.ok(
    revCalls.some((c) => /^POST \/apps\/mvapp\/containers\/.*\/stop$/.test(c)),
    revCalls.join('\n'),
  );
  assert.ok(revCalls.includes('POST /services/mvdb/actions/stop'), 'the moved copy stops');
  assert.ok(!revCalls.some((c) => c.startsWith('DELETE')), 'nothing removed');
  assert.ok(seenN.includes('POST /services/mvdb/actions/start'), seenN.join('\n'));
  assert.ok(
    seenN.some((c) => /^POST \/apps\/mvapp\/containers\/.*\/start$/.test(c)),
    'its app starts there',
  );
  assert.equal(svcRow('mvdb').server_id, nodeId);
  assert.equal(svcRow('mvdb').status, 'running');
  assert.equal(appRow('mvapp').server_id, nodeId);
  assert.equal(appRow('mvapp').status, 'live');
  assert.ok(appOnMain);
  k = await kept('?slug=mvdb');
  assert.equal(k.length, 1);
  assert.equal(k[0].role, 'copy');
  assert.equal(k[0].server, 'Main server');
  assert.equal(k[0].startBlockers, null);
  // The copy on the main server keeps its port until it is removed.
  assert.ok(reg.prepare('SELECT 1 FROM port_reservations WHERE port = ?').get(svcPortOnMain));
  // A stale record (as a late settling from before the switch back would
  // have written it) calls the original on mvnode the kept copy: it is the
  // one Hangar points at, so it is never removed, whatever the record says.
  const reverted = recordOf(bm.id);
  reg
    .prepare(`UPDATE kv SET value = ? WHERE key = 'moves'`)
    .run(
      JSON.stringify(
        moves().map((x: { id: string }) =>
          x.id === bm.id ? { ...reverted, switched: true, reverted: false, status: 'done' } : x,
        ),
      ),
    );
  k = await kept('?kind=service&slug=mvdb');
  assert.equal(k[0].role, 'original');
  assert.deepEqual(k[0].removeBlockers, [{ code: 'MOVE_KEPT_ACTIVE', params: { server: 'mvnode' } }]);
  seenN.length = 0;
  r = await removeKept(bm.id, 'mvdb', { role: k[0].role, server: k[0].serverId });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_KEPT_ACTIVE');
  assert.ok(!seenN.some((c) => c.startsWith('DELETE')), 'the copy in use is not touched');
  reg
    .prepare(`UPDATE kv SET value = ? WHERE key = 'moves'`)
    .run(JSON.stringify(moves().map((x: { id: string }) => (x.id === bm.id ? reverted : x))));
  // "Remove original" confirmed before the switch back (the original on
  // mvnode then) never removes the moved copy the move keeps now, though
  // that one could go: the confirmation was for the other copy.
  seenN.length = 0;
  const removedBefore = agentCalls.length;
  r = await removeKept(bm.id, 'mvdb', { role: 'original', server: nodeId });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_KEPT_CHANGED');
  assert.deepEqual(r.json.params, { server: 'Main server' });
  assert.ok(!agentCalls.slice(removedBefore).some((c) => c.startsWith('DELETE')), 'the moved copy stays');
  assert.ok(!seenN.some((c) => c.startsWith('DELETE')), 'the original in use is not touched');
  assert.equal((await kept('?slug=mvdb')).length, 1);
  r = await removeKept(bm.id, 'mvdb', copyOnMain);
  assert.equal(r.status, 200, r.text);
  assert.ok(agentCalls.slice(rev).includes('DELETE /services/mvdb'));
  assert.deepEqual(await kept('?slug=mvdb'), []);
  assert.equal((await kept('?slug=mvapp')).length, 0, "the app's copy went with it");

  // A project stops completely before its backup (its database alone runs
  // for the dump); a copy on the target that is not Hangar's is refused.
  const pc = await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Move me', slug: 'mvproj', domain: 'mvproj.example.com' },
  });
  assert.ok(pc.status < 300, pc.text);
  await waitFor(async () =>
    (await call('/api/projects', { cookie: admin })).json.projects.some(
      (x: { slug: string; status: string }) => x.slug === 'mvproj' && x.status === 'running',
    ),
  );
  const pmove = () =>
    call('/api/projects/mvproj/move', { method: 'POST', cookie: admin, body: { server: 'mvnode', identity: KEY } });
  nodeHas.add('projects:mvproj');
  const pAt = agentCalls.length;
  r = await pmove();
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_DESTINATION_EXISTS');
  assert.ok(!agentCalls.slice(pAt).some((c) => /mvproj\/(actions|backup)/.test(c)));
  nodeHas.delete('projects:mvproj');
  // PITR state that cannot be read: refused before anything changes ("unknown" is not "off").
  pitrOn = true;
  pitrStatusFails = true;
  const pUnknown = agentCalls.length;
  r = await pmove();
  pitrStatusFails = false;
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_PITR_UNKNOWN');
  assert.ok(!agentCalls.slice(pUnknown).some((c) => /mvproj\/(actions|backup)/.test(c)));
  // Customized Auth e-mails an older Hangar there does not bring back: the same.
  mailStores.mvproj = { recovery: { subject: 'Reset it' } };
  r = await pmove();
  assert.equal(r.status, 202, r.text);
  await waitFor(() => moves()[0].status !== 'running', 20_000);
  delete mailStores.mvproj;
  assert.equal(moves()[0].status, 'failed');
  assert.match(moves()[0].message, /did not bring back the 1 customized Auth e-mail/);
  assert.equal(
    (reg.prepare(`SELECT server_id FROM projects WHERE slug = 'mvproj'`).get() as { server_id: number | null })
      .server_id,
    null,
  );
  await waitFor(async () => (await call('/api/projects/mvproj', { cookie: admin })).json.project.status === 'running');
  // An agent there that cannot accept a move's restore strictly: the move
  // stops before the switch, the project stays and starts again.
  nodeNotStrict = true;
  r = await pmove();
  assert.equal(r.status, 202, r.text);
  await waitFor(() => moves()[0].status !== 'running', 20_000);
  nodeNotStrict = false;
  assert.equal(moves()[0].status, 'failed');
  assert.match(moves()[0].message, /cannot check a move's restore strictly; update Hangar on that server/);
  assert.equal(
    (reg.prepare(`SELECT server_id FROM projects WHERE slug = 'mvproj'`).get() as { server_id: number | null })
      .server_id,
    null,
  );
  assert.ok(!nodeHas.has('projects:mvproj'), 'the copy it made goes');
  assert.equal(restoreBodies.at(-1).strict, true);
  // While it moves (its restore on the target takes a while), nothing else
  // may start, stop or change it: the source stays stopped.
  let letGo = () => {};
  restoreHold = new Promise<void>((ok) => (letGo = ok));
  // Restored on the target, but the target's proxy does not take its
  // address, and PITR cannot be turned on there: the original stays
  // (stopped); it can only be removed once a later sync confirms the
  // address and PITR runs there.
  nodeProxyFails = true;
  nodePitrFails = true;
  const pOk = agentCalls.length;
  r = await pmove();
  assert.equal(r.status, 202, r.text);
  await waitFor(() => restoreBodies.length >= 2 && moves()[0].phase === 'restore');
  for (const act of ['start', 'restart', 'stop']) {
    const x = await call(`/api/projects/mvproj/actions/${act}`, { method: 'POST', cookie: admin });
    assert.equal(x.status, 409, x.text);
    assert.equal(x.json.code, 'PROJECT_BUSY');
  }
  // An ordinary backup too (it would start the stopped database); the
  // move's own backup, before the restore, was let through.
  const bx = await call('/api/projects/mvproj/backups', { method: 'POST', cookie: admin });
  assert.equal(bx.status, 409, bx.text);
  assert.equal(bx.json.code, 'PROJECT_BUSY');
  assert.equal(agentCalls.slice(pOk).filter((c) => c === 'POST /projects/mvproj/backup').length, 1);
  assert.ok(!agentCalls.slice(pOk).includes('POST /projects/mvproj/actions/start'), 'the source was not reopened');
  // Switched, while PITR is being turned on there: what the original waits
  // for is already in the journal (written with the switch), so a restart
  // of the core right now would not let it be removed.
  let pitrGo = () => {};
  nodePitrHold = new Promise<void>((ok) => (pitrGo = ok));
  const nAt = seenN.length;
  restoreHold = null;
  letGo();
  await waitFor(() => seenN.slice(nAt).includes('PUT /projects/mvproj/pitr'), 20_000);
  const mid = moves()[0];
  assert.equal(mid.status, 'running');
  assert.equal(mid.switched, true);
  assert.equal(mid.waitingPitr, true);
  assert.equal(mid.waitingProxy, true);
  {
    const { reconcileMoves, keptCopy } = await import('./move-journal.ts');
    const mem = new DatabaseSync(':memory:');
    mem.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)');
    mem.exec('CREATE TABLE projects (slug TEXT, server_id INTEGER, status_message TEXT)');
    mem.prepare(`INSERT INTO projects (slug, server_id) VALUES ('mvproj', ?)`).run(mid.to);
    mem.prepare(`INSERT INTO kv (key, value) VALUES ('moves', ?)`).run(JSON.stringify([mid]));
    const [after] = reconcileMoves(mem);
    assert.equal(after.status, 'interrupted');
    assert.equal(keptCopy(after)?.role, 'original');
    assert.equal(after.waitingPitr, true);
    assert.equal(after.waitingProxy, true);
    assert.match(after.message ?? '', /Point-in-time recovery may not be on there yet/);
    mem.close();
  }
  nodePitrHold = null;
  pitrGo();
  await waitFor(() => moves()[0].status !== 'running', 20_000);
  const pm = moves()[0];
  assert.equal(pm.status, 'failed', JSON.stringify(pm));
  assert.equal(pm.waitingProxy, true);
  assert.equal(pm.waitingPitr, true);
  assert.equal(pm.sourceDeleted, false);
  assert.ok(!agentCalls.slice(pOk).includes('DELETE /projects/mvproj'), 'the original stays');
  assert.match(
    (reg.prepare(`SELECT status_message FROM projects WHERE slug = 'mvproj'`).get() as { status_message: string })
      .status_message,
    /its address did not follow yet: the proxy on mvnode did not take the change .*\. Point-in-time recovery could not be turned on on mvnode: .*backup storage unreachable.* earlier archive period.* The original is kept on Main server, stopped; it can be removed once the address follows and point-in-time recovery runs there\./,
  );
  k = await kept('?kind=project&slug=mvproj');
  assert.deepEqual(
    k[0].removeBlockers.map((b: { code: string }) => b.code),
    ['MOVE_KEPT_PROXY', 'MOVE_KEPT_PITR'],
  );
  // The proxy works again; a later settling (here: after an app's deletion)
  // sees it. Still nothing is removed by itself.
  nodeProxyFails = false;
  assert.equal(
    (
      await call('/api/apps', {
        method: 'POST',
        cookie: admin,
        body: { name: 'mvtmp', slug: 'mvtmp', repoUrl: 'acme/web', domain: 'mvtmp.example.com' },
      })
    ).status,
    201,
  );
  await waitApp('mvtmp', admin, (j) => j.app.status === 'live');
  assert.equal(
    (await call('/api/apps/mvtmp', { method: 'DELETE', cookie: admin, body: { confirm: 'mvtmp' } })).status,
    200,
  );
  // The address followed, but PITR does not run on the target yet: still
  // kept, and removing it is refused until it does.
  await waitFor(() => moves().find((x: { id: string }) => x.id === pm.id).waitingProxy === false, 20_000);
  assert.ok(!agentCalls.slice(pOk).includes('DELETE /projects/mvproj'), 'still kept');
  r = await removeKept(pm.id, 'mvproj', onMain);
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'MOVE_KEPT_PITR');
  assert.deepEqual(r.json.params, { server: 'mvnode' });
  // Turned on there (with its base): it can be removed now, but nothing
  // removes it by itself.
  nodePitrFails = false;
  assert.equal(
    (await call('/api/projects/mvproj/pitr', { method: 'PUT', cookie: admin, body: { enabled: true } })).status,
    200,
  );
  assert.ok(!agentCalls.slice(pOk).includes('DELETE /projects/mvproj'), 'still kept');
  const pCalls = agentCalls.slice(pOk);
  const stopAt = pCalls.indexOf('POST /projects/mvproj/actions/stop');
  assert.ok(stopAt >= 0 && stopAt < pCalls.indexOf('POST /projects/mvproj/backup'), pCalls.join('\n'));
  assert.equal(
    (reg.prepare(`SELECT server_id FROM projects WHERE slug = 'mvproj'`).get() as { server_id: number }).server_id,
    nodeId,
  );
  // MCP: listed with its server; removed with the slug as confirmation.
  const mtok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'moves' } })).json.token;
  const mtool = async (name: string, args: Record<string, unknown>) => {
    const x = (await mcp(mtok, 'tools/call', { name, arguments: args })).json.result;
    return { error: x.isError === true, text: x.content[0].text as string };
  };
  const listed = await mtool('hangar_moved_originals', { kind: 'project' });
  assert.equal(listed.error, false, listed.text);
  const mine = JSON.parse(listed.text).kept.find((x: { id: string }) => x.id === pm.id);
  assert.equal(mine.server, 'Main server');
  assert.equal(mine.role, 'original');
  assert.deepEqual(mine.removeBlockers, []);
  const wrong = await mtool('hangar_moved_original_manage', { move_id: pm.id, action: 'remove', confirm: 'nope' });
  assert.equal(wrong.error, true);
  // The copy it names must be the one the move keeps.
  const other = await mtool('hangar_moved_original_manage', {
    move_id: pm.id,
    action: 'remove',
    confirm: 'mvproj',
    role: 'copy',
    server_id: nodeId,
  });
  assert.equal(other.error, true);
  assert.match(other.text, /What this move keeps has changed/);
  const gone = await mtool('hangar_moved_original_manage', {
    move_id: pm.id,
    action: 'remove',
    confirm: 'mvproj',
    role: mine.role,
    server_id: mine.serverId,
  });
  assert.equal(gone.error, false, gone.text);
  assert.deepEqual(mainOriginDeletes.at(-1), { path: '/projects/mvproj', body: { confirm: 'mvproj', origin: pm.id } });
  assert.deepEqual(await kept('?kind=project&slug=mvproj'), []);

  // An app with persistent folders: it stops, a fresh backup of them is
  // restored on the target, then it is built there.
  {
    const slug = 'mvfold';
    const c = await call('/api/apps', {
      method: 'POST',
      cookie: admin,
      body: { name: slug, slug, repoUrl: 'acme/web', domain: `${slug}.example.com`, folders: ['/data'] },
    });
    assert.equal(c.status, 201, c.text);
    await waitApp(slug, admin, (j) => j.app.status === 'live');
    const data = [
      { path: '/data', bytes: 10, used: true },
      // Taken off the list earlier; one of them inside a folder in use.
      { path: '/old', bytes: 5, used: false },
      { path: '/data/cache', bytes: 5, used: false },
    ];
    appFolderData.set(slug, data);
    const go = (body: object = { identity: KEY }) =>
      call(`/api/apps/${slug}/move`, { method: 'POST', cookie: admin, body: { server: 'mvnode', ...body } });
    const last = () => moves().find((x: { kind: string; slug: string }) => x.kind === 'app' && x.slug === slug);
    const failure = () =>
      (
        reg
          .prepare(
            `SELECT d.error FROM deployments d JOIN apps a ON a.id = d.app_id WHERE a.slug = ? ORDER BY d.id DESC LIMIT 1`,
          )
          .get(slug) as { error: string }
      ).error;
    const actions = () => containerActions.filter((x) => x.startsWith(`${slug} `));

    // Refused with nothing stopped: no key, or a server that does not know persistent folders.
    const quiet = actions().length;
    r = await go({});
    assert.deepEqual([r.status, r.json.code], [400, 'MOVE_BACKUP_KEY_REQUIRED'], r.text);
    nodeNoFolders = true;
    r = await go();
    assert.deepEqual([r.status, r.json.code, r.json.params], [409, 'MOVE_TARGET_OUTDATED', { server: 'mvnode' }]);
    nodeNoFolders = false;
    // Disaster recovery has not brought its folders back: it would start with empty ones there.
    appFolderData.delete(slug);
    reg.prepare('UPDATE apps SET folders_hold = 1 WHERE slug = ?').run(slug);
    r = await go();
    assert.deepEqual([r.status, r.json.code], [409, 'APP_RECOVERY_INCOMPLETE'], r.text);
    reg.prepare('UPDATE apps SET folders_hold = 0 WHERE slug = ?').run(slug);
    appFolderData.set(slug, data);
    assert.equal(last(), undefined);
    assert.equal(actions().length, quiet);

    // Whatever fails, it runs again where it was, and its page says why.
    for (const [set, why] of [
      [(on: boolean) => (appFoldersFail = on ? 'backup' : null), /the backup of its persistent folders failed: .*full/],
      [(on: boolean) => (folderRestoreFails = on), /the backup is damaged/],
      [(on: boolean) => (nodeDeployFails = on), /build failed/],
    ] as const) {
      const before = { actions: actions().length, id: last()?.id };
      set(true);
      seenN.length = 0;
      r = await go();
      assert.equal(r.status, 202, r.text);
      assert.equal(r.json.deploymentId, null, 'its folders come first');
      await waitFor(() => last()?.id !== before.id && last()?.status === 'failed', 20_000);
      set(false);
      assert.deepEqual(actions().slice(before.actions), [`${slug} stop`, `${slug} start`], String(why));
      assert.deepEqual({ ...appRow(slug) }, { status: 'live', server_id: null });
      assert.match(failure(), why);
      assert.ok(seenN.includes(`DELETE /apps/${slug}`), 'the unfinished copy goes');
      assert.deepEqual([last().sourceStopped, last().stoppedApps], [false, []]);
    }

    // Stopped before the move: a failure leaves it stopped, and says so.
    assert.equal((await call(`/api/apps/${slug}/actions/stop`, { method: 'POST', cookie: admin })).status, 200);
    const wasStopped = { actions: actions().length, id: last().id };
    nodeDeployFails = true;
    assert.equal((await go()).status, 202);
    await waitFor(() => last().id !== wasStopped.id && last().status === 'failed', 20_000);
    nodeDeployFails = false;
    assert.equal(appRow(slug).status, 'stopped');
    assert.equal(actions().length, wasStopped.actions);
    assert.equal((await call(`/api/apps/${slug}/actions/start`, { method: 'POST', cookie: admin })).status, 200);

    // It moves. Meanwhile its page says so and nothing else touches it.
    let letRestore = () => {};
    folderHold = new Promise<void>((ok) => (letRestore = ok));
    folderRestores.length = 0;
    seenN.length = 0;
    const from = agentCalls.length;
    r = await go();
    assert.equal(r.status, 202, r.text);
    await waitFor(() => folderRestores.length === 1);
    const during = (await call(`/api/apps/${slug}`, { cookie: admin })).json.app;
    assert.deepEqual(during.moving, { to: 'mvnode', stopped: true });
    assert.equal(last().phase, 'restore');
    for (const what of ['folders/backups', 'deploy'])
      assert.equal((await call(`/api/apps/${slug}/${what}`, { method: 'POST', cookie: admin })).status, 409, what);
    assert.equal((await go()).json.code, 'MOVE_IN_PROGRESS');
    letRestore();
    folderHold = null;
    await waitFor(() => last().status === 'done', 20_000);
    assert.deepEqual(folderRestores, [
      { source: `_apps/${slug}/2026-12-20/003000Z`, identity: KEY, folders: ['/data', '/old'] },
    ]);
    const mine = agentCalls.slice(from);
    const stopped = mine.findIndex((x) => /^POST \/apps\/mvfold\/containers\/.*\/stop$/.test(x));
    assert.ok(stopped >= 0 && stopped < mine.indexOf(`POST /apps/${slug}/folders/backup`), mine.join('\n'));
    assert.deepEqual(appFolderCalls.at(-1)!.body, { all: true });
    assert.ok(seenN.indexOf(`POST /apps/${slug}/folders/restore`) < seenN.indexOf(`POST /apps/${slug}/deploy`));
    assert.deepEqual({ ...appRow(slug) }, { status: 'live', server_id: nodeId });
    assert.equal((await call(`/api/apps/${slug}`, { cookie: admin })).json.app.moving, null);
    assert.ok(!mine.includes(`DELETE /apps/${slug}`), 'the original is kept');
    assert.doesNotMatch(JSON.stringify(moves()), /MOVETESTKEY/, 'the key is not recorded');
    appFolderData.delete(slug);
    reg.prepare('DELETE FROM apps WHERE slug = ?').run(slug);
  }

  reg.prepare(`DELETE FROM projects WHERE slug = 'mvproj'`).run();
  reg.prepare(`DELETE FROM apps WHERE slug = 'mvapp'`).run();
  reg.prepare(`DELETE FROM services WHERE slug IN ('mvdb', 'mvcache')`).run();
  reg.close();
  ws.close();
  backupConfigured = false;
});

test('moves: a move recorded as running fences its resource for every other operation (any process)', async () => {
  const reg = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  const before = (reg.prepare(`SELECT value FROM kv WHERE key = 'moves'`).get() as { value: string } | undefined)
    ?.value;
  let r = await call('/api/services', {
    method: 'POST',
    cookie: admin,
    body: { template: 'postgres', slug: 'fencedb' },
  });
  assert.equal(r.status, 201, r.text);
  r = await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Fenced', slug: 'fenced', domain: 'fenced.example.com' },
  });
  assert.ok(r.status < 300, r.text);
  await waitFor(
    () =>
      (reg.prepare(`SELECT status FROM services WHERE slug = 'fencedb'`).get() as { status: string }).status ===
        'running' &&
      (reg.prepare(`SELECT status FROM projects WHERE slug = 'fenced'`).get() as { status: string }).status ===
        'running',
  );
  r = await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: {
      name: 'fenceapp',
      slug: 'fenceapp',
      repoUrl: 'acme/web',
      domain: 'fenceapp.example.com',
      services: ['fencedb'],
    },
  });
  assert.equal(r.status, 201, r.text);
  await waitApp('fenceapp', admin, (j) => j.app.status === 'live');
  // Moves another process (a ./hangar CLI, or the core before a crash it has
  // not reconciled yet) records as running: only the journal says so.
  const running = (kind: string, slug: string) => ({
    id: `${kind}-${slug}-fence-000001`,
    kind,
    slug,
    from: null,
    to: 99,
    fromName: 'Main server',
    toName: 'elsewhere',
    phase: 'restore',
    status: 'running',
    created: true,
    switched: false,
    sourceStopped: true,
    sourceDeleted: false,
    stoppedApps: [],
    startedAt: new Date().toISOString(),
  });
  // A worker sync already under way when the move's fence comes (it read
  // the app before) does not start the workers behind the fence.
  r = await call('/api/apps/fenceapp/jobs', {
    method: 'POST',
    cookie: admin,
    body: { kind: 'worker', name: 'queue', command: 'node worker.js' },
  });
  assert.equal(r.status, 201, r.text);
  const worker = r.json.job.id;
  let letConn = () => {};
  agentHold = { call: 'GET /services/fencedb/connection', until: new Promise<void>((go) => (letConn = go)) };
  const connAt = agentCalls.length;
  const pendingSync = call(`/api/apps/fenceapp/jobs/${worker}`, {
    method: 'PATCH',
    cookie: admin,
    body: { command: 'node worker.js --fast' },
  });
  await waitFor(() => agentCalls.slice(connAt).includes('GET /services/fencedb/connection'));
  reg
    .prepare(`INSERT INTO kv (key, value) VALUES ('moves', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(JSON.stringify([running('project', 'fenced'), running('service', 'fencedb')]));
  const fencedAt = workerSyncs.length;
  agentHold = null;
  letConn();
  assert.equal((await pendingSync).status, 200);
  assert.deepEqual(
    workerSyncs.slice(fencedAt).filter((x) => x.slug === 'fenceapp' && x.body.workers?.length),
    [],
    'no worker started behind the fence',
  );
  const refused = async (path: string, method: string, code: string, body?: unknown) => {
    const x = await call(path, { method, cookie: admin, body });
    assert.equal(x.status, 409, `${method} ${path}: ${x.text}`);
    assert.equal(x.json.code, code, `${method} ${path}`);
  };
  const calls = agentCalls.length;
  await refused('/api/projects/fenced/actions/start', 'POST', 'PROJECT_BUSY');
  await refused('/api/projects/fenced/actions/restart', 'POST', 'PROJECT_BUSY');
  await refused('/api/projects/fenced', 'DELETE', 'PROJECT_BUSY', { confirm: 'fenced' });
  await refused('/api/projects/fenced/features', 'PUT', 'PROJECT_BUSY', { realtime: false });
  await refused('/api/services/fencedb/actions/start', 'POST', 'SERVICE_BUSY');
  await refused('/api/services/fencedb/public', 'PUT', 'SERVICE_BUSY', { public: true });
  await refused('/api/services/fencedb', 'DELETE', 'SERVICE_BUSY', { confirm: 'fencedb' });
  // Its apps too: they write to it.
  await refused('/api/apps/fenceapp/actions/start', 'POST', 'APP_MOVING');
  await refused('/api/apps/fenceapp/deploy', 'POST', 'APP_MOVING');
  await refused('/api/apps/fenceapp', 'DELETE', 'APP_MOVING', { confirm: 'fenceapp' });
  // An ordinary backup would reopen the frozen original (a volume backup
  // stops the service and starts it again; a project's starts its database).
  await refused('/api/services/fencedb/backups', 'POST', 'SERVICE_BUSY');
  await refused('/api/projects/fenced/backups', 'POST', 'PROJECT_BUSY');
  // From a ./hangar CLI process too (it sees the journal in the registry).
  for (const args of [
    ['service', 'backup', 'admin', 'fencedb'],
    ['backup', 'run', 'admin', 'fenced'],
  ]) {
    const x = await cli(args);
    assert.notEqual(x.code, 0, x.out);
    assert.match(x.out, /Another operation is already running on this (service|project)/, x.out);
  }
  // Which apps use a moving service, and their workers, stay as the move found them.
  await refused('/api/apps/fenceapp', 'PATCH', 'APP_MOVING', { services: [] });
  await refused('/api/apps/fenceapp/jobs', 'POST', 'APP_MOVING', {
    kind: 'worker',
    name: 'queue',
    command: 'node worker.js',
  });
  r = await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: {
      name: 'latecomer',
      slug: 'latecomer',
      repoUrl: 'acme/web',
      domain: 'latecomer.example.com',
      services: ['fencedb'],
    },
  });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.code, 'APP_MOVING');
  assert.deepEqual(
    agentCalls.slice(calls).filter((c) => /fenced|fencedb|fenceapp/.test(c) && !c.startsWith('GET')),
    [],
    'nothing reached the agent',
  );
  // Over (or reconciled): back to normal.
  reg.prepare(`UPDATE kv SET value = ? WHERE key = 'moves'`).run(before ?? '[]');
  r = await call('/api/services/fencedb/actions/restart', { method: 'POST', cookie: admin });
  assert.equal(r.status, 200, r.text);
  await waitFor(
    () =>
      (reg.prepare(`SELECT status FROM services WHERE slug = 'fencedb'`).get() as { status: string }).status ===
      'running',
  );
  reg.prepare(`DELETE FROM apps WHERE slug = 'fenceapp'`).run();
  reg.prepare(`DELETE FROM projects WHERE slug = 'fenced'`).run();
  reg.prepare(`DELETE FROM services WHERE slug = 'fencedb'`).run();
  reg.close();
});

test('ports: resources created at the same time never get the same port', async () => {
  const [svcA, appB, svcC] = await Promise.all([
    call('/api/services', { method: 'POST', cookie: admin, body: { template: 'redis', slug: 'portrace-a' } }),
    call('/api/apps', {
      method: 'POST',
      cookie: admin,
      body: { name: 'Port race', slug: 'portrace-b', repoUrl: 'acme/web', domain: 'portrace-b.example.com' },
    }),
    call('/api/services', { method: 'POST', cookie: admin, body: { template: 'redis', slug: 'portrace-c' } }),
  ]);
  for (const r of [svcA, appB, svcC]) assert.ok(r.status < 300, r.text);
  const pdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  const ports = [
    ...(pdb.prepare(`SELECT port AS p FROM services WHERE slug LIKE 'portrace-%'`).all() as { p: number }[]),
    ...(pdb.prepare(`SELECT port_a AS p FROM apps WHERE slug = 'portrace-b'`).all() as { p: number }[]),
    ...(pdb.prepare(`SELECT port_b AS p FROM apps WHERE slug = 'portrace-b'`).all() as { p: number }[]),
  ].map((x) => x.p);
  assert.equal(ports.length, 4);
  assert.equal(new Set(ports).size, 4, `ports: ${ports.join(', ')}`);
  await waitFor(async () =>
    ['portrace-a', 'portrace-c'].every((slug) => {
      const r = pdb.prepare('SELECT status FROM services WHERE slug = ?').get(slug) as { status: string };
      return r.status !== 'creating';
    }),
  );
  pdb.prepare(`DELETE FROM services WHERE slug LIKE 'portrace-%'`).run();
  pdb.close();
  await call('/api/apps/portrace-b', { method: 'DELETE', cookie: admin, body: { confirm: 'portrace-b' } });
});

test("a new project with a deleted one's name is not linked to other people's apps", async () => {
  const reg = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  const user = (email: string, role: string) =>
    Number(
      reg.prepare(`INSERT INTO users (email, password_hash, role) VALUES (?, 'x', ?)`).run(email, role).lastInsertRowid,
    );
  const [ann, ben, boss] = [
    user('ln-ann@example.com', 'member'),
    user('ln-ben@example.com', 'member'),
    user('ln-boss@example.com', 'admin'),
  ];
  let port = 54870;
  const app = (slug: string, owner: number) =>
    reg
      .prepare(
        `INSERT INTO apps (port_a, port_b, slug, name, owner_id, repo_url, status, supabase_project, supabase_secret) VALUES (?, ?, ?, ?, ?, '', 'live', 'ln-shared', 1)`,
      )
      .run(port++, port++, slug, slug, owner);
  app('ln-a', ann);
  app('ln-b', ben);
  app('ln-c', boss);
  const links = () =>
    Object.fromEntries(
      (
        reg
          .prepare(`SELECT slug, supabase_project AS p, supabase_secret AS s FROM apps WHERE slug LIKE 'ln-%'`)
          .all() as {
          slug: string;
          p: string | null;
          s: number;
        }[]
      ).map((r) => [r.slug, `${r.p} ${r.s}`]),
    );
  const create = (owner: number) =>
    reg
      .prepare(
        `INSERT INTO projects (slug, name, gw_port, owner_id, status) VALUES ('ln-shared', 'x', 54869, ?, 'running')`,
      )
      .run(owner);
  // Ben takes the name: Ann's app loses the link with the secret key, Ben's and the admin's keep it.
  create(ben);
  assert.deepEqual(links(), { 'ln-a': 'null 0', 'ln-b': 'ln-shared 1', 'ln-c': 'ln-shared 1' });
  // Deleted and made again by its owner (a restore): still linked.
  reg.prepare(`DELETE FROM projects WHERE slug = 'ln-shared'`).run();
  create(ben);
  assert.equal(links()['ln-b'], 'ln-shared 1');
  reg.prepare(`DELETE FROM projects WHERE slug = 'ln-shared'`).run();
  reg.prepare(`DELETE FROM apps WHERE slug LIKE 'ln-%'`).run();
  reg.prepare(`DELETE FROM users WHERE email LIKE 'ln-%'`).run();
  reg.close();
});

test('MCP token scopes: chosen projects, apps, services, groups and servers, and nothing around them', async () => {
  const reg = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  const adminId = (reg.prepare(`SELECT id FROM users WHERE email = 'admin@example.com'`).get() as { id: number }).id;
  const ins = (sql: string, ...v: (string | number | null)[]) => Number(reg.prepare(sql).run(...v).lastInsertRowid);
  const project = (slug: string, port: number, server: number | null = null) =>
    ins(
      `INSERT INTO projects (slug, name, domain, gw_port, owner_id, status, server_id) VALUES (?, ?, ?, ?, ?, 'running', ?)`,
      slug,
      slug,
      `${slug}.example.org`,
      port,
      adminId,
      server,
    );
  let port = 54910;
  const app = (slug: string, server: number | null = null) =>
    ins(
      `INSERT INTO apps (port_a, port_b, slug, name, owner_id, repo_url, domain, status, active_port, live_deployment_id, server_id) VALUES (?, ?, ?, ?, ?, '', ?, 'live', 54910, 999999, ?)`,
      port++,
      port++,
      slug,
      slug,
      adminId,
      `${slug}.example.org`,
      server,
    );
  const service = (slug: string, port: number) =>
    ins(
      `INSERT INTO services (slug, name, template, owner_id, port, status) VALUES (?, ?, 'redis', ?, ?, 'running')`,
      slug,
      slug,
      adminId,
      port,
    );
  project('sc-api', 54901);
  const projectB = project('sc-secret', 54902);
  const site = app('sc-site');
  app('sc-hidden');
  service('sc-cache', 54903);
  service('sc-vault', 54904);
  const group = ins(`INSERT INTO groups (name, slug, created_by) VALUES ('Sc shop', 'sc-shop', ?)`, adminId);

  const create = (body: object, cookie = admin) =>
    call('/api/mcp/tokens', { method: 'POST', cookie, body: { name: 'sc', ...body } });
  const tokenFor = async (...scope: string[]) => {
    const r = await create({ scope });
    assert.equal(r.status, 201, r.text);
    return r.json.token as string;
  };
  const names = async (tok: string, q = '') =>
    ((await mcp(tok, 'tools/list', {}, q)).json.result.tools as { name: string }[]).map((t) => t.name).sort();
  const tool = async (tok: string, name: string, args: object = {}, q = '') => {
    const r = (await mcp(tok, 'tools/call', { name, arguments: args }, q)).json.result;
    return { error: r.isError === true, text: r.content[0].text as string };
  };

  // Exactly these tools: a new one is closed to limited tokens until someone decides otherwise (tool.ts).
  const ANY = ['hangar_check_domain', 'hangar_check_url', 'hangar_status'];
  const APP = [
    ...[
      'delete_job',
      'deploy',
      'folders',
      'get',
      'get_deployment',
      'get_stats',
      'list',
      'list_env',
      'list_files',
      'list_jobs',
    ],
    ...['logs', 'manage', 'read_files', 'rollback', 'routes', 'run_job', 'save_job', 'secret_files', 'set_env'],
    ...['update', 'write_files'],
  ].map((x) => `app_${x}`);
  const SERVICE = ['backup', 'get', 'list', 'manage', 'update'].map((x) => `service_${x}`);
  const site1 = await tokenFor('app:sc-site');
  assert.deepEqual(await names(site1), [...ANY, ...APP].sort());
  assert.deepEqual(await names(await tokenFor('service:sc-cache')), [...ANY, ...SERVICE].sort());
  const api1 = await names(await tokenFor('project:sc-api'));
  assert.ok(api1.includes('supabase_execute_sql') && !api1.some((n) => /^(app|service)_/.test(n)));
  assert.ok(!api1.some((n) => /create_project|delete_project|clone|cloud|diff/.test(n)), api1.join(','));

  // The case this is for: one project and one website.
  const both = await tokenFor('project:sc-api', 'app:sc-site');
  const status = await tool(both, 'hangar_status');
  const st = JSON.parse(status.text);
  assert.deepEqual(
    [st.supabase_projects, st.apps, st.services, st.groups].map((l) => l.map((x: { slug: string }) => x.slug)),
    [['sc-api'], ['sc-site'], [], []],
  );
  assert.doesNotMatch(status.text, /sc-secret|sc-hidden|sc-vault|demo/);
  assert.equal(JSON.parse((await tool(both, 'app_list')).text).length, 1);
  assert.equal(JSON.parse((await tool(both, 'supabase_list_projects')).text).length, 1);
  // One project: it need not be named.
  assert.equal((await tool(both, 'supabase_execute_sql', { query: 'select 1' })).error, false);
  const init = await mcp(both, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 't', version: '1' },
  });
  assert.match(init.json.result.instructions, /limited to: project sc-api, app sc-site\./);

  // Every tool it has, aimed at something outside: refused, and nothing reaches the agent.
  const wide = await tokenFor('project:sc-api', 'app:sc-site', 'service:sc-cache');
  const defs = (await mcp(wide, 'tools/list')).json.result.tools as {
    name: string;
    inputSchema: { properties: Record<string, { type?: string; enum?: string[] }>; required?: string[] };
  }[];
  const before = agentCalls.length;
  let aimed = 0;
  for (const d of defs) {
    const key = ['project', 'app', 'service'].find((k) => k in d.inputSchema.properties);
    if (!key) continue;
    const args: Record<string, unknown> = {};
    for (const k of d.inputSchema.required ?? []) {
      const t = d.inputSchema.properties[k];
      args[k] = t.enum?.[0] ?? (t.type === 'array' ? [] : t.type === 'object' ? {} : t.type === 'integer' ? 1 : 'x');
    }
    args[key] = { project: 'sc-secret', app: 'sc-hidden', service: 'sc-vault' }[key];
    const r = await tool(wide, d.name, args);
    assert.ok(r.error && /NOT_FOUND/.test(r.text), `${d.name}: ${r.text.slice(0, 200)}`);
    aimed++;
  }
  assert.ok(aimed > 50, String(aimed));
  assert.deepEqual(
    agentCalls.slice(before).filter((c) => /sc-(secret|hidden|vault)/.test(c)),
    [],
  );

  // Nor by way of something it may change: links and paths on others.
  const link = await tool(wide, 'app_update', { app: 'sc-site', supabase_project: 'sc-secret', supabase_secret: true });
  assert.ok(link.error, link.text);
  assert.ok((await tool(wide, 'app_update', { app: 'sc-site', services: ['sc-vault'] })).error);
  const route = { domain: 'sc-hidden.example.org', path_prefix: '/x/' };
  assert.ok((await tool(wide, 'app_routes', { app: 'sc-site', action: 'set', routes: [route] })).error);
  reg.prepare(`INSERT INTO route_hosts (domain, owner_id) VALUES ('sc-paths.example.org', ?)`).run(adminId);
  const host = { domain: 'sc-paths.example.org', path_prefix: '/x/' };
  assert.ok((await tool(wide, 'app_routes', { app: 'sc-site', action: 'set', routes: [host] })).error);
  const linked = reg.prepare(`SELECT supabase_project, services FROM apps WHERE id = ?`).get(site);
  assert.deepEqual({ ...linked }, { supabase_project: null, services: '[]' });
  // Linked by someone else: the token cannot turn on the project's secret key, or build from the owner's other repos.
  reg.prepare(`UPDATE apps SET supabase_project = 'sc-secret' WHERE id = ?`).run(site);
  const secret = await tool(wide, 'app_update', { app: 'sc-site', supabase_secret: true });
  assert.match(secret.text, /APP_SUPABASE_PROJECT_NOT_FOUND/);
  reg.prepare(`UPDATE apps SET supabase_project = NULL WHERE id = ?`).run(site);
  reg
    .prepare(`UPDATE apps SET github_repo = 'acme/private', github_installation_id = 1 WHERE slug = 'sc-hidden'`)
    .run();
  const repo = await tool(wide, 'app_update', { app: 'sc-site', repo_url: 'https://github.com/acme/private' });
  assert.match(repo.text, /APP_REPO_OUTSIDE_TOKEN/);
  assert.equal((reg.prepare('SELECT repo_url AS r FROM apps WHERE id = ?').get(site) as { r: string }).r, '');
  // The archive upload takes the token too.
  const upload = (slug: string) =>
    fetch(`http://127.0.0.1:${CORE_PORT}/api/apps/${slug}/source/archive`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${site1}`, 'x-forwarded-host': 'panel.example.com' },
      body: Buffer.from([0x1f, 0x8b, 0, 0]),
    }).then((r) => r.status);
  assert.equal(await upload('sc-hidden'), 404);
  assert.equal(await upload('sc-site'), 200);

  // ?project= narrows further, never widens.
  assert.ok(!(await names(both, '?project=sc-api')).includes('app_list'));
  assert.equal((await mcp(both, 'tools/list', {}, '?project=sc-secret')).status, 403);

  // A group and a server are followed as they change.
  const shop = await create({ scope: ['group:sc-shop'] });
  assert.equal((await mcp(shop.json.token, 'tools/list')).status, 403, 'an empty group reaches nothing');
  reg.prepare('UPDATE apps SET group_id = ? WHERE id = ?').run(group, site);
  assert.deepEqual(await names(shop.json.token), [...ANY, ...APP].sort());
  const node = ins(`INSERT INTO servers (name, token_hash) VALUES ('sc-node', 'x')`);
  app('sc-far', node);
  const dns = await tool(wide, 'hangar_check_domain', { domain: 'example.org', server: 'sc-node' });
  assert.match(dns.text, /SERVER_UNKNOWN/);
  assert.doesNotMatch(dns.text, /sc-node.*sc-node/);
  const far = await tokenFor(`server:${node}`);
  assert.deepEqual(
    JSON.parse((await tool(far, 'app_list')).text).map((a: { slug: string }) => a.slug),
    ['sc-far'],
  );

  // Shown with names; changed without a new token.
  const listed = async () =>
    (await call('/api/mcp/tokens', { cookie: admin })).json.tokens as { id: number; scope: { ref: string }[] | null }[];
  const row = (await listed()).find((t) => t.scope?.length === 2)!;
  assert.deepEqual(
    row.scope!.map((x) => x.ref),
    ['app:sc-site', 'project:sc-api'],
  );
  const patch = (id: number, scope: unknown, cookie = admin) =>
    call(`/api/mcp/tokens/${id}`, { method: 'PATCH', cookie, body: { scope } });
  assert.equal((await patch(row.id, ['service:sc-cache'], member)).status, 404, "another user's token");
  assert.equal((await patch(row.id, [])).json.code, 'TOKEN_SCOPE_EMPTY');
  assert.equal((await patch(row.id, ['service:sc-cache'])).status, 200);
  assert.deepEqual(await names(both), [...ANY, ...SERVICE].sort());

  // Only what the user reaches can be chosen.
  for (const x of ['project:sc-api', 'app:sc-site', 'service:sc-cache', 'group:sc-shop', 'server:0', 'app:nope', 'x'])
    assert.equal((await create({ scope: [x] }, member)).json.code, 'TOKEN_SCOPE_NOT_FOUND', x);
  const options = (await call('/api/mcp/scope-options', { cookie: member })).json;
  assert.deepEqual(options.servers, []);
  assert.doesNotMatch(JSON.stringify(options), /sc-/);
  const mine = (await call('/api/mcp/scope-options', { cookie: admin })).json;
  assert.ok(mine.groups.some((g: { ref: string; members: number }) => g.ref === 'group:sc-shop' && g.members === 1));
  assert.ok(mine.servers.some((x: { ref: string }) => x.ref === 'server:0'));

  // Deleted, and another one made with its name and (SQLite) its id: not the same thing.
  const gone = await tokenFor('project:sc-secret');
  reg.prepare('DELETE FROM projects WHERE id = ?').run(projectB);
  assert.equal(project('sc-secret', 54902), projectB);
  const after = await mcp(gone, 'tools/list');
  assert.equal(after.status, 403);
  assert.match(after.text, /TOKEN_SCOPE_GONE/);
  // Going back to an older Hangar: it knows project_slug only, where NULL means everything.
  const slugs = reg.prepare('SELECT project_slug FROM mcp_tokens WHERE limited = 1 AND user_id = ?').all(adminId) as {
    project_slug: string | null;
  }[];
  assert.ok(slugs.length > 5 && slugs.every((x) => x.project_slug !== null));

  for (const t of await listed()) await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: admin });
  assert.equal((reg.prepare('SELECT count(*) AS n FROM mcp_token_scopes').get() as { n: number }).n, 0);
  reg.exec(`DELETE FROM route_hosts WHERE domain = 'sc-paths.example.org'`);
  for (const t of ['projects', 'apps', 'services', 'groups']) reg.exec(`DELETE FROM ${t} WHERE slug LIKE 'sc-%'`);
  reg.exec(`DELETE FROM servers WHERE name = 'sc-node'`);
  reg.close();
});

test('failover: only admins, only between paired servers, and a protected app is left alone', async () => {
  const reg = new DatabaseSync(path.join(dir, 'hangar.db'));
  const adminId = (reg.prepare(`SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1`).get() as { id: number })
    .id;
  reg
    .prepare(
      `INSERT INTO apps (slug, name, owner_id, repo_url, domain, port_a, port_b, status) VALUES ('fo-app', 'FO', ?, '', 'fo.example.org', 54920, 54921, 'live')`,
    )
    .run(adminId);
  const get = (p: string, cookie = admin) => call(`/api${p}`, { cookie });
  assert.deepEqual((await get('/failover')).json, { defaultPort: 7443, pairs: [] });
  assert.equal((await get('/failover', member)).status, 403);
  assert.equal((await get('/apps/fo-app/failover', member)).status, 404);
  assert.deepEqual((await get('/apps/fo-app/failover')).json, {
    paired: false,
    standby: null,
    obstacle: null,
    together: [],
    group: null,
    filesOnDisk: [],
    folders: [],
  });
  const send = (method: string, p: string, body: unknown = {}, cookie = admin) =>
    call(`/api${p}`, { method, cookie, body });
  assert.equal((await send('PUT', '/apps/fo-app/failover', {}, member)).status, 403);
  assert.equal((await get('/failover/panel', member)).status, 403);
  for (const [method, p] of [
    ['PUT', '/failover/panel'],
    ['DELETE', '/failover/panel'],
    ['POST', '/failover/panel/switch'],
  ])
    assert.equal((await send(method, p, {}, member)).status, 403, `${method} ${p}`);
  assert.equal((await send('PUT', '/failover/panel')).json.code, 'FAILOVER_NOT_PAIRED');
  assert.equal((await send('PUT', '/apps/fo-app/failover')).json.code, 'FAILOVER_NOT_PAIRED');
  assert.equal((await send('POST', '/apps/fo-app/failover/switch')).json.code, 'FAILOVER_NOT_PROTECTED');
  assert.equal((await send('POST', '/failover/pairs', { a: 'main', b: 'main' })).json.code, 'FAILOVER_SAME_SERVER');

  // A pair whose other server is away: the app stays protected and cannot be taken out from under it.
  reg.exec(`
    INSERT INTO servers (id, name, token_hash) VALUES (990, 'fo-node', 'fo');
    INSERT INTO failover_pairs (id, tag, server_a, server_b, host_a, host_b, port, key_enc) VALUES (99, 'pfo', NULL, 990, '192.0.2.1', '192.0.2.2', 7443, 'x');
    INSERT INTO failover_groups (id, tag, pair_id, home) VALUES (99, 'gfo', 99, NULL);
    INSERT INTO failover_members (group_id, kind, slug) VALUES (99, 'app', 'fo-app');
  `);
  const g = (await get('/apps/fo-app/failover')).json.group;
  assert.equal(g.standby, 'fo-node');
  assert.ok(g.problems.includes('standby-unreachable'), JSON.stringify(g));
  const refused = async (method: string, p: string, body?: unknown) => (await send(method, p, body)).json.code;
  assert.equal(await refused('DELETE', '/apps/fo-app', { confirm: 'fo-app' }), 'FAILOVER_PROTECTED');
  assert.equal(await refused('POST', '/apps/fo-app/move', { server: 'fo-node' }), 'FAILOVER_PROTECTED');
  assert.equal(await refused('PATCH', '/apps/fo-app', { catchAll: true }), 'FAILOVER_PROTECTED');
  assert.equal(await refused('DELETE', '/servers/990'), 'SERVER_IN_FAILOVER_PAIR');
  assert.equal(await refused('DELETE', '/failover/pairs/99'), 'FAILOVER_PAIR_IN_USE');
  reg.exec(`
    DELETE FROM failover_members; DELETE FROM failover_groups; DELETE FROM failover_pairs;
    DELETE FROM servers WHERE id = 990; DELETE FROM apps WHERE slug = 'fo-app';
  `);
  reg.close();
});

test("a project's Storage files: admins move them to a bucket and back", async () => {
  const made = await call('/api/projects', {
    method: 'POST',
    cookie: admin,
    body: { name: 'Files', slug: 'filesproj', domain: 'files.example.com' },
  });
  assert.ok(made.status < 300, made.text);
  await waitFor(
    async () => (await call('/api/projects/filesproj', { cookie: admin })).json.project.status === 'running',
  );
  const url = '/api/projects/filesproj/files';
  const move = (body: unknown, cookie = admin) => call(`${url}/move`, { method: 'POST', cookie, body });
  const bucket = { to: 'bucket', endpoint: 'https://s3.example.com', bucket: 'demo-files', accessKeyId: 'key' };
  assert.equal((await call(url, { cookie: member })).json.code, 'ADMIN_REQUIRED');
  assert.equal((await move({ to: 'disk' }, member)).json.code, 'ADMIN_REQUIRED');
  assert.equal((await call(url, { cookie: admin })).json.backend, 'disk');
  assert.equal((await move({ to: 'moon' })).json.code, 'STORAGE_WHERE');
  const no = await move({ ...bucket, secretAccessKey: 'wrong' });
  assert.deepEqual([no.status, no.json.code], [400, 'STORAGE_BUCKET_REFUSED']);
  assert.equal((await move({ ...bucket, secretAccessKey: 'right' })).status, 202);
  await waitFor(async () => !(await call(url, { cookie: admin })).json.moving);
  const now = (await call(url, { cookie: admin })).json;
  assert.deepEqual([now.backend, now.last.copied, now.last.error], ['bucket', 3, null]);
  assert.ok(!(await call('/api/audit', { cookie: admin })).text.includes('right'));
  await move({ to: 'disk' });
  await waitFor(async () => (await call(url, { cookie: admin })).json.backend === 'disk');
});

test('logout ends the session', async () => {
  assert.equal((await call('/api/logout', { method: 'POST', cookie: admin })).status, 200);
  assert.equal((await call('/api/projects', { cookie: admin })).status, 401);
});
