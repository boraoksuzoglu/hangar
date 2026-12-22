// Registry: SQLite via node:sqlite. Project secrets are NOT stored here; they
// stay in each project's .env (600) on the host and are read through the agent.

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';
import { REGISTRY_SCHEMA } from '../../agent/src/schema.ts';
import { migrate } from './db-migrate.ts';
import { log } from '../../agent/src/log.ts';

fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
// `./hangar restore-all` is replacing the registry (agent dr.ts install): its
// files may be half old, half new until it finishes or is rolled back.
const INSTALLING = path.join(config.dataDir, '.restore-installing');
if (fs.existsSync(INSTALLING))
  throw new Error(
    `restore-all stopped while installing the registry (${INSTALLING}); finish it with ./hangar restore-all --resume or put back the previous one with ./hangar restore-all --rollback`,
  );
const DB_FILE = path.join(config.dataDir, 'hangar.db');
export const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

// Append-only: never edit, reorder or delete a shipped migration (installs
// that already ran it would never see the change). Add a new entry at the end
// and bump LATEST below.
const migrations: string[] = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE invites (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL COLLATE NOCASE,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE projects (
    id INTEGER PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    domain TEXT UNIQUE,
    gw_port INTEGER NOT NULL UNIQUE,
    owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    status TEXT NOT NULL,
    status_message TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE studio_sessions (
    token_hash TEXT PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE audit (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    user_id INTEGER,
    action TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT ''
  );
  `,
  `
  CREATE TABLE mcp_tokens (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    project_slug TEXT,
    read_only INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_used_at TEXT
  );
  `,
  `
  CREATE TABLE backups (
    id INTEGER PRIMARY KEY,
    project_slug TEXT NOT NULL,
    prefix TEXT,
    status TEXT NOT NULL,
    trigger TEXT NOT NULL,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT,
    bytes INTEGER NOT NULL DEFAULT 0,
    message TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX backups_slug ON backups (project_slug, id);
  `,
  `
  CREATE TABLE project_domains (
    domain TEXT PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  `,
  `
  CREATE TABLE apps (
    id INTEGER PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    repo_url TEXT NOT NULL,
    branch TEXT NOT NULL DEFAULT 'main',
    root_dir TEXT NOT NULL DEFAULT '',
    output_dir TEXT NOT NULL DEFAULT '',
    build_type TEXT NOT NULL DEFAULT 'auto',
    container_port INTEGER,
    memory TEXT NOT NULL DEFAULT '512m',
    health_path TEXT NOT NULL DEFAULT '/',
    domain TEXT UNIQUE,
    port_a INTEGER NOT NULL UNIQUE,
    port_b INTEGER NOT NULL UNIQUE,
    active_port INTEGER,
    live_deployment_id INTEGER,
    status TEXT NOT NULL DEFAULT 'new',
    supabase_project TEXT,
    supabase_secret INTEGER NOT NULL DEFAULT 0,
    auto_deploy INTEGER NOT NULL DEFAULT 1,
    github_installation_id INTEGER,
    github_repo TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE deployments (
    id INTEGER PRIMARY KEY,
    app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    trigger TEXT NOT NULL,
    rollback_of INTEGER,
    commit_sha TEXT NOT NULL DEFAULT '',
    commit_message TEXT NOT NULL DEFAULT '',
    image TEXT,
    container TEXT,
    container_port INTEGER,
    host_port INTEGER,
    kind TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    created_by INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    started_at TEXT,
    finished_at TEXT
  );
  CREATE INDEX deployments_app ON deployments (app_id, id);
  `,
  `
  CREATE TABLE metrics (
    ts INTEGER PRIMARY KEY,
    cpu REAL NOT NULL,
    mem_used INTEGER NOT NULL,
    mem_total INTEGER NOT NULL,
    disk_used INTEGER NOT NULL,
    disk_total INTEGER NOT NULL,
    load1 REAL NOT NULL
  );
  `,
  `
  CREATE TABLE user_2fa (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    totp_secret_enc TEXT,
    totp_last_step INTEGER NOT NULL DEFAULT 0,
    telegram_chat_id TEXT,
    recovery_hashes TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE passkeys (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0,
    transports TEXT NOT NULL DEFAULT '[]',
    name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_used_at TEXT
  );
  CREATE TABLE remembered_devices (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  ALTER TABLE sessions ADD COLUMN mfa_at INTEGER NOT NULL DEFAULT 0;
  `,
  `
  CREATE TABLE services (
    id INTEGER PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    template TEXT NOT NULL,
    owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    domain TEXT UNIQUE,
    port INTEGER NOT NULL UNIQUE,
    public INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    status_message TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  ALTER TABLE apps ADD COLUMN services TEXT NOT NULL DEFAULT '[]';
  `,
  // 9: uptime monitors and their samples; app cron jobs and workers.
  `
  CREATE TABLE monitors (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    interval_s INTEGER NOT NULL DEFAULT 60,
    keyword TEXT NOT NULL DEFAULT '',
    public INTEGER NOT NULL DEFAULT 1,
    target TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'unknown',
    fails INTEGER NOT NULL DEFAULT 0,
    last_check INTEGER,
    last_ms INTEGER,
    last_error TEXT NOT NULL DEFAULT '',
    since INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE monitor_samples (
    monitor_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    ts INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    ms INTEGER,
    code INTEGER,
    PRIMARY KEY (monitor_id, ts)
  );
  CREATE TABLE app_jobs (
    id INTEGER PRIMARY KEY,
    app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('cron', 'worker')),
    name TEXT NOT NULL,
    command TEXT NOT NULL,
    schedule TEXT NOT NULL DEFAULT '',
    tz TEXT NOT NULL DEFAULT 'UTC',
    enabled INTEGER NOT NULL DEFAULT 1,
    memory TEXT NOT NULL DEFAULT '256m',
    last_run TEXT,
    last_status TEXT NOT NULL DEFAULT '',
    last_output TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (app_id, name)
  );
  `,
  // 10: request and size statistics per project / app.
  `
  CREATE TABLE request_stats (
    key TEXT NOT NULL,
    ts INTEGER NOT NULL,
    n INTEGER NOT NULL DEFAULT 0,
    e4 INTEGER NOT NULL DEFAULT 0,
    e5 INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0,
    api TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (key, ts)
  );
  CREATE TABLE size_stats (
    key TEXT NOT NULL,
    ts INTEGER NOT NULL,
    db INTEGER NOT NULL,
    storage INTEGER NOT NULL,
    PRIMARY KEY (key, ts)
  );
  `,
  // 11: known login devices/networks; MCP token limits; base images of builds.
  `
  CREATE TABLE known_logins (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('device', 'net')),
    value TEXT NOT NULL,
    first_seen TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, kind, value)
  );
  ALTER TABLE mcp_tokens ADD COLUMN expires_at TEXT;
  ALTER TABLE mcp_tokens ADD COLUMN no_destructive INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE deployments ADD COLUMN base_images TEXT NOT NULL DEFAULT '{}';
  `,
  // 12: more servers (optional). The server Hangar is installed on is not a
  // row; these are the extra ones, whose agents connect to the panel.
  `
  CREATE TABLE servers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    token_hash TEXT NOT NULL UNIQUE,
    info TEXT NOT NULL DEFAULT '{}',
    last_seen TEXT,
    last_ip TEXT,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  `,
  // 13: apps and services can live on a joined server (NULL = the main one).
  `
  ALTER TABLE apps ADD COLUMN server_id INTEGER REFERENCES servers(id);
  ALTER TABLE services ADD COLUMN server_id INTEGER REFERENCES servers(id);
  `,
  // 14: Supabase projects on any server too.
  `
  ALTER TABLE projects ADD COLUMN server_id INTEGER REFERENCES servers(id);
  `,
  // 15: uptime from every server: the last result per checking server (0 = main).
  `
  CREATE TABLE monitor_locations (
    monitor_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    loc INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    ms INTEGER,
    code INTEGER,
    error TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (monitor_id, loc)
  );
  `,
  // 16: host metrics of joined servers (the main server's stay in metrics).
  `
  CREATE TABLE server_metrics (
    server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    ts INTEGER NOT NULL,
    cpu REAL NOT NULL,
    mem_used INTEGER NOT NULL,
    mem_total INTEGER NOT NULL,
    disk_used INTEGER NOT NULL,
    disk_total INTEGER NOT NULL,
    load1 REAL NOT NULL,
    PRIMARY KEY (server_id, ts)
  );
  `,
  // 17: a project's components (JSON {auth, rest, storage, imgproxy, realtime});
  // NULL = made before components were optional (all but imgproxy).
  `
  ALTER TABLE projects ADD COLUMN components TEXT;
  `,
  // 18: static sites served by the proxy (no container): their settings, the
  // deployments that are files on disk, and redirect domains of any app.
  `
  ALTER TABLE apps ADD COLUMN clean_urls INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE apps ADD COLUMN spa TEXT NOT NULL DEFAULT 'auto';
  ALTER TABLE deployments ADD COLUMN static INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE deployments ADD COLUMN site TEXT NOT NULL DEFAULT '';
  CREATE TABLE app_domains (
    domain TEXT PRIMARY KEY,
    app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  `,
  // 19: apps: secret files (encrypted, write-only), path routes (an app serves
  // a prefix of another app's domain on the same server), watch paths for
  // push deploys and a proxy timeout for the app's own domain.
  `
  ALTER TABLE apps ADD COLUMN watch_paths TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE apps ADD COLUMN proxy_timeout_s INTEGER;
  ALTER TABLE apps ADD COLUMN files_live_hash TEXT;
  CREATE TABLE app_secret_files (
    app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    content_enc TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (app_id, path)
  );
  CREATE TABLE app_routes (
    id INTEGER PRIMARY KEY,
    app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    owner_app_id INTEGER REFERENCES apps(id) ON DELETE SET NULL,
    domain TEXT NOT NULL,
    path_prefix TEXT NOT NULL,
    strip_prefix INTEGER NOT NULL DEFAULT 0,
    timeout_s INTEGER NOT NULL DEFAULT 60,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (domain, path_prefix)
  );
  `,
  // 20: the catch-all app of a server (at most one per server). The rest
  // (customer domains, their TLS mode, app API keys) was removed in 25.
  `
  ALTER TABLE apps ADD COLUMN custom_domain_tls TEXT NOT NULL DEFAULT 'auto';
  ALTER TABLE apps ADD COLUMN catch_all INTEGER NOT NULL DEFAULT 0;
  CREATE UNIQUE INDEX apps_catch_all ON apps (IFNULL(server_id, 0)) WHERE catch_all = 1;
  CREATE TABLE app_custom_domains (
    domain TEXT PRIMARY KEY,
    app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    created_by TEXT NOT NULL DEFAULT 'panel' CHECK (created_by IN ('panel', 'api', 'mcp'))
  );
  CREATE INDEX app_custom_domains_app ON app_custom_domains (app_id, domain);
  CREATE TABLE app_api_keys (
    app_id INTEGER PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
    key_hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_used_at TEXT
  );
  `,
  // 21: deploy strategy: overlap (zero downtime, the new version starts next to
  // the old one) or single (the old one stops first: apps with in-process
  // schedulers must never run twice).
  `
  ALTER TABLE apps ADD COLUMN deploy_strategy TEXT NOT NULL DEFAULT 'overlap' CHECK (deploy_strategy IN ('overlap', 'single'));
  `,
  // 22: deploy only after GitHub checks pass (app-checks.ts): the setting, the
  // names of required checks ([] = all), and on a push deployment that waits
  // ('waiting') the state of its commit's checks as JSON.
  `
  ALTER TABLE apps ADD COLUMN deploy_after_checks INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE apps ADD COLUMN required_checks TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE deployments ADD COLUMN checks TEXT NOT NULL DEFAULT '';
  CREATE INDEX deployments_waiting ON deployments (status) WHERE status = 'waiting';
  `,
  // 23: groups: several resources that make up one product (e.g. a website,
  // its API and a Redis). Not tied to a server; a resource is in at most one.
  `
  CREATE TABLE groups (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  ALTER TABLE apps ADD COLUMN group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL;
  ALTER TABLE services ADD COLUMN group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL;
  ALTER TABLE projects ADD COLUMN group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL;
  `,
  // 24: card positions on a group's canvas (JSON {"app:web": [x, y], ...}),
  // shared by everyone who opens the group.
  `
  ALTER TABLE groups ADD COLUMN layout TEXT NOT NULL DEFAULT '{}';
  `,
  // 25: customer domains removed (only the catch-all setting of migration 20 stays).
  `
  DROP INDEX app_custom_domains_app;
  DROP TABLE app_custom_domains;
  DROP TABLE app_api_keys;
  ALTER TABLE apps DROP COLUMN custom_domain_tls;
  `,
  // 26: Telegram is no longer a sign-in method (notifications keep the bot).
  `
  ALTER TABLE user_2fa DROP COLUMN telegram_chat_id;
  `,
  // 27: sharing a server: per-member quotas (JSON, quotas.ts; no row =
  // unlimited), CPU limits (cores; NULL = none) of apps, services and
  // projects, and a service's size preset (for memory accounting without
  // asking its agent; NULL = made before this column, see quotas.ts).
  `
  CREATE TABLE user_quotas (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    quota TEXT NOT NULL,
    updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  ALTER TABLE apps ADD COLUMN cpus REAL;
  ALTER TABLE services ADD COLUMN cpus REAL;
  ALTER TABLE services ADD COLUMN size TEXT;
  ALTER TABLE projects ADD COLUMN cpus REAL;
  `,
  // 28: addresses (domains.ts). A path-only host: no app owns its root (the
  // proxy answers 404 there), only the path routes of app_routes on it are
  // served; it goes away with its last route. Redirect domains of projects
  // and services (apps keep theirs in app_domains): 301 to the resource's
  // main domain.
  `
  CREATE TABLE route_hosts (
    domain TEXT PRIMARY KEY,
    server_id INTEGER REFERENCES servers(id) ON DELETE CASCADE,
    owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE resource_redirects (
    domain TEXT PRIMARY KEY,
    project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
    service_id INTEGER REFERENCES services(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    CHECK ((project_id IS NULL) <> (service_id IS NULL))
  );
  `,
  // 29: redirects to any URL (redirects.ts): a whole host (path_prefix '')
  // or a path prefix of a host (an app's main domain, a path-only host or a
  // redirecting host). server_id: where a whole host is served (path ones
  // follow their host; kept for a host that lost its site, see
  // redirects.healHosts). keep_path appends the rest of the path and query.
  `
  CREATE TABLE redirects (
    id INTEGER PRIMARY KEY,
    host TEXT NOT NULL,
    path_prefix TEXT NOT NULL DEFAULT '',
    target_url TEXT NOT NULL,
    status INTEGER NOT NULL DEFAULT 301 CHECK (status IN (301, 302)),
    keep_path INTEGER NOT NULL DEFAULT 1,
    server_id INTEGER REFERENCES servers(id) ON DELETE CASCADE,
    owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (host, path_prefix)
  );
  `,
  // 30: notification channels (notify.ts). config: what may be shown (bot
  // and chat name, recipients, ntfy server and topic, a host); secrets:
  // encrypted JSON (bot token, webhook URLs, access token, signing secret).
  // events: JSON list of categories or "all". The old notify.json
  // (Telegram + webhook) and the SMTP "notify" switch become channels on
  // first use (notify.ts migrateLegacy).
  `
  CREATE TABLE notify_channels (
    id INTEGER PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('telegram', 'email', 'discord', 'slack', 'ntfy', 'webhook')),
    name TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    secrets TEXT NOT NULL DEFAULT '',
    events TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_ok_at TEXT,
    last_error TEXT NOT NULL DEFAULT '',
    last_error_at TEXT
  );
  `,
  // 31: the language a user chose in the panel (i18n); NULL = never chosen.
  // Mail to the user follows it (locale.ts).
  `
  ALTER TABLE users ADD COLUMN locale TEXT;
  `,
  // 32: new installs follow the "stable" update channel (release tags) by
  // default. Installs that already have users were following "main" by
  // default and keep it unless an admin picks another channel
  // (maintenance.ts updateChannel()).
  `
  INSERT INTO kv (key, value)
    SELECT 'update_channel_default', 'main' WHERE EXISTS (SELECT 1 FROM users)
    ON CONFLICT(key) DO NOTHING;
  `,
  // 33: host ports handed out and not yet saved in a row (port-reservations.ts):
  // the primary key lets one caller hold a port, across the core and CLI
  // processes. until: epoch milliseconds.
  `
  CREATE TABLE port_reservations (port INTEGER PRIMARY KEY, until INTEGER NOT NULL);
  `,
  // 34: a recovery that was not accepted yet (disaster recovery restored it
  // empty, failed, or was cut off: dr.ts, recover.ts). Apart from the status: the
  // proxy does not serve it, it cannot be opened to the internet and no app
  // deploys against it until its data is restored or someone starts it.
  `
  ALTER TABLE projects ADD COLUMN recovery_hold INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE services ADD COLUMN recovery_hold INTEGER NOT NULL DEFAULT 0;
  `,
  // 35: an MCP token can be limited to any choice of projects, apps,
  // services, groups and servers (scope.ts), not only to one project. limited
  // = 1 without rows reaches nothing. By id: SQLite gives a deleted row's id
  // to the next one, so a deletion takes its rows along.
  `
  ALTER TABLE mcp_tokens ADD COLUMN limited INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE mcp_token_scopes (
    token_id INTEGER NOT NULL REFERENCES mcp_tokens(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    ref_id INTEGER NOT NULL,
    PRIMARY KEY (token_id, kind, ref_id)
  );
  UPDATE mcp_tokens SET limited = 1 WHERE project_slug IS NOT NULL;
  INSERT INTO mcp_token_scopes (token_id, kind, ref_id)
    SELECT t.id, 'project', p.id FROM mcp_tokens t JOIN projects p ON p.slug = t.project_slug;
  CREATE TRIGGER mcp_scope_project AFTER DELETE ON projects BEGIN
    DELETE FROM mcp_token_scopes WHERE kind = 'project' AND ref_id = OLD.id; END;
  CREATE TRIGGER mcp_scope_app AFTER DELETE ON apps BEGIN
    DELETE FROM mcp_token_scopes WHERE kind = 'app' AND ref_id = OLD.id; END;
  CREATE TRIGGER mcp_scope_service AFTER DELETE ON services BEGIN
    DELETE FROM mcp_token_scopes WHERE kind = 'service' AND ref_id = OLD.id; END;
  CREATE TRIGGER mcp_scope_group AFTER DELETE ON groups BEGIN
    DELETE FROM mcp_token_scopes WHERE kind = 'group' AND ref_id = OLD.id; END;
  CREATE TRIGGER mcp_scope_server AFTER DELETE ON servers BEGIN
    DELETE FROM mcp_token_scopes WHERE kind = 'server' AND ref_id = OLD.id; END;
  `,
  // 36: apps name their Supabase project by slug, and keep the name when the
  // project is deleted. A new project that takes the name must not hand its
  // keys to them, unless they are its owner's (deleted and restored) or an
  // admin's, who reaches every project anyway.
  `
  CREATE TRIGGER app_link_new_project AFTER INSERT ON projects BEGIN
    UPDATE apps SET supabase_project = NULL, supabase_secret = 0
    WHERE supabase_project = NEW.slug AND owner_id IS NOT NEW.owner_id
      AND NOT EXISTS (SELECT 1 FROM users WHERE id = apps.owner_id AND role = 'admin'); END;
  `,
  // 37: a command run once from a new version's image before it starts
  // (database migrations). '' = the framework's own (Laravel: migrate).
  `
  ALTER TABLE apps ADD COLUMN release_command TEXT NOT NULL DEFAULT '';
  `,
  // 38: paths in the app's containers whose content every deploy keeps
  // (app-folders.ts), a JSON array. folders_hold: disaster recovery has not
  // brought their data back (apps.ts recoveryHold).
  `
  ALTER TABLE apps ADD COLUMN folders TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE apps ADD COLUMN folders_hold INTEGER NOT NULL DEFAULT 0;
  `,
  // 39: failover (failover.ts, optional). A pair of servers (NULL = the main
  // one) watches each other; a group is what moves together. `tag` names the
  // pair or group in the storage bucket: random, never used twice.
  `
  CREATE TABLE failover_pairs (
    id INTEGER PRIMARY KEY,
    tag TEXT NOT NULL UNIQUE,
    server_a INTEGER REFERENCES servers(id),
    server_b INTEGER REFERENCES servers(id),
    host_a TEXT NOT NULL,
    host_b TEXT NOT NULL,
    port INTEGER NOT NULL,
    key_enc TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE failover_groups (
    id INTEGER PRIMARY KEY,
    tag TEXT NOT NULL UNIQUE,
    pair_id INTEGER NOT NULL REFERENCES failover_pairs(id),
    home INTEGER REFERENCES servers(id),
    epoch INTEGER NOT NULL DEFAULT 0,
    way_back TEXT NOT NULL DEFAULT 'button',
    moves TEXT NOT NULL DEFAULT '[]',
    copy TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE failover_members (
    group_id INTEGER NOT NULL REFERENCES failover_groups(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    slug TEXT NOT NULL,
    PRIMARY KEY (kind, slug)
  );
  `,
];

// Bump with every new migration: a deleted or reordered entry then fails at
// startup instead of silently skipping or repeating schema changes.
const LATEST = REGISTRY_SCHEMA;
if (migrations.length !== LATEST)
  throw new Error(`db.ts has ${migrations.length} migrations, expected ${LATEST}: migrations are append-only`);

const migrated = migrate(db, DB_FILE, migrations);
if (migrated.to !== migrated.from)
  log.info(
    'database',
    `migrated schema ${migrated.from} -> ${migrated.to}` +
      (migrated.snapshot ? ` (snapshot ${path.basename(migrated.snapshot)})` : ''),
  );

export function audit(userId: number | null, action: string, target = '', detail = '') {
  db.prepare('INSERT INTO audit (user_id, action, target, detail) VALUES (?, ?, ?, ?)').run(
    userId,
    action,
    target,
    detail,
  );
}

export function kvGet(key: string): string | undefined {
  return (db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined)?.value;
}
export function kvSet(key: string, value: string) {
  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    value,
  );
}
export function kvDelete(key: string) {
  db.prepare('DELETE FROM kv WHERE key = ?').run(key);
}

export type User = {
  id: number;
  email: string;
  role: 'admin' | 'member';
  /** Only for a limited MCP token (scope.ts): narrows what the user may reach. */
  scope?: import('./scope.ts').Scope;
};
export type Project = {
  id: number;
  slug: string;
  name: string;
  domain: string | null;
  gw_port: number;
  owner_id: number | null;
  status: string;
  status_message: string;
  created_at: string;
  server_id: number | null;
  components: string | null;
  cpus: number | null; // CPU cap per container (cores); NULL = none
  // 1: disaster recovery did not bring it back (failed, empty, cut off), not accepted yet.
  recovery_hold: number;
};
