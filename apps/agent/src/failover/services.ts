// A service that failover protects, as the core asks for it: made fit for a
// live copy where it runs, and its copy's containers on the other server.
// The copying itself is the guard's work: failover/data.ts for a database,
// failover/files.ts for files.
//
// For the guard a service has up to two parts: its database `svc-<slug>`,
// and what visitors come to, the app `svc.<slug>` (a dot, so that no app of
// the user can have that name) with its files.
//
// Both servers pin the exact images: a copy made by another build may sort
// text differently, and its indexes would be wrong without any error.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { run, tail, withLock } from '../lib/exec.ts';
import { engineOf, unbridge, type Db } from './engine.ts';
import { guardCall, isServiceCopy, serviceDb, serviceKey, store } from './local.ts';
import * as maria from './maria.ts';
import * as pg from './pg.ts';
import type { Folder } from './store.ts';
import { volumePath, volumesBytes } from './volumes.ts';
import { parseEnv } from '../supabase/project-env.ts';
import { AgentError, HANGAR_HOME } from '../supabase/projects.ts';
import { serviceDir } from '../services/services.ts';
import { withoutVpn } from '../vpn/networks.ts';

const OVERRIDE = 'compose.override.yml';
/** The settings of a MariaDB database that is copied. */
const SETTINGS = 'hangar-failover.cnf';
const FILE_RE = /^[A-Za-z0-9.][A-Za-z0-9._-]{0,80}$/;
export const DIGEST_RE = /^[a-z0-9][a-z0-9./:_-]*@sha256:[0-9a-f]{64}$/;
const UP = ['up', '-d', '--wait', '--wait-timeout', '600'];

type Parts = {
  /** `service`: its name in the compose file. */
  db?: { service: string; db: Omit<Db, 'id' | 'container'> };
  /** `rescue`: where new files are uploads (failover/files.ts). */
  web?: { service: string; volumes: { name: string; rescue?: string }[] };
};
const PG = '/var/lib/postgresql/data';
/** The templates that can be copied live. */
const KINDS: Record<string, (env: Map<string, string>) => Parts> = {
  postgres: (env) => ({
    db: {
      service: 'postgres',
      db: { user: env.get('POSTGRES_USER') ?? 'postgres', database: env.get('POSTGRES_DB') ?? 'postgres', dataDir: PG },
    },
  }),
  redis: () => ({ db: { service: 'redis', db: { kind: 'redis', user: '', database: '', dataDir: '/data' } } }),
  mariadb: () => ({
    db: { service: 'mariadb', db: { kind: 'mariadb', user: 'root', database: '', dataDir: '/var/lib/mysql' } },
  }),
  wordpress: () => ({
    db: { service: 'db', db: { kind: 'mariadb', user: 'root', database: '', dataDir: '/var/lib/mysql' } },
    web: { service: 'wordpress', volumes: [{ name: 'html', rescue: 'wp-content/uploads/' }] },
  }),
  umami: () => ({
    db: { service: 'db', db: { user: 'umami', database: 'umami', dataDir: PG } },
    web: { service: 'umami', volumes: [] },
  }),
  'uptime-kuma': () => ({ web: { service: 'kuma', volumes: [{ name: 'data' }] } }),
};

type Plan = {
  slug: string;
  dir: string;
  port: number;
  db?: Db & { service: string };
  web?: { container: string; service: string; volumes: { name: string; volume: string; rescue?: string }[] };
};

export function planOf(slug: string, envText: string): Plan {
  const env = parseEnv(envText);
  const template = env.get('HANGAR_TEMPLATE') ?? '';
  if (env.get('HANGAR_SLUG') !== slug || !Object.hasOwn(KINDS, template))
    throw new AgentError(400, `${template || slug} cannot be copied live`);
  const { db, web } = KINDS[template](env);
  // The main container has a name of its own, others the one Compose gives.
  const main = `hangar-svc-${slug}`;
  return {
    slug,
    dir: serviceDir(slug),
    port: Number(env.get('HANGAR_PORT')),
    ...(db
      ? {
          db: {
            ...db.db,
            id: serviceDb(slug),
            service: db.service,
            container: web ? `hangar_svc_${slug}-${db.service}-1` : main,
          },
        }
      : {}),
    ...(web
      ? {
          web: {
            container: main,
            service: web.service,
            volumes: web.volumes.map((v) => ({ ...v, volume: `hangar_svc_${slug}_${v.name}` })),
          },
        }
      : {}),
  };
}

async function describe(slug: string): Promise<Plan> {
  const file = path.join(serviceDir(slug), '.env');
  if (!existsSync(file)) throw new AgentError(404, `service ${slug} not found`);
  return planOf(slug, await fs.readFile(file, 'utf8'));
}

/** As the guard knows it. */
const record = ({ service: _, ...db }: NonNullable<Plan['db']>): Db => db;

const compose = (slug: string, args: string[], timeoutMs = 10 * 60_000) =>
  run('docker', ['compose', ...args], { cwd: serviceDir(slug), timeoutMs });

async function composeOk(slug: string, args: string[], timeoutMs?: number) {
  const r = await compose(slug, args, timeoutMs);
  if (r.code !== 0) throw new AgentError(500, `docker compose ${args[0]} failed: ${tail(r.stderr || r.stdout)}`);
}

type Images = Record<string, string | null>; // by its name in the compose file

/** What failover adds to the compose file: Docker never starts it by itself, and the way to the other server. */
export function overrideFile(p: Plan, images: Images) {
  const part = (service: string, volumes: string[]) =>
    `  ${service}:
${images[service] ? `    image: ${images[service]}\n` : ''}    restart: "no"
${volumes.length ? `    volumes:\n${volumes.map((v) => `      - ${JSON.stringify(v)}\n`).join('')}` : ''}`;
  const { db, web } = p;
  return `# Written by Hangar while failover protects this service.
services:
${web ? part(web.service, []) : ''}${
    db
      ? part(db.service, [
          `${HANGAR_HOME}/failover/pg/${db.id}:${pg.LINK}`,
          ...(db.kind === 'mariadb' ? [`./${SETTINGS}:/etc/mysql/conf.d/${SETTINGS}:ro`] : []),
        ])
      : ''
  }`;
}

async function writeOverride(p: Plan, images: Images) {
  const put = async (name: string, text: string, mode: number) => {
    const file = path.join(p.dir, name);
    await fs.writeFile(`${file}.tmp`, text, { mode });
    await fs.chmod(`${file}.tmp`, mode);
    await fs.rename(`${file}.tmp`, file);
  };
  if (p.db) store.socketDir(p.db.id);
  if (p.db?.kind === 'mariadb') {
    const c = store.config();
    if (!c) throw new AgentError(409, 'this server is not paired', 'FAILOVER_NOT_PAIRED');
    // Read by the database's own user.
    await put(SETTINGS, maria.settings(c.me < c.peer ? 1 : 2), 0o644);
  }
  await put(OVERRIDE, overrideFile(p, images), 0o600);
}

/** The very image a container runs, by its digest. */
export async function imageOf(container: string): Promise<string | null> {
  const id = await run('docker', ['inspect', '-f', '{{.Image}}', container], { timeoutMs: 20_000 });
  if (id.code !== 0) throw new AgentError(409, `${container} is missing`);
  const r = await run('docker', ['image', 'inspect', '-f', '{{json .RepoDigests}}', id.stdout.trim()], {
    timeoutMs: 20_000,
  });
  const digests = r.code === 0 ? (JSON.parse(r.stdout) as string[] | null) : null;
  return digests?.find((d) => DIGEST_RE.test(d)) ?? null;
}

const partsOf = (p: Plan) => [p.db, p.web].filter((x) => x !== undefined);
const imagesOf = async (p: Plan): Promise<Images> =>
  Object.fromEntries(await Promise.all(partsOf(p).map(async (x) => [x.service, await imageOf(x.container)])));

const isUp = async (container: string) =>
  (await run('docker', ['inspect', '-f', '{{.State.Running}}', container], { timeoutMs: 20_000 })).stdout.trim() ===
  'true';

async function saveWeb(p: Plan, spec?: string) {
  if (!p.web) return;
  const folders: Folder[] = await Promise.all(
    p.web.volumes.map(async ({ name, volume, rescue }) => ({
      id: name,
      path: await volumePath(volume),
      ...(rescue ? { rescue } : {}),
    })),
  );
  store.saveDesired(serviceKey(p.slug), {
    container: p.web.container,
    port: p.port,
    workers: [],
    stopped: false,
    deploy: 0,
    folders,
    ...(spec ? { spec } : {}),
  });
}

// ---------------- where it runs ----------------

/** Fit for a live copy. It is restarted once, for the settings and the way to the other server. */
export async function protectService(slug: string) {
  const c = store.config();
  if (!c) throw new AgentError(409, 'this server is not paired', 'FAILOVER_NOT_PAIRED');
  const p = await describe(slug);
  return withLock(`svc:${slug}`, async () => {
    if (isServiceCopy(slug)) throw new AgentError(409, `${slug} is a copy here`, 'FAILOVER_NOT_HERE');
    const images = await imagesOf(p);
    const db = p.db && record(p.db);
    if (db) {
      const password = pg.pgPassword(c.key, db.id);
      if (db.kind === 'mariadb') await openAgain(db).then(() => maria.prepare(db, password));
      else if (db.kind !== 'redis') await pg.prepare(db, password);
      // In this order: without a mode it would pass for a copy.
      store.saveMode(db.id, 'primary');
      store.saveDatabase(db.id, { pg: db });
    }
    await writeOverride(p, images);
    if (db) {
      await composeOk(slug, [...UP, p.db!.service], 15 * 60_000);
      if (!(await engineOf(db).state(db)).prepared) {
        await composeOk(slug, ['restart', p.db!.service]);
        await composeOk(slug, [...UP, p.db!.service], 15 * 60_000);
        if (!(await engineOf(db).state(db)).prepared)
          throw new AgentError(500, `${slug}: the settings did not take effect`);
      }
      // The guard does not know it yet.
      if (db.kind === 'mariadb') await openAgain(db);
    }
    if (p.web) await composeOk(slug, UP, 15 * 60_000);
    // It is used here: what it has and the other server does not is never thrown away.
    for (const v of p.web?.volumes ?? [])
      store.saveFiles(`${serviceKey(slug)}@${v.name}`, { epoch: 0, at: 0, owned: true });
    await saveWeb(p);
    return { ok: true };
  });
}

/** With the settings of an earlier time it starts closed. */
const openAgain = async (db: Db) => {
  await maria.setWaits(db, false);
  await maria.open(db);
};

/** An ordinary service again (its group is no longer in the list, failoverGroups). */
export async function unprotectService(slug: string) {
  const p = await describe(slug);
  return withLock(`svc:${slug}`, async () => {
    const key = serviceKey(slug);
    const db = p.db && record(p.db);
    if (!(db && store.database(db.id)) && !store.desired(key)) return { ok: true };
    const elsewhere = () => new AgentError(409, `${slug} is a copy here`, 'FAILOVER_NOT_HERE');
    // Only what is the service here: started alone, a copy would show old data.
    if (isServiceCopy(slug)) throw elsewhere();
    if (db) {
      if (!(await isUp(db.container))) await composeOk(slug, [...UP, p.db!.service], 15 * 60_000);
      if ((await engineOf(db).state(db)).recovery) throw elsewhere();
      if (db.kind === 'mariadb') await maria.unprepare(db);
      else if (db.kind !== 'redis') await pg.unprepare(db);
      await unbridge(db);
    }
    await fs.rm(path.join(p.dir, OVERRIDE), { force: true });
    await composeOk(slug, UP, 15 * 60_000);
    await fs.rm(path.join(p.dir, SETTINGS), { force: true });
    store.removeDesired(key);
    if (db) store.removeDatabase(db.id);
    return { ok: true };
  });
}

/** Everything the other server needs to make the same containers. */
export async function exportService(slug: string): Promise<CopyInput> {
  const p = await describe(slug);
  const files: Record<string, string> = {};
  for (const e of await fs.readdir(p.dir, { withFileTypes: true }))
    if (
      e.isFile() &&
      FILE_RE.test(e.name) &&
      ![OVERRIDE, SETTINGS].includes(e.name) &&
      !/^\.hangar-(receipt|origin)|\.tmp$/.test(e.name)
    )
      files[e.name] = await fs.readFile(path.join(p.dir, e.name), 'utf8');
  const size = p.db ? { postgres: pg.size, mariadb: maria.size, redis: async () => 0 }[p.db.kind ?? 'postgres'] : null;
  const bytes = (size ? await size(p.db!) : 0) + (await volumesBytes(p.web?.volumes.map((v) => v.volume) ?? []));
  return { files, images: await imagesOf(p), bytes };
}

// ---------------- its copy on the other server ----------------

type CopyInput = { files: Record<string, string>; images: Images; bytes: number };

/** Its containers, created but not started: the guard fills and starts them. Repeatable. */
export async function makeServiceCopy(slug: string, input: CopyInput) {
  const names = Object.keys(input.files ?? {});
  if (!names.includes('.env') || !names.includes('compose.yml')) throw new AgentError(400, 'invalid files');
  if (!names.every((n) => FILE_RE.test(n) && ![OVERRIDE, SETTINGS].includes(n) && typeof input.files[n] === 'string'))
    throw new AgentError(400, 'invalid files');
  const p = planOf(slug, input.files['.env']);
  const images = Object.fromEntries(partsOf(p).map((x) => [x.service, input.images?.[x.service] ?? null]));
  if (!Object.values(images).every((i) => i === null || DIGEST_RE.test(i))) throw new AgentError(400, 'invalid image');
  const key = serviceKey(slug);
  const db = p.db && record(p.db);
  return withLock(`svc:${slug}`, async () => {
    await notHere(slug);
    const cur = (db && store.database(db.id)) ?? store.desired(key);
    if (!cur && existsSync(p.dir)) throw new AgentError(409, `service ${slug} already exists here`);
    const spec = createHash('sha256')
      .update(JSON.stringify([input.files, images]))
      .digest('hex');
    const there = await Promise.all(
      partsOf(p).map((x) => run('docker', ['inspect', '-f', '{{.Id}}', x.container], { timeoutMs: 20_000 })),
    );
    if (cur?.spec === spec && there.every((r) => r.code === 0) && (!p.web || store.desired(key))) return { ok: true };
    if (!cur) await roomFor(Number(input.bytes) || 0);
    await fs.mkdir(p.dir, { recursive: true, mode: 0o700 });
    // On record before anything else: what is here is a copy, and may be removed as one.
    if (db) {
      store.saveDatabase(db.id, { pg: db });
      if (!cur) store.saveMode(db.id, 'empty');
    }
    for (const [name, text] of Object.entries(input.files))
      await fs.writeFile(path.join(p.dir, name), text, { mode: name.startsWith('.') ? 0o600 : 0o644 });
    await writeOverride(p, images);
    await composeOk(slug, ['pull', '--quiet'], 30 * 60_000);
    await notHere(slug); // that took a while
    await composeOk(slug, ['create'], 5 * 60_000);
    if (db) store.saveDatabase(db.id, { pg: db, spec });
    await saveWeb(p, spec);
    return { ok: true };
  });
}

export async function roomFor(bytes: number) {
  const s = await fs.statfs(HANGAR_HOME);
  const free = s.bavail * s.bsize;
  const needed = bytes * 1.2 + 2 * 1024 ** 3;
  if (free < needed)
    throw new AgentError(409, 'not enough free disk space for a copy of the data', 'FAILOVER_NO_ROOM', {
      needed: Math.ceil(needed / 1024 ** 3),
      free: Math.floor(free / 1024 ** 3),
    });
}

/** A copy is only changed while this server may not run what it is a copy of. */
export async function notHereIn(what: string, inGroup: (g: { dbs: string[]; apps: { slug: string }[] }) => boolean) {
  const group = store.config()?.groups.find(inGroup);
  if (!group) return;
  const { groups } = await guardCall<{ groups: { id: string; mayRun: boolean }[] }>('GET', '/status');
  if (groups.find((g) => g.id === group.id)?.mayRun)
    throw new AgentError(409, `${what} runs on this server`, 'FAILOVER_RUNS_HERE');
}
const inGroup = (slug: string) => (g: { dbs: string[]; apps: { slug: string }[] }) =>
  g.dbs.includes(serviceDb(slug)) || g.apps.some((a) => a.slug === serviceKey(slug));
const notHere = (slug: string) => notHereIn(slug, inGroup(slug));

/** The copy goes with its data; never the service itself. */
export async function removeServiceCopy(slug: string) {
  const dir = serviceDir(slug);
  return withLock(`svc:${slug}`, async () => {
    const key = serviceKey(slug);
    const known = store.database(serviceDb(slug));
    const web = store.desired(key);
    if (!known && !web) return { ok: true };
    const here = (why: string) => new AgentError(409, `${slug} ${why}`, 'FAILOVER_RUNS_HERE');
    if (
      (web?.container && (await isUp(web.container))) ||
      (known?.mode === 'primary' && (await isUp(known.pg.container)))
    )
      throw here('runs on this server');
    if (store.config()?.groups.some(inGroup(slug))) throw here('is still protected');
    if (known) {
      await unbridge(known.pg);
      await run('docker', ['rm', '-f', pg.helperName(known.pg.id)], { timeoutMs: 60_000 });
    }
    if (existsSync(path.join(dir, 'compose.yml')))
      await withoutVpn(`hangar-svc-${slug}`, () => composeOk(slug, ['down', '-v', '--remove-orphans']));
    await fs.rm(dir, { recursive: true, force: true });
    store.removeDesired(key);
    if (known) store.removeDatabase(known.pg.id);
    return { ok: true };
  });
}
