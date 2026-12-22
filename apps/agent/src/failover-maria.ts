// The live copy of a MariaDB database on the other server (failover):
// semi-synchronous replication by GTID. A commit is confirmed only when the
// copy has it on its disk; MariaDB's own way out of that (a time limit) is
// off. This file knows how; when is decided in failover-data.ts.
//
// The settings are in a file of their own (settings()), and they close the
// database: whatever starts it, it takes no writes until open(), and commits
// wait for the copy until setWaits(false).

import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { tail } from './exec.ts';
import type { Db, DbState } from './failover-engine.ts';
import { BRIDGE_PORT, DbError, docker, offline } from './failover-offline.ts';

export const ROLE = 'hangar_failover';
const LOG = 'hangar-bin';
/** Comes with a fresh copy: the place in the log it was made at. */
const FROM = 'hangar-copy-gtid';
const GTID = /^(\d+-\d+-\d+)(,\d+-\d+-\d+)*$/;

/** /etc/mysql/conf.d/hangar-failover.cnf on this server; `number` differs between the two. */
export const settings = (number: 1 | 2) => `# Written by Hangar while failover protects this service.
[mariadbd]
server-id = ${number}
log-bin = ${LOG}
relay-log = hangar-relay
log-slave-updates = 1
binlog-format = ROW
gtid-strict-mode = 1
# On disk before anything is confirmed.
sync-binlog = 1
sync-relay-log = 1
innodb-flush-log-at-trx-commit = 1
# What is kept for a copy that is away. Past it the copy is made anew.
max-binlog-total-size = 4G
slave-connections-needed-for-purge = 0
slave-net-timeout = 10
# Closed until the guard opens it.
read-only = 1
rpl-semi-sync-master-enabled = 1
rpl-semi-sync-master-timeout = 4294967295
rpl-semi-sync-master-wait-point = AFTER_SYNC
rpl-semi-sync-slave-enabled = 1
# A copy would wait for a copy of its own: attach() starts it.
skip-slave-start = 1
`;

const quote = (s: string) => `'${s.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`;

/** As root over the container's own socket. */
export async function sql(db: Db, statements: string | string[], timeoutMs = 15_000, names = false): Promise<string> {
  const text = Array.isArray(statements) ? statements.join('\n') : statements;
  const script = 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb --user=root --batch --connect-timeout=5 "$@"';
  const r = await docker(['exec', '-i', db.container, 'sh', '-c', script, 'sh', ...(names ? [] : ['-N'])], {
    input: `${text}\n`,
    timeoutMs,
  });
  if (r.code !== 0)
    // Never the statement itself, which it repeats: a password may be in it.
    throw new DbError(/^ERROR .*/m.exec(r.stderr)?.[0] ?? 'the database does not answer');
  return r.stdout.trim();
}

export function parseState(text: string): DbState {
  const f = new Map<string, string>();
  for (const line of text.split('\n')) {
    // "name<tab>value", and "  Name: value" of SHOW SLAVE STATUS.
    const m = /^([a-z_]+)\t(.*)$/i.exec(line) ?? /^ *([A-Za-z_]+): ?(.*)$/.exec(line);
    if (m) f.set(m[1].toLowerCase(), m[2].trim());
  }
  const recovery = f.has('slave_io_running');
  const pid = Number(f.get('sender')) || 0;
  const wrong = Number(f.get('last_io_errno')) || Number(f.get('last_sql_errno')) || 0;
  return {
    recovery,
    waits: f.get('waits') === '1',
    at: f.get('at') ?? '',
    copy: pid
      ? {
          pid,
          near: null,
          sync: f.get('rpl_semi_sync_master_status') === 'ON' && Number(f.get('rpl_semi_sync_master_clients')) > 0,
          has: null,
        }
      : null,
    lost: false,
    receiving:
      recovery && f.get('waits') !== '1' && f.get('slave_io_running') === 'Yes' && f.get('slave_sql_running') === 'Yes',
    // 1236: the other one does not have what comes next, or this one has what
    // the other one never had. An SQL error: the data is not the same.
    broken: recovery && (wrong === 1236 || Number(f.get('last_sql_errno')) > 0),
    closed: !recovery && f.get('closed') === '1',
    prepared: f.get('log_bin') === '1' && f.get('strict') === '1',
  };
}

export const state = async (db: Db): Promise<DbState> =>
  parseState(
    await sql(
      db,
      [
        `SELECT 'waits', @@rpl_semi_sync_master_enabled; SELECT 'log_bin', @@log_bin; SELECT 'strict', @@gtid_strict_mode;`,
        `SELECT 'at', @@gtid_binlog_pos; SELECT 'closed', @@read_only;`,
        `SHOW STATUS LIKE 'Rpl_semi_sync_master_%';`,
        `SELECT 'sender', MAX(ID) FROM information_schema.PROCESSLIST WHERE COMMAND LIKE 'Binlog Dump%' AND USER = '${ROLE}';`,
        `SHOW SLAVE STATUS\\G`,
      ],
      15_000,
      true,
    ),
  );

/** The account the copy comes with. Repeatable; written before the settings close the database. */
export const prepare = (db: Db, password: string) =>
  sql(db, [
    `CREATE USER IF NOT EXISTS ${ROLE}@'%';`,
    `ALTER USER ${ROLE}@'%' IDENTIFIED BY ${quote(password)};`,
    `GRANT REPLICATION SLAVE ON *.* TO ${ROLE}@'%';`,
  ]);

/** Undoes prepare(). Its settings go with the next start. */
export async function unprepare(db: Db) {
  await setWaits(db, false);
  await open(db);
  await sql(db, [`DROP USER IF EXISTS ${ROLE}@'%';`, `KILL USER ${ROLE};`]);
  // Its log is not needed any more, and nothing would limit it.
  await sql(db, 'RESET MASTER;', 60_000);
}

export const setWaits = (db: Db, on: boolean) => sql(db, `SET GLOBAL rpl_semi_sync_master_enabled = ${on ? 1 : 0};`);

export const open = (db: Db) => sql(db, 'SET GLOBAL read_only = 0;');

export const size = async (db: Db) =>
  Number(await sql(db, 'SELECT COALESCE(SUM(data_length + index_length), 0) FROM information_schema.tables;', 60_000));

/** A copy becomes the database: with all it has received, and it waits for nobody. Repeatable. */
export async function promote(db: Db) {
  if ((await state(db)).recovery) {
    await sql(db, 'STOP SLAVE IO_THREAD;', 60_000);
    // It applies what it has. Confirmed writes may be in there.
    for (const until = Date.now() + 10 * 60_000; ;) {
      const text = await sql(db, 'SHOW SLAVE STATUS\\G', 15_000, true);
      const field = (name: string) => new RegExp(`^ *${name}: ?(.*)$`, 'm').exec(text)?.[1].trim() ?? '';
      if (Number(field('Last_SQL_Errno'))) throw new DbError(field('Last_SQL_Error'));
      if (field('Slave_SQL_Running') !== 'Yes') await sql(db, 'START SLAVE SQL_THREAD;');
      else if (/has read all relay log/i.test(field('Slave_SQL_Running_State'))) break;
      if (Date.now() > until) throw new DbError('it did not get through its log in time');
      await new Promise((ok) => setTimeout(ok, 200));
    }
    await sql(db, ['STOP SLAVE;', 'RESET SLAVE ALL;'], 60_000);
  }
  await setWaits(db, false);
  await open(db);
}

// ---------------- a fresh copy ----------------

// The health check's own account is in a hidden file, which the copy tool
// leaves out. The container would never be healthy without it.
const DUMP = `set -e
D=$(mktemp -d); trap 'rm -rf "$D"' EXIT
export MYSQL_PWD="$MARIADB_ROOT_PASSWORD"
mariadb-backup --backup --stream=mbstream --user=root --target-dir="$D" 2>"$D/err" || { tail -n 3 "$D/err" >&2; exit 1; }
cd "$D"
if [ -f "$DATA/.my-healthcheck.cnf" ]; then
  cp "$DATA/.my-healthcheck.cnf" hangar-healthcheck.cnf
  mbstream -c hangar-healthcheck.cnf
fi`;

export async function dump(db: Db, out: Writable) {
  const child = spawn('docker', ['exec', '-u', 'root', '-e', `DATA=${db.dataDir}`, db.container, 'sh', '-c', DUMP], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (d) => (err = `${err}${d}`.slice(-2_000)));
  out.once('close', () => child.kill());
  const ended = new Promise<number>((ok) => child.on('error', () => ok(-1)).on('close', (c) => ok(c ?? -1)));
  await pipeline(
    child.stdout,
    async function* (chunks) {
      yield* chunks;
      // Ends only if it is whole; otherwise the connection breaks off.
      if ((await ended) !== 0) throw new DbError(tail(err || 'the copy failed', 3));
    },
    out,
  );
}

/** Whatever is in this data directory is gone: only for a copy, or what was left behind. */
export async function copy(db: Db, _password: string, from: () => Promise<Readable>) {
  await offline(db, 'find "$DATA" -mindepth 1 -delete', { user: 'root', ms: 10 * 60_000 });
  await offline(
    db,
    `cd "$DATA"
     mbstream -x
     mariadb-backup --prepare --target-dir=. 2>/tmp/err || { tail -n 3 /tmp/err >&2; exit 1; }
     awk '{print $3}' mariadb_backup_binlog_info > ${FROM}
     [ ! -f hangar-healthcheck.cnf ] || mv hangar-healthcheck.cnf .my-healthcheck.cnf
     rm -f mariadb_backup_* xtrabackup_* backup-my.cnf
     chown -R mysql:mysql .
     sync`,
    { user: 'root', input: await from(), ms: 12 * 3600_000 },
  );
}

/**
 * It joins as it is. If it has what the other one never got, that shows as
 * `broken`, and it is copied anew.
 */
export const follow = async () => {};
export const rewind = follow;

export async function attach(db: Db, password: string) {
  await setWaits(db, false);
  if ((await state(db)).recovery) return void (await sql(db, 'START SLAVE;', 60_000));
  const read = await docker(['exec', db.container, 'sh', '-c', `cat ${db.dataDir}/${FROM} 2>/dev/null || true`]);
  // A copy has no log of its own yet; anything else goes on from where it was.
  const at = read.stdout.trim() || (await sql(db, 'SELECT @@gtid_binlog_pos;'));
  if (at && !GTID.test(at)) throw new DbError('its place in the log is unknown');
  await sql(
    db,
    [
      'SET GLOBAL read_only = 1;',
      'SET GLOBAL rpl_semi_sync_slave_enabled = 1;',
      `SET GLOBAL gtid_slave_pos = '${at}';`,
      `CHANGE MASTER TO MASTER_HOST = '127.0.0.1', MASTER_PORT = ${BRIDGE_PORT}, MASTER_USER = '${ROLE}',
         MASTER_PASSWORD = ${quote(password)}, MASTER_USE_GTID = slave_pos, MASTER_CONNECT_RETRY = 2,
         MASTER_HEARTBEAT_PERIOD = 2;`,
      'START SLAVE;',
    ],
    60_000,
  );
  await docker(['exec', db.container, 'rm', '-f', `${db.dataDir}/${FROM}`]);
}

// ---------------- a planned switch ----------------

/** The file MariaDB leaves when it is shut down, and removes when it starts: the last of each kind counts. */
export function parseEnd(text: string): string {
  const last = new Map<string, string>();
  for (const l of text.split('\n').map((x) => x.trim())) if (/^\d+-\d+-\d+$/.test(l)) last.set(l.split('-')[0], l);
  return [...last.values()].join(',');
}

export async function endOf(db: Db): Promise<{ clean: boolean; at: string }> {
  const out = await offline(db, `[ ! -f "$DATA/${LOG}.state" ] || { echo clean; cat "$DATA/${LOG}.state"; }`, {
    user: 'root',
    ms: 60_000,
  });
  return { clean: out.startsWith('clean'), at: parseEnd(out) };
}

/** Whether `mine` is as far as `end` in every domain. In strict mode the number only grows. */
export function reaches(mine: string, end: string) {
  const at = new Map(mine.split(',').map((x) => [x.split('-')[0], Number(x.split('-')[2])]));
  return end.split(',').every((x) => (at.get(x.split('-')[0]) ?? -1) >= Number(x.split('-')[2]));
}

/** A copy: whether it has applied everything up to there. */
export async function hasAll(db: Db, end: string): Promise<boolean> {
  if (!end) return true; // nothing was ever written
  if (!GTID.test(end)) throw new DbError('invalid position');
  return reaches(await sql(db, 'SELECT @@gtid_slave_pos;'), end);
}
