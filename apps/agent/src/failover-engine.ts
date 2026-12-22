// The kinds of database failover can copy live. failover-data.ts decides what
// happens to one; how it is done is each kind's own file: failover-pg.ts,
// failover-maria.ts, failover-redis.ts.

import type { Readable, Writable } from 'node:stream';
import { run, tail } from './exec.ts';
import * as maria from './failover-maria.ts';
import { BRIDGE_DOOR, BRIDGE_PORT, helperName, LINK } from './failover-offline.ts';
import * as pg from './failover-pg.ts';
import * as redis from './failover-redis.ts';

export type Kind = 'postgres' | 'mariadb' | 'redis';

export type Db = {
  id: string; // unique on both servers, e.g. svc-cache
  kind?: Kind; // none: postgres
  container: string;
  user: string; // a superuser
  database: string;
  dataDir: string;
  config?: string; // postgresql.conf, when it is not in the data directory
  keys?: string; // a folder outside the data directory the data cannot be read without
  archive?: string; // the project's folder, when its WAL may be archived (failover-wal.ts)
};

export type DbState = {
  /** It is a copy. */
  recovery: boolean;
  /** Commits wait for the copy. */
  waits: boolean;
  /** Where the log is now. */
  at: string;
  /**
   * The copy that is connected. near: so close that commits can start to wait
   * for it. sync: they do. has: everything up to `mark` is on its disk.
   * null: this database cannot tell; the copy itself is asked.
   */
  copy: { pid: number; near: boolean | null; sync: boolean; has: boolean | null } | null;
  /** The copy was away for longer than its log is kept: it has to be made anew. */
  lost: boolean;
  /** On a copy: connected to the other database. */
  receiving: boolean;
  /** On a copy: it is taking over the whole data set and needs time. */
  joining?: boolean;
  /** On a copy: it went another way and can never follow. */
  broken?: boolean;
  /** It was started again and takes no writes until open(). */
  closed?: boolean;
  /** Everything needed is set and in force (a restart may be missing). */
  prepared: boolean;
};

export type Engine = {
  port: number;
  /**
   * A commit is confirmed only when the copy has it too. Without that
   * (Redis) the copy is a moment behind, and complete means: connected.
   */
  lossless: boolean;
  /** The file in the container's folder through which the copy reaches the other database. */
  door: string;
  state: (db: Db, mark?: string) => Promise<DbState>;
  setWaits: (db: Db, on: boolean) => Promise<unknown>;
  settle: (db: Db) => Promise<unknown>;
  /** The database takes writes from here on, and keeps what the copy has not fetched yet. */
  open: (db: Db) => Promise<unknown>;
  /** A new copy is about to be made. */
  renew: (db: Db) => Promise<unknown>;
  promote: (db: Db) => Promise<unknown>;
  /** `from`: what the other server's dump() sends. */
  copy: (db: Db, password: string, from: () => Promise<Readable>) => Promise<unknown>;
  dump?: (db: Db, out: Writable) => Promise<unknown>;
  rewind: (db: Db, password: string) => Promise<unknown>;
  follow: (db: Db, password: string) => Promise<unknown>;
  /** To a copy that runs and is not connected: again and again until it is. */
  attach?: (db: Db, password: string) => Promise<unknown>;
  endOf: (db: Db) => Promise<{ clean: boolean; at: string }>;
  hasAll: (db: Db, end: string) => Promise<boolean>;
};

const nothing = async () => {};

const engines: Record<Kind, Engine> = {
  postgres: {
    ...pg,
    port: 5432,
    lossless: true,
    door: '.s.PGSQL.5432',
    open: pg.makeSlot,
    renew: pg.renewSlot,
  },
  mariadb: { ...maria, port: 3306, lossless: true, door: BRIDGE_DOOR, settle: nothing, renew: nothing },
  redis: {
    ...redis,
    port: 6379,
    lossless: false,
    door: BRIDGE_DOOR,
    setWaits: nothing,
    settle: nothing,
    renew: nothing,
    copy: nothing,
    rewind: nothing,
    follow: nothing,
  },
};

export const engineOf = (db: Db): Engine => engines[db.kind ?? 'postgres'];

// ---------------- the way to the other database, for those that only speak TCP ----------------

const bridgeName = (id: string) => `${helperName(id)}-link`;

/**
 * A small helper in the database's own network: 127.0.0.1 there leads to the
 * link's socket in `folder`. Nobody else can reach it, and no firewall rule
 * is needed. After a restart of the database the old one is in a network
 * that is gone, and it is made anew.
 */
export async function bridge(db: Db, folder: string) {
  const name = bridgeName(db.id);
  const format = '{{.State.Running}} {{.State.StartedAt}}';
  const r = await run('docker', ['inspect', '-f', format, name, db.container], { timeoutMs: 20_000 });
  const [ours, its] = r.stdout.trim().split('\n');
  if (r.code === 0 && ours.startsWith('true') && Date.parse(ours.slice(5)) > Date.parse(its.split(' ')[1])) return;
  await unbridge(db);
  const image = process.env.HANGAR_GUARD_IMAGE;
  if (!image) throw new Error('the guard does not know its own image');
  const args = ['run', '-d', '--rm', '--name', name, '--network', `container:${db.container}`]
    .concat(['-v', `${folder}:${LINK}:ro`, '--user', '65534', '--read-only', '--cap-drop', 'ALL'])
    .concat(['--security-opt', 'no-new-privileges', '--memory', '64m', '--log-opt', 'max-size=1m'])
    .concat([image, 'node', 'apps/agent/src/failover-bridge.ts', String(BRIDGE_PORT), `${LINK}/${BRIDGE_DOOR}`]);
  const made = await run('docker', args, { timeoutMs: 30_000 });
  if (made.code !== 0) throw new Error(`the way to the other server: ${tail(made.stderr, 2)}`);
}
export const unbridge = (db: Db) => run('docker', ['rm', '-f', bridgeName(db.id)], { timeoutMs: 20_000 });
