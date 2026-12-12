// Host ports handed out and not yet saved in a registry row. Projects, apps
// and services keep their ports in three tables, and the agent's "is it
// free?" is asked between choosing a port and saving it, so two creations
// at the same time (the core and a `./hangar` CLI process too) could both
// get the same port. A port is reserved in the registry first: the table's
// primary key lets exactly one caller hold it, across processes. A
// reservation lapses after RESERVE_MS (longer than any operation that saves
// a port at its end, e.g. a move's restore), or earlier once the port is in
// a registry row (which then keeps it taken).
//
// No imports of the live database: the functions take it (tests).

import type { DatabaseSync } from 'node:sqlite';

export const RESERVE_MS = 24 * 3600_000;

const IN_ROWS = `SELECT gw_port FROM projects UNION SELECT port_a FROM apps UNION SELECT port_b FROM apps UNION SELECT port FROM services`;

/** Ports saved in a registry row. */
export function portsInRows(db: DatabaseSync): Set<number> {
  return new Set(
    (db.prepare(IN_ROWS).all() as Record<string, number | null>[]).map((r) => Number(Object.values(r)[0])),
  );
}

/**
 * Takes the port for the caller: true when nobody else holds it (an expired
 * reservation counts as free) and no registry row has it. One statement, so
 * two processes cannot both win.
 */
export function reservePort(db: DatabaseSync, port: number, now = Date.now()): boolean {
  // One transaction: a move that takes a port out of a row and holds it
  // (holdPorts, in its own transaction) comes before or after, never between.
  const own = !db.isTransaction;
  if (own) db.exec('BEGIN IMMEDIATE');
  try {
    const won =
      Number(
        db
          .prepare(
            `INSERT INTO port_reservations (port, until) VALUES (?, ?)
             ON CONFLICT(port) DO UPDATE SET until = excluded.until WHERE port_reservations.until <= ?`,
          )
          .run(port, now + RESERVE_MS, now).changes,
      ) === 1;
    // Saved meanwhile by someone whose reservation already went: not free.
    const free = won && !portsInRows(db).has(port);
    if (won && !free) releasePort(db, port);
    if (own) db.exec('COMMIT');
    return free;
  } catch (e) {
    if (own) db.exec('ROLLBACK');
    throw e;
  }
}

// Held without end: until released (pruneReservations keeps it).
export const HELD = Number.MAX_SAFE_INTEGER;

/**
 * Keeps ports taken for a copy that no registry row shows: a move's kept
 * original on its old server (its row now has the new server's ports), or
 * the copy left on the target after "start the original again". Nothing
 * else can reserve them until releasePorts. Run it in the same transaction
 * that takes the ports out of the row.
 */
export function holdPorts(db: DatabaseSync, ports: (number | null | undefined)[]) {
  for (const p of ports)
    if (Number.isInteger(p))
      db.prepare(
        'INSERT INTO port_reservations (port, until) VALUES (?, ?) ON CONFLICT(port) DO UPDATE SET until = excluded.until',
      ).run(p as number, HELD);
}

export function releasePorts(db: DatabaseSync, ports: (number | null | undefined)[]) {
  for (const p of ports) if (Number.isInteger(p)) releasePort(db, p as number);
}

export function releasePort(db: DatabaseSync, port: number) {
  db.prepare('DELETE FROM port_reservations WHERE port = ?').run(port);
}

/** Drops lapsed reservations and those whose port a registry row now holds. */
export function pruneReservations(db: DatabaseSync, now = Date.now()) {
  db.prepare(`DELETE FROM port_reservations WHERE until <= ? OR port IN (${IN_ROWS})`).run(now);
}
