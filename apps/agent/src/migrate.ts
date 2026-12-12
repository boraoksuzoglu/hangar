// Database moves between Hangar and supabase.com (either way), the way the
// Supabase CLI does them (`supabase db dump` + psql; templates/migrate are
// its scripts): custom roles, the schema of the user's schemas, then all
// data (Auth users and Storage rows included) with triggers off. The
// platform-managed schemas are created by the target's own services.
//
// Dumps run in the Supabase Postgres image (same pg_dump as the projects),
// into $HANGAR_HOME/migrations/<id>/.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { run, tail } from './exec.ts';
import { parseEnv } from './project-env.ts';
import { AgentError, HANGAR_HOME, projectDir } from './projects.ts';
import { spawnLogged } from './backup.ts';
import { composeImages } from './upgrade.ts';
import { agentConfig } from './config.ts';

const TEMPLATES = agentConfig().templates;
const SCRIPTS = path.join(TEMPLATES, 'migrate');

// Lists from the Supabase CLI (apps/cli/src/command-internal/pg-dump.env.ts).
const INTERNAL_SCHEMAS = [
  'information_schema',
  'pg_*',
  '_analytics',
  '_realtime',
  '_supavisor',
  'auth',
  'etl',
  'extensions',
  'pgbouncer',
  'realtime',
  'storage',
  'supabase_functions',
  'supabase_migrations',
  'cron',
  'dbdev',
  'graphql',
  'graphql_public',
  'net',
  'pgmq',
  'pgsodium',
  'pgsodium_masks',
  'pgtle',
  'repack',
  'tiger',
  'tiger_data',
  'timescaledb_*',
  '_timescaledb_*',
  'topology',
  'vault',
];
const DATA_EXCLUDED = [
  'information_schema',
  'pg_*',
  'graphql',
  'graphql_public',
  'pgsodium',
  'pgsodium_masks',
  'pgtle',
  'repack',
  'tiger',
  'tiger_data',
  'timescaledb_*',
  '_timescaledb_*',
  'topology',
  'vault',
  'etl',
  'extensions',
  'pgbouncer',
  'realtime',
  'supabase_migrations',
  '_analytics',
  '_realtime',
  '_supavisor',
];
const RESERVED_ROLES = [
  'anon',
  'authenticated',
  'authenticator',
  'cli_login_.*',
  'dashboard_user',
  'pgbouncer',
  'postgres',
  'service_role',
  'supabase_.*',
  'pgsodium_keyholder',
  'pgsodium_keyiduser',
  'pgsodium_keymaker',
  'pgtle_admin',
];
const ALLOWED_CONFIGS = ['pgaudit.*', 'pgrst.*', 'session_replication_role', 'statement_timeout', 'track_io_timing'];

// A database to dump from or load into: a remote one (supabase.com, over
// TLS) or a Hangar project on this server (over its private network).
export type Endpoint =
  { project: string } | { host: string; port: number; user: string; password: string; database?: string };

const ID_RE = /^[a-z0-9-]{6,40}$/;
const workDir = (id: string) => {
  if (!ID_RE.test(id)) throw new AgentError(400, 'invalid migration id');
  return path.join(HANGAR_HOME, 'migrations', id);
};

async function pgImage() {
  const text = await fs.readFile(path.join(TEMPLATES, 'supabase/upstream/docker-compose.yml'), 'utf8');
  const img = composeImages(text).db;
  if (!img) throw new AgentError(500, 'no database image in the Supabase template');
  return img;
}

// docker run arguments that reach the endpoint, and its libpq environment.
async function connect(ep: Endpoint): Promise<{ net: string[]; env: Record<string, string> }> {
  if (!ep || typeof ep !== 'object') throw new AgentError(400, 'endpoint required');
  if ('project' in ep) {
    const dir = projectDir(ep.project);
    if (!existsSync(path.join(dir, '.env'))) throw new AgentError(404, `project ${ep.project} not found`);
    const env = parseEnv(await fs.readFile(path.join(dir, '.env'), 'utf8'));
    return {
      net: ['--network', `hangar-${ep.project}_default`],
      env: {
        PGHOST: 'db',
        PGPORT: '5432',
        PGUSER: 'supabase_admin',
        PGPASSWORD: env.get('POSTGRES_PASSWORD') ?? '',
        PGDATABASE: 'postgres',
        PGSSLMODE: 'disable',
      },
    };
  }
  if (!/^[a-z0-9.-]+$/i.test(ep.host) || !Number.isInteger(ep.port) || !/^[\w.-]+$/.test(ep.user) || !ep.password)
    throw new AgentError(400, 'invalid connection');
  return {
    net: [],
    env: {
      PGHOST: ep.host,
      PGPORT: String(ep.port),
      PGUSER: ep.user,
      PGPASSWORD: ep.password,
      PGDATABASE: ep.database ?? 'postgres',
      PGSSLMODE: 'require',
    },
  };
}

// Passwords go through a 600 env file, not the command line (`ps` shows that).
async function withEnv<T>(env: Record<string, string>, fn: (args: string[]) => Promise<T>): Promise<T> {
  for (const [k, v] of Object.entries(env))
    if (/[\r\n]/.test(v)) throw new AgentError(400, `${k}: line breaks are not allowed`);
  const root = path.join(HANGAR_HOME, 'migrations');
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, `.env-${randomBytes(8).toString('hex')}`);
  await fs.writeFile(
    file,
    Object.entries(env)
      .map(([k, v]) => `${k}=${v}\n`)
      .join(''),
    { mode: 0o600 },
  );
  try {
    return await fn(['--env-file', file]);
  } finally {
    await fs.rm(file, { force: true });
  }
}

// roles.sql, schema.sql and data.sql of the endpoint.
export async function dumpDatabase(id: string, ep: Endpoint) {
  return using(id, () => dump(id, ep));
}

async function dump(id: string, ep: Endpoint) {
  const dir = workDir(id);
  await fs.mkdir(path.join(dir, 'scripts'), { recursive: true, mode: 0o700 });
  // The scripts live in the agent's image; docker mounts host paths, and the
  // work dir is the same path on both sides.
  for (const f of await fs.readdir(SCRIPTS)) await fs.copyFile(path.join(SCRIPTS, f), path.join(dir, 'scripts', f));
  const { net, env } = await connect(ep);
  const image = await pgImage();
  const steps: { file: string; script: string; extra: Record<string, string> }[] = [
    {
      file: 'roles.sql',
      script: 'dump_role.sh',
      extra: {
        RESERVED_ROLES: RESERVED_ROLES.join('|'),
        ALLOWED_CONFIGS: ALLOWED_CONFIGS.join('|'),
        EXTRA_SED: '/^--/d',
      },
    },
    {
      file: 'schema.sql',
      script: 'dump_schema.sh',
      extra: { EXCLUDED_SCHEMAS: INTERNAL_SCHEMAS.join('|'), EXTRA_SED: '/^--/d' },
    },
    {
      file: 'data.sql',
      script: 'dump_data.sh',
      extra: { INCLUDED_SCHEMAS: '*', EXCLUDED_SCHEMAS: DATA_EXCLUDED.join('|') },
    },
  ];
  const sizes: Record<string, number> = {};
  for (const s of steps) {
    const r = await withEnv({ ...env, ...s.extra }, (e) =>
      run(
        'docker',
        [
          'run',
          '--rm',
          ...net,
          '-v',
          `${dir}:/w`,
          ...e,
          '--entrypoint',
          'bash',
          image,
          '-c',
          `bash /w/scripts/${s.script} > /w/${s.file}`,
        ],
        {
          timeoutMs: 3 * 3600_000,
        },
      ),
    );
    if (r.code !== 0) throw new AgentError(502, `${s.file}: ${tail(r.stderr, 6).replace(env.PGPASSWORD, '***')}`);
    sizes[s.file] = (await fs.stat(path.join(dir, s.file))).size;
  }
  return { sizes };
}

// What a load ended with. psql runs with ON_ERROR_STOP=0, so SQL errors do
// not change its exit status (0): they are counted. Any other failure (psql
// killed, e.g. out of memory: 137; a lost connection: 2; the reader of the
// dump failing) means the data did not all arrive, and the move stops.
export function loadResult(failures: string[], stderr: string, secret = '') {
  const hide = (s: string) => (secret ? s.split(secret).join('***') : s);
  if (failures.length) throw new AgentError(502, hide(`the database load did not finish: ${failures.join('; ')}`));
  const errors = stderr.split('\n').filter((l) => /ERROR:/.test(l));
  return {
    errors: errors.length,
    sample: errors.slice(0, 15).map((l) => hide(l.replace(/^psql:[^ ]+ /, '').slice(0, 300))),
  };
}

// Load the dump into the endpoint: roles, schema, then data with triggers
// off. SQL errors do not stop the load (as with pg_restore, many are
// harmless, e.g. "already exists"); they are counted and the first ones
// returned. A process that fails is an error (loadResult).
export async function loadDatabase(id: string, ep: Endpoint) {
  return using(id, () => load(id, ep));
}

async function load(id: string, ep: Endpoint) {
  const dir = workDir(id);
  for (const f of ['roles.sql', 'schema.sql', 'data.sql'])
    if (!existsSync(path.join(dir, f))) throw new AgentError(400, `${f} is missing; dump first`);
  if (ep && 'project' in ep) {
    await connect(ep);
    const cat = spawnLogged('sh', [
      '-c',
      `cat "${dir}/roles.sql" "${dir}/schema.sql"; echo "SET session_replication_role = replica;"; cat "${dir}/data.sql"`,
    ]);
    const psql = spawnLogged(
      'docker',
      ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-q', '-v', 'ON_ERROR_STOP=0'],
      { cwd: projectDir(ep.project) },
    );
    cat.child.stdin!.end();
    cat.child.stdout!.pipe(psql.child.stdin!);
    const settled = await Promise.allSettled([cat.done, psql.done]);
    return loadResult(
      settled.flatMap((x) => (x.status === 'rejected' ? [String((x.reason as Error)?.message ?? x.reason)] : [])),
      psql.err.s,
    );
  } else {
    const { net, env } = await connect(ep);
    const image = await pgImage();
    const r = await withEnv(env, (e) =>
      run(
        'docker',
        [
          'run',
          '--rm',
          ...net,
          '-v',
          `${dir}:/w:ro`,
          ...e,
          '--entrypoint',
          'psql',
          image,
          '-q',
          '-v',
          'ON_ERROR_STOP=0',
          '-f',
          '/w/roles.sql',
          '-f',
          '/w/schema.sql',
          '-c',
          'SET session_replication_role = replica',
          '-f',
          '/w/data.sql',
        ],
        { timeoutMs: 3 * 3600_000 },
      ),
    );
    return loadResult(r.code === 0 ? [] : [`psql exited ${r.code}: ${tail(r.stderr, 4)}`], r.stderr, env.PGPASSWORD);
  }
}

export async function cleanMigration(id: string) {
  await fs.rm(workDir(id), { recursive: true, force: true });
  return { removed: id };
}

// Work dirs hold plain-text dumps. The core removes one when its job ends;
// one whose job died with the core or this agent is swept here: not in use
// by a request of this process and untouched for ABANDONED_MS (a dump writes
// its files as it goes; a load only reads them, for at most 3 hours).
const inUse = new Map<string, number>();
const ABANDONED_MS = 6 * 3600_000;

async function using<T>(id: string, fn: () => Promise<T>): Promise<T> {
  inUse.set(id, (inUse.get(id) ?? 0) + 1);
  try {
    return await fn();
  } finally {
    const n = (inUse.get(id) ?? 1) - 1;
    if (n > 0) inUse.set(id, n);
    else inUse.delete(id);
  }
}

async function lastTouched(dir: string): Promise<number> {
  let newest = (await fs.stat(dir)).mtimeMs;
  for (const sub of [dir, path.join(dir, 'scripts')])
    for (const f of await fs.readdir(sub).catch(() => [] as string[]))
      newest = Math.max(newest, (await fs.stat(path.join(sub, f)).catch(() => ({ mtimeMs: 0 }))).mtimeMs);
  return newest;
}

/** Removes abandoned migration work dirs; returns the ids removed. */
export async function sweepMigrations(now = Date.now()): Promise<string[]> {
  const root = path.join(HANGAR_HOME, 'migrations');
  const removed: string[] = [];
  for (const id of await fs.readdir(root).catch(() => [] as string[])) {
    if (!ID_RE.test(id) || inUse.has(id)) continue;
    const dir = path.join(root, id);
    if (now - (await lastTouched(dir).catch(() => now)) < ABANDONED_MS) continue;
    await fs.rm(dir, { recursive: true, force: true });
    removed.push(id);
  }
  return removed;
}

// A connection check (and the server version), without dumping anything.
export async function checkEndpoint(ep: Endpoint) {
  const { net, env } = await connect(ep);
  const image = await pgImage();
  const r = await withEnv(env, (e) =>
    run('docker', ['run', '--rm', ...net, ...e, '--entrypoint', 'psql', image, '-tAc', 'show server_version'], {
      timeoutMs: 120_000,
    }),
  );
  if (r.code !== 0) throw new AgentError(400, tail(r.stderr, 3).replace(env.PGPASSWORD, '***'));
  return { version: r.stdout.trim() };
}
