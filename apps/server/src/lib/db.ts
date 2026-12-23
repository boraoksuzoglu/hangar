// Registry: SQLite via node:sqlite. Project secrets are NOT stored here; they
// stay in each project's .env (600) on the host and are read through the agent.

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';
import { REGISTRY_SCHEMA } from '../../../agent/src/lib/schema.ts';
import { migrate } from './db-migrate.ts';
import { log } from '../../../agent/src/lib/log.ts';
import { migrations } from './migrations.ts';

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
  scope?: import('../users/scope.ts').Scope;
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
