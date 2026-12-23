// What failover keeps on a server, under $HANGAR_HOME/failover (0700):
//
//   config.json          the pair, its key, where the records are, the groups.
//                        Written by the agent on the core's request.
//   desired/<app>.json   what should run of an app on this server when it may:
//                        written by the agent with every deploy, start, stop.
//   databases/<id>.json  a database of a group: written by the agent
//   modes/<id>.json      what it is on this server (failover/data.ts): written
//                        by the guard, and by the agent before it is in a group
//   files/<app>.json     how far its files on disk are the same here
//                        (failover/files.ts): written by the guard
//   kept/<app>-<n>/      files only this server had when it was lost, for 14 days
//   pg/<id>/             the socket its live copy reaches the other one through
//   state.json           the guard's own memory (failover/guard.ts Saved)
//   events.json          what happened, for the panel
//
// The guard needs nothing else to act: neither the core nor the agent has to
// be there when a server is lost.

import fs from 'node:fs';
import path from 'node:path';
import type { S3 } from '../backups/backup.ts';
import type { OwnBucket } from './place.ts';
import type { Saved } from './guard.ts';
import type { PgDb } from './pg.ts';

export type FailoverApp = {
  slug: string;
  ports: number[]; // the two it alternates between, the same on both servers
  health: string;
};
export type FailoverGroup = {
  id: string;
  home: string; // the server it belongs to
  data: boolean;
  apps: FailoverApp[];
  dbs: string[]; // ids of its databases, e.g. svc-cache
  domains: string[]; // the addresses that move along
};
export type FailoverConfig = {
  me: string;
  peer: string;
  key: string; // base64
  listen: { host: string; port: number };
  to: { host: string; port: number };
  // The bucket is fixed when the servers are paired: two guards that look at
  // different buckets would not see each other.
  s3: S3;
  own?: OwnBucket; // what an admin gave for it (failover/place.ts); none: the backup storage
  dns: { api: string; token: string; proxied: boolean } | null;
  ips: { v4: string | null; v6: string | null }; // this server's, for the addresses
  groups: FailoverGroup[];
  rev?: string; // of this list: the core sees whether it is the newest
};

export type Desired = {
  container: string | null; // null: a static site (files only)
  port: number | null;
  workers: string[];
  stopped: boolean; // by an admin
  deploy: number; // the version
  spec?: string; // of a copy: what its container was made with
  files?: boolean; // it keeps files on this server's disk (a Supabase project's Storage)
  folders?: Folder[];
};
/** A folder on this server whose files change in place. `rescue`: new files below it are uploads. */
export type Folder = {
  id: string;
  path: string;
  rescue?: string;
  skip?: string[]; // names right below it that stay on their own server
  every?: number; // how often it is compared, in ms
  inside?: true; // no volume of an app: what is being copied may lie in it
};
/**
 * `at`: everything the other server had at that moment (its clock) is here.
 * `owned`: it was used here, and may have what the other one never got.
 */
export type FilesState = { epoch: number; at: number; rescue?: boolean; owned?: boolean };

export type DbMode = 'primary' | 'handed' | 'standby' | 'empty';
export type Database = { pg: PgDb; spec?: string; mode: DbMode };
const DB_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;

export type FailoverEvent = { id: number; at: string; type: string; groups: string[]; detail?: string };

export function failoverStore(home: string, boot = bootId) {
  const dir = path.join(home, 'failover');
  const file = (name: string) => path.join(dir, name);
  const read = <T>(name: string): T | null => {
    try {
      return JSON.parse(fs.readFileSync(file(name), 'utf8')) as T;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  };
  // On disk when it returns, whole or not at all.
  const write = (name: string, value: unknown) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true, mode: 0o700 });
    const tmp = `${file(name)}.tmp-${process.pid}`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeSync(fd, `${JSON.stringify(value)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file(name));
  };
  const remove = (name: string) => fs.rmSync(file(name), { force: true });
  const desiredFile = (slug: string) => `desired/${slug}.json`;
  const databaseFile = (id: string) => {
    if (!DB_RE.test(id)) throw new Error('invalid database');
    return `databases/${id}.json`;
  };
  return {
    dir,
    config: () => {
      const c = read<FailoverConfig>('config.json');
      // Written before databases could be protected.
      return c && { ...c, groups: c.groups.map((g) => ({ ...g, dbs: g.dbs ?? [] })) };
    },
    saveConfig: (c: FailoverConfig) => write('config.json', c),
    desired: (slug: string) => read<Desired>(desiredFile(slug)),
    saveDesired: (slug: string, d: Desired) => write(desiredFile(slug), d),
    removeDesired(slug: string) {
      remove(desiredFile(slug));
      for (const f of fs.existsSync(file('files')) ? fs.readdirSync(file('files')) : [])
        if (f === `${slug}.json` || f.startsWith(`${slug}@`)) remove(`files/${f}`);
    },
    files: (slug: string) => read<FilesState>(`files/${slug}.json`),
    saveFiles: (slug: string, s: FilesState) => write(`files/${slug}.json`, s),
    database(id: string): Database | null {
      const d = read<Omit<Database, 'mode'>>(databaseFile(id));
      return d && { ...d, mode: read<{ mode: DbMode }>(`modes/${id}.json`)?.mode ?? 'empty' };
    },
    saveDatabase: (id: string, d: Omit<Database, 'mode'>) => write(databaseFile(id), { pg: d.pg, spec: d.spec }),
    saveMode(id: string, mode: DbMode) {
      databaseFile(id);
      write(`modes/${id}.json`, { mode });
    },
    removeDatabase(id: string) {
      remove(databaseFile(id));
      remove(`modes/${id}.json`);
      fs.rmSync(file(`pg/${id}`), { recursive: true, force: true });
    },
    /** Mounted into the database's container, whose user only has to pass through. */
    socketDir(id: string) {
      databaseFile(id);
      const at = file(`pg/${id}`);
      fs.mkdirSync(at, { recursive: true, mode: 0o755 });
      fs.chmodSync(at, 0o755);
      return at;
    },
    /** `ok` is a time since boot: it means nothing after a reboot. */
    state(): Saved {
      const s = read<Saved & { boot?: string }>('state.json');
      if (!s) return {};
      const { boot: from, ok, ...rest } = s;
      return from === boot() && ok !== undefined ? { ...rest, ok } : rest;
    },
    saveState: (s: Saved) => write('state.json', { ...s, boot: boot() }),
    events: () => read<FailoverEvent[]>('events.json') ?? [],
    addEvent(e: Omit<FailoverEvent, 'id' | 'at'>) {
      const all = read<FailoverEvent[]>('events.json') ?? [];
      const next = { ...e, id: (all.at(-1)?.id ?? 0) + 1, at: new Date().toISOString() };
      write('events.json', [...all, next].slice(-200));
      return next;
    },
    /** Everything of this pair; the next pair starts empty. */
    clear: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}
export type FailoverStore = ReturnType<typeof failoverStore>;

export function bootId() {
  try {
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return 'unknown';
  }
}

/**
 * Milliseconds since boot, suspend included. A machine that was frozen or
 * suspended has to notice on waking up that its time is over; Node's own
 * monotonic clock stands still meanwhile.
 */
export function sinceBoot() {
  try {
    return Math.round(Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * 1000);
  } catch {
    return Math.round(performance.now()); // not Linux: development only
  }
}
