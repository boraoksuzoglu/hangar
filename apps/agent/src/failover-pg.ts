// The live copy of a PostgreSQL database on the other server (failover):
// streaming replication, synchronous while the copy is complete. This file
// knows how; when is decided in failover-data.ts.
//
// The copy connects to a unix socket in its own container (LINK, a folder
// the guard serves); the guard passes that on over the link to the database
// of the other server. No database port is opened for it.
//
// Everything is set with ALTER SYSTEM, in the data directory: pg_rewind reads
// it there too, and a copy brings it along.

import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { tail } from './exec.ts';
import type { Db, DbState } from './failover-engine.ts';
import { putWalAside } from './failover-wal.ts';
import { DbError, docker, helperName, LINK, offline as offlineAs } from './failover-offline.ts';

export type PgDb = Db;
export type PgState = DbState;

export const ROLE = 'hangar_failover';
export const STANDBY = 'hangar_standby'; // its application name and its slot
// What the server keeps for a copy that is away. Past it the copy is made anew.
const KEEP_WAL = '4GB';
export const HBA = 'hangar_hba.conf';

/** Both servers know it from the key of their pair. */
export const pgPassword = (pairKey: string, id: string) =>
  createHmac('sha256', Buffer.from(pairKey, 'base64')).update(`pg:${id}`).digest('hex');

/** The password as PostgreSQL stores it (SCRAM), so that no log or statistics view ever holds it. */
export function verifier(password: string, salt = randomBytes(16)) {
  const n = 4096;
  const salted = pbkdf2Sync(password, salt, n, 32, 'sha256');
  const mac = (text: string) => createHmac('sha256', salted).update(text).digest();
  const stored = createHash('sha256').update(mac('Client Key')).digest('base64');
  return `SCRAM-SHA-256$${n}:${salt.toString('base64')}$${stored}:${mac('Server Key').toString('base64')}`;
}

const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;

export { DbError as PgError, helperName, LINK };

/** One statement each, as superuser over the container's own socket. */
export async function sql(db: PgDb, statements: string | string[], timeoutMs = 15_000): Promise<string> {
  const text = Array.isArray(statements) ? statements.join('\n') : statements;
  const r = await docker(
    ['exec', '-i', '-e', 'PGOPTIONS=-c statement_timeout=0 -c lock_timeout=5s', db.container].concat([
      'psql',
      '-U',
      db.user,
      '-d',
      db.database,
      '-AtXq',
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      '-',
    ]),
    { input: `${text}\n`, timeoutMs },
  );
  if (r.code !== 0) throw new DbError(tail(r.stderr || 'the database does not answer', 3));
  return r.stdout.trim();
}

const LSN = /^[0-9A-F]+\/[0-9A-F]+$/;

export async function state(db: PgDb, mark?: string): Promise<PgState> {
  if (mark !== undefined && !LSN.test(mark)) throw new DbError('invalid position');
  const now = `(CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn() ELSE pg_current_wal_flush_lsn() END)`;
  const out = await sql(
    db,
    `SELECT json_build_object(
      'recovery', pg_is_in_recovery(),
      'waits', current_setting('synchronous_standby_names') <> '',
      'at', ${now},
      'copy', (SELECT json_build_object('pid', pid,
                'near', state = 'streaming' AND coalesce(pg_wal_lsn_diff(${now}, flush_lsn) < 16777216, false),
                'sync', state = 'streaming' AND sync_state = 'sync',
                'has', coalesce(flush_lsn >= ${mark ? `${quote(mark)}::pg_lsn` : now}, false))
              FROM pg_stat_replication WHERE application_name = ${quote(STANDBY)} ORDER BY pid DESC LIMIT 1),
      'lost', EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = ${quote(STANDBY)} AND wal_status = 'lost'),
      'receiving', EXISTS (SELECT 1 FROM pg_stat_wal_receiver WHERE status = 'streaming'),
      'prepared', current_setting('hba_file') LIKE '%/${HBA}' AND current_setting('wal_log_hints') = 'on'
                  AND current_setting('hot_standby') = 'on');`,
  );
  return JSON.parse(out) as PgState;
}

/**
 * Makes a database fit for having a copy. In force after its next restart.
 * Repeatable.
 */
export async function prepare(db: PgDb, password: string) {
  const own = `${db.dataDir}/${HBA}`;
  const from = await sql(db, 'SHOW hba_file;');
  if (from !== own) {
    // First match counts: our lines first, then what applied before.
    const r = await docker(['exec', '-u', 'postgres', db.container, 'sh', '-c', HBA_SCRIPT, 'sh', from, own]);
    if (r.code !== 0) throw new DbError(`the access rules could not be written: ${tail(r.stderr, 3)}`);
  }
  await sql(db, [
    `DO $$ BEGIN CREATE ROLE ${ROLE}; EXCEPTION WHEN duplicate_object THEN NULL; END $$;`,
    `ALTER ROLE ${ROLE} WITH LOGIN REPLICATION NOSUPERUSER NOCREATEDB NOCREATEROLE CONNECTION LIMIT 10 PASSWORD ${quote(verifier(password))};`,
    // What pg_rewind reads from the other server, and nothing else.
    `GRANT EXECUTE ON FUNCTION pg_catalog.pg_ls_dir(text, boolean, boolean), pg_catalog.pg_stat_file(text, boolean),
      pg_catalog.pg_read_binary_file(text), pg_catalog.pg_read_binary_file(text, bigint, bigint, boolean) TO ${ROLE};`,
    `ALTER SYSTEM SET hba_file = ${quote(own)};`,
    `ALTER SYSTEM SET hot_standby = 'on';`,
    `ALTER SYSTEM SET wal_log_hints = 'on';`,
    `ALTER SYSTEM SET max_slot_wal_keep_size = '${KEEP_WAL}';`,
    // A copy that says nothing is given up soon: commits wait for it.
    `ALTER SYSTEM SET wal_sender_timeout = '10s';`,
    `ALTER SYSTEM SET wal_receiver_timeout = '10s';`,
    `ALTER SYSTEM SET wal_receiver_status_interval = '2s';`,
    `ALTER SYSTEM SET synchronous_standby_names = '';`,
    `SELECT pg_reload_conf();`,
  ]);
}

const HBA_SCRIPT = `set -e
{ echo "host replication ${ROLE} all scram-sha-256"
  echo "host all ${ROLE} all scram-sha-256"
  echo "local all ${ROLE} reject"
  cat "$1"; } > "$2.new"
chmod 600 "$2.new"; mv "$2.new" "$2"`;

/** Undoes prepare(); the settings that need a restart go with the next one. */
export async function unprepare(db: PgDb) {
  // Sessions may go by the old setting for a moment more.
  const alone = 'SET synchronous_commit = local;';
  await sql(db, [
    `ALTER SYSTEM RESET synchronous_standby_names;`,
    `SELECT pg_reload_conf();`,
    alone,
    `DO $$ BEGIN ALTER ROLE ${ROLE} NOLOGIN; EXCEPTION WHEN undefined_object THEN NULL; END $$;`,
    `SELECT pg_terminate_backend(active_pid, 5000) FROM pg_replication_slots WHERE slot_name = ${quote(STANDBY)} AND active;`,
  ]);
  // Before its limit goes: a slot nobody reads would fill the disk.
  for (let i = 0; ; i++) {
    try {
      await dropSlot(db);
      break;
    } catch (e) {
      if (i >= 10) throw e;
      await new Promise((ok) => setTimeout(ok, 1000));
    }
  }
  await sql(db, [
    `ALTER SYSTEM RESET hba_file;`,
    `ALTER SYSTEM RESET hot_standby;`,
    `ALTER SYSTEM RESET wal_log_hints;`,
    `ALTER SYSTEM RESET max_slot_wal_keep_size;`,
    `ALTER SYSTEM RESET wal_sender_timeout;`,
    `ALTER SYSTEM RESET wal_receiver_timeout;`,
    `ALTER SYSTEM RESET wal_receiver_status_interval;`,
    `SELECT pg_reload_conf();`,
    alone,
    DROP_ROLE,
  ]);
}

export const DROP_ROLE = `DO $$ BEGIN
  REVOKE EXECUTE ON FUNCTION pg_catalog.pg_ls_dir(text, boolean, boolean), pg_catalog.pg_stat_file(text, boolean),
    pg_catalog.pg_read_binary_file(text), pg_catalog.pg_read_binary_file(text, bigint, bigint, boolean) FROM ${ROLE};
  DROP ROLE ${ROLE};
EXCEPTION WHEN undefined_object THEN NULL; END $$;`;

const SETTINGS = [
  'hba_file',
  'hot_standby',
  'wal_log_hints',
  'max_slot_wal_keep_size',
  'wal_sender_timeout',
  'wal_receiver_timeout',
  'wal_receiver_status_interval',
  'synchronous_standby_names',
  'primary_conninfo',
  'primary_slot_name',
];

/**
 * postgresql.auto.conf without what failover set. For a new database made of
 * the files of a protected one: it has no copy, and would wait for one at
 * every commit.
 */
export const withoutFailover = (conf: string) =>
  conf
    .split('\n')
    .filter((line) => !SETTINGS.includes(line.split('=')[0].trim()))
    .join('\n');

/** WAL the copy has not fetched yet is kept for it. */
export const makeSlot = (db: PgDb) =>
  sql(
    db,
    `SELECT pg_create_physical_replication_slot(${quote(STANDBY)}, true)
     WHERE NOT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = ${quote(STANDBY)});`,
  );
export const dropSlot = (db: PgDb) =>
  sql(db, `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = ${quote(STANDBY)};`);

/** Kept from now on: a new copy is about to be made. */
export async function renewSlot(db: PgDb) {
  await dropSlot(db);
  await makeSlot(db);
}

/** Whether commits wait for the copy. */
export const setWaits = (db: PgDb, on: boolean) =>
  sql(db, [`ALTER SYSTEM SET synchronous_standby_names = ${quote(on ? STANDBY : '')};`, 'SELECT pg_reload_conf();']);

/**
 * After setWaits(true), before anyone relies on it: sessions look at a flag
 * that only the checkpointer sets, when it reads its settings again, and it
 * may be in the middle of a long checkpoint. One that was asked for now is
 * done only after that.
 */
export const settle = (db: PgDb) => sql(db, 'CHECKPOINT;', 5 * 60_000);

/** What a copy of it needs on disk. */
export const size = async (db: PgDb) =>
  Number(await sql(db, 'SELECT coalesce(sum(pg_database_size(oid)), 0)::bigint FROM pg_database;', 60_000));

// ---------------- work on the data of a container that does not run ----------------

type Offline = Omit<Parameters<typeof offlineAs>[2], 'user'> & { root?: boolean };
const offline = (db: PgDb, script: string, { root, env, ...o }: Offline) =>
  offlineAs(db, script, {
    ...o,
    user: root ? 'root' : 'postgres',
    env: { KEYS: db.keys ?? '', CONFIG: db.config ?? '', ROLE, STANDBY, ...env },
  });

/** The folder the data cannot be read without, as the other server has it (a packed tar in base64). */
export const putKeys = (db: PgDb, packed: string) =>
  offline(db, `base64 -d | tar -C "$KEYS" -xpzf -`, { root: true, input: packed, ms: 60_000, beside: true });

// Turns the data directory into one that follows the other server.
const FOLLOW = `cd "$DATA"
rm -rf hangar_wal # the other server uploads its own
touch standby.signal
sed -i '/^primary_/d;/^synchronous_standby_names/d' postgresql.auto.conf
{ echo "primary_conninfo = 'host=$LINK user=$ROLE password=$PGPASSWORD application_name=$STANDBY sslmode=disable connect_timeout=10'"
  echo "primary_slot_name = '$STANDBY'"; } >> postgresql.auto.conf`;

/**
 * A fresh copy of the other server's database. Whatever is in this data
 * directory is gone: only for one that is itself a copy or was left behind.
 * Through its own slot (renewSlot), which moves on meanwhile: a slot that
 * waits for the end of a long copy would be lost past KEEP_WAL.
 */
export async function copy(db: PgDb, password: string) {
  if (db.archive) await putWalAside(db.archive);
  await offline(
    db,
    `find "$DATA" -mindepth 1 -delete
     chown postgres "$DATA"; chmod 700 "$DATA"`,
    { root: true, ms: 10 * 60_000 },
  );
  await offline(
    db,
    `pg_basebackup -h "$LINK" -U "$ROLE" -D "$DATA" -X stream -S "$STANDBY" -c fast --no-password
     rm -f "$DATA/postmaster.pid"
     ${FOLLOW}`,
    { env: { PGPASSWORD: password }, ms: 12 * 3600_000 },
  );
}

/**
 * This database ran alone here until its server was lost, and the other one
 * went on: back to where both were the same, then what came after. Fails when
 * the WAL for that is gone; then copy().
 */
export async function rewind(db: PgDb, password: string) {
  if (db.archive) await putWalAside(db.archive);
  // The number in postmaster.pid is that of a process in a container that is gone.
  await offline(
    db,
    `rm -f "$DATA/postmaster.pid"
     pg_rewind -D "$DATA" \${CONFIG:+--config-file="$CONFIG"} --source-server="host=$LINK user=$ROLE password=$PGPASSWORD dbname=$DB sslmode=disable"
     ${FOLLOW}`,
    { env: { PGPASSWORD: password, DB: db.database }, ms: 3600_000 },
  );
}

/** After a clean stop with nothing missing on the other server: it follows without rewinding. */
export async function follow(db: PgDb, password: string) {
  if (db.archive) await putWalAside(db.archive);
  await offline(db, FOLLOW, { env: { PGPASSWORD: password }, ms: 60_000 });
}

/** Where a stopped database ended. `clean`: it was shut down, not killed. */
export async function endOf(db: PgDb): Promise<{ clean: boolean; at: string }> {
  const out = await offline(db, `LC_ALL=C pg_controldata -D "$DATA"`, { ms: 60_000 });
  const field = (name: string) => new RegExp(`^${name}: *(.+)$`, 'm').exec(out)?.[1].trim() ?? '';
  return {
    clean: field('Database cluster state') === 'shut down',
    at: field('Latest checkpoint location'),
  };
}

/** A copy: whether it has the very last record, whole, of a database that was shut down cleanly. */
export async function hasAll(db: PgDb, end: string): Promise<boolean> {
  if (!LSN.test(end)) throw new DbError('invalid position');
  return (await sql(db, `SELECT coalesce(pg_last_wal_replay_lsn() > ${quote(end)}::pg_lsn, false);`)) === 't';
}

/** A copy becomes the database. It then waits for nobody. Repeatable. */
export async function promote(db: PgDb) {
  await setWaits(db, false);
  if ((await sql(db, 'SELECT pg_is_in_recovery();')) === 't') {
    if ((await sql(db, 'SELECT pg_promote(true, 60);', 70_000)) !== 't')
      throw new DbError('it was not promoted in time');
  }
  await sql(db, [
    'ALTER SYSTEM RESET primary_conninfo;',
    'ALTER SYSTEM RESET primary_slot_name;',
    'SELECT pg_reload_conf();',
  ]);
  await makeSlot(db);
}
