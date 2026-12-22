// The live copy of a Redis database on the other server (failover): Redis'
// own replication. It confirms a write before the copy has it, so after a
// crash the last moment can be missing; a planned switch loses nothing:
// Redis waits for its copy when it is shut down.
//
// Redis is told everything while it runs. After a restart it is an ordinary
// database again until the guard says what it is (failover-data.ts).

import { tail } from './exec.ts';
import type { Db, DbState } from './failover-engine.ts';
import { BRIDGE_PORT, DbError, docker, offline } from './failover-offline.ts';

/** Further behind than this, a copy counts as not complete. */
const NEAR_BYTES = 1024 * 1024;

/** Commands, one per line. A password goes in here and never on a command line. */
async function cli(db: Db, commands: string[], timeoutMs = 15_000) {
  const r = await docker(['exec', '-i', db.container, 'redis-cli'], { input: `${commands.join('\n')}\n`, timeoutMs });
  const out = r.stdout.replaceAll('\r', '').trim();
  const wrong = /^(ERR|NOAUTH|WRONGPASS|LOADING|MISCONF|NOPERM|\(error\)) .*/m.exec(out)?.[0];
  if (r.code !== 0 || wrong) throw new DbError(wrong ?? tail(r.stderr || 'the database does not answer', 3));
  return out;
}

export function parseInfo(text: string): DbState {
  const f = new Map(
    text.split('\n').flatMap((l) => {
      const at = l.indexOf(':');
      return at > 0 ? [[l.slice(0, at), l.slice(at + 1).trim()] as const] : [];
    }),
  );
  const recovery = f.get('role') === 'slave';
  const at = `${f.get('master_replid')}:${recovery ? f.get('slave_repl_offset') : f.get('master_repl_offset')}`;
  const one = new Map((f.get('slave0') ?? '').split(',').map((x) => x.split('=') as [string, string]));
  const online = one.get('state') === 'online';
  const near = online && Number(f.get('master_repl_offset')) - Number(one.get('offset')) < NEAR_BYTES;
  const joining = f.get('master_sync_in_progress') === '1';
  return {
    recovery,
    waits: false,
    at,
    copy: !recovery && one.size > 1 ? { pid: 1, near, sync: false, has: near } : null,
    lost: false,
    receiving: recovery && f.get('master_link_status') === 'up' && !joining,
    joining: recovery && joining,
    prepared: true,
  };
}

export const state = async (db: Db): Promise<DbState> => parseInfo(await cli(db, ['INFO replication']));

export const size = async (db: Db) => Number(/^used_memory:(\d+)/m.exec(await cli(db, ['INFO memory']))?.[1] ?? 0);

/** What it had is replaced by what the other one has. */
export async function attach(db: Db) {
  if ((await state(db)).recovery) return; // it keeps trying by itself
  const password = await docker(['exec', db.container, 'printenv', 'REDIS_PASSWORD']);
  if (password.code !== 0) throw new DbError('its password is missing');
  await cli(db, [`CONFIG SET masterauth ${password.stdout.trim()}`, ...KEEP, `REPLICAOF 127.0.0.1 ${BRIDGE_PORT}`]);
}

/** Silence is noticed soon, on both sides, and a copy that asks does not wait for others. */
const KEEP = [
  'CONFIG SET repl-timeout 15',
  'CONFIG SET repl-ping-replica-period 3',
  'CONFIG SET repl-diskless-sync-delay 0',
];
export const open = (db: Db) => cli(db, KEEP);

/** Repeatable. */
export const promote = (db: Db) => cli(db, ['REPLICAOF NO ONE', ...KEEP]);

/**
 * Where it ended. Redis writes a snapshot when it is shut down, with its
 * place in the log, and ends with 0 only if that worked.
 */
export async function endOf(db: Db): Promise<{ clean: boolean; at: string }> {
  const r = await docker(['inspect', '-f', '{{.State.ExitCode}}', db.container]);
  if (r.stdout.trim() !== '0') return { clean: false, at: '' };
  const out = await offline(db, 'redis-check-rdb "$DATA/dump.rdb"', { user: 'root', ms: 10 * 60_000 });
  const field = (name: string) => new RegExp(`AUX FIELD ${name} = '([^']*)'`).exec(out)?.[1] ?? '';
  return { clean: !!field('repl-id'), at: `${field('repl-id')}:${field('repl-offset')}` };
}

/** A copy: whether it has everything up to where the other one ended. */
export async function hasAll(db: Db, end: string) {
  const [id, offset] = end.split(':');
  const [mine, at] = (await state(db)).at.split(':');
  return !!id && id === mine && Number(at) >= Number(offset);
}
