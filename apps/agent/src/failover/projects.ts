// A Supabase project that failover protects. For the guard it is an app and
// a database like any other: its containers are the app `sb.<slug>` (a dot,
// so that no app of the user can have that name), its database is
// `sb-<slug>`, copied live like that of a service (failover/services.ts).
//
// The other server has everything else ready: the project's folder without
// its data, the folder with the key Vault's secrets are read with, and its
// containers, created but not started.
//
// Its Storage files have to be in a bucket: on this server's disk they would
// be missing on the other one.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { run, tail, withLock } from '../lib/exec.ts';
import { dockerApi } from './docker.ts';
import { isProjectCopy, projectBoxes, projectFiles, projectKey, store } from './local.ts';
import * as pg from './pg.ts';
import { DIGEST_RE, imageOf, notHereIn, roomFor } from './services.ts';
import { COMPOSE_FILES, parseEnv, patchEnv } from '../supabase/project-env.ts';
import { log } from '../lib/log.ts';
import { AgentError, HANGAR_HOME, projectDir } from '../supabase/projects.ts';
import { archiveOf, joinArchive, shipAside, type Archive } from '../backups/pitr.ts';
import { bucketOf } from '../supabase/storage-bucket.ts';
import { withoutVpn } from '../vpn/networks.ts';

export const projectDb = (slug: string) => `sb-${slug}`;
const notHere = (id: string) => notHereIn(id, (g) => g.dbs.includes(id));
const LAYER = 'hangar.failover.yml';
/** Never copied: the data itself, and what belongs to one server only. */
const LEFT_OUT = [
  'volumes/db/data',
  'volumes/storage',
  '.hangar/fn-work',
  '.hangar/pitr.json', // (pitrOf)
  '.hangar/pitr-wal',
  '.hangar-receipt',
  '.hangar-origin',
  LAYER,
];
const MAX_FILES = 64 * 1024 * 1024;

const compose = (slug: string, args: string[], timeoutMs = 10 * 60_000) =>
  run('docker', ['compose', ...args], { cwd: projectDir(slug), timeoutMs });

async function composeOk(slug: string, args: string[], timeoutMs?: number) {
  const r = await compose(slug, args, timeoutMs);
  if (r.code !== 0) throw new AgentError(500, `docker compose ${args[0]} failed: ${tail(r.stderr || r.stdout)}`);
  return r.stdout;
}

export const databaseOf = (slug: string): pg.PgDb => ({
  id: projectDb(slug),
  container: `hangar-${slug}-db-1`,
  user: 'supabase_admin',
  database: 'postgres',
  dataDir: '/var/lib/postgresql/data',
  config: '/etc/postgresql/postgresql.conf',
  keys: '/etc/postgresql-custom',
  archive: projectDir(slug),
});

async function envOf(slug: string) {
  const text = await fs.readFile(path.join(projectDir(slug), '.env'), 'utf8').catch(() => {
    throw new AgentError(404, `project ${slug} not found`);
  });
  return { text, env: parseEnv(text) };
}

async function writeEnv(slug: string, values: Record<string, string>) {
  const file = path.join(projectDir(slug), '.env');
  const { text } = await envOf(slug);
  await fs.writeFile(`${file}.tmp`, patchEnv(text, values), { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
}

/** What failover adds: Docker never starts anything by itself, and the way to the other server. */
export const layerFile = (services: string[], id: string, image: string | null) =>
  `# Written by Hangar while failover protects this project.
services:
${services
  .map((name) => {
    const db = name === 'db';
    return `  ${name}:
${db && image ? `    image: ${image}\n` : ''}    restart: "no"
${db ? `    volumes:\n      - ${JSON.stringify(`${HANGAR_HOME}/failover/pg/${id}:${pg.LINK}`)}\n` : ''}`;
  })
  .join('')}`;

async function writeLayer(slug: string, image: string | null) {
  const id = projectDb(slug);
  store.socketDir(id);
  // Without the layer: it may name a service that is no longer there.
  await writeEnv(slug, { COMPOSE_FILE: COMPOSE_FILES });
  const services = (await composeOk(slug, ['--profile', '*', 'config', '--services'], 60_000))
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
  const file = path.join(projectDir(slug), LAYER);
  await fs.writeFile(`${file}.tmp`, layerFile(services, id, image), { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
  await writeEnv(slug, { COMPOSE_FILE: `${COMPOSE_FILES}:${LAYER}` });
}

const UP = ['up', '-d', '--wait', '--wait-timeout', '600'];

// ---------------- where it runs ----------------

/** Fit for failover. Its containers are made anew once. */
export async function protectProject(slug: string) {
  const c = store.config();
  if (!c) throw new AgentError(409, 'this server is not paired', 'FAILOVER_NOT_PAIRED');
  const db = databaseOf(slug);
  return withLock(slug, async () => {
    const { env } = await envOf(slug);
    await archiveOf(slug);
    if (isProjectCopy(slug)) throw new AgentError(409, `${slug} is a copy here`, 'FAILOVER_NOT_HERE');
    await fs.mkdir(projectFiles(slug), { recursive: true }); // the guard reads it
    const image = await imageOf(db.container);
    await pg.prepare(db, pg.pgPassword(c.key, db.id));
    // In this order: without a mode it would pass for a copy.
    store.saveMode(db.id, 'primary');
    store.saveDatabase(db.id, { pg: db });
    await writeLayer(slug, image);
    await composeOk(slug, UP, 15 * 60_000);
    if (!(await pg.state(db)).prepared) {
      await composeOk(slug, ['restart', 'db']);
      await composeOk(slug, UP, 15 * 60_000);
      if (!(await pg.state(db)).prepared) throw new AgentError(500, `${slug}: the settings did not take effect`);
    }
    store.saveDesired(projectKey(slug), await desiredNow(slug, env));
    return { ok: true };
  });
}

async function desiredNow(slug: string, env: Map<string, string>) {
  const { gateway, others } = await projectBoxes(slug);
  if (!gateway) throw new AgentError(409, `${slug} has no gateway`);
  const port = Number(env.get('HANGAR_GW_PORT'));
  return { container: gateway, port, workers: others, stopped: false, deploy: 0, files: !bucketOf(env) };
}

/** An ordinary project again (its group is no longer in the list, failoverGroups). */
export async function unprotectProject(slug: string) {
  const db = databaseOf(slug);
  return withLock(slug, async () => {
    const known = store.database(db.id);
    if (!known) return { ok: true };
    const elsewhere = () => new AgentError(409, `${slug} is a copy here`, 'FAILOVER_NOT_HERE');
    // Only what is the database here: started alone, a copy would show old data.
    if (known.mode !== 'primary') throw elsewhere();
    if (!(await dockerApi().list([], [db.container])).some((b) => b.running)) await composeOk(slug, [...UP, 'db']);
    if ((await pg.state(db)).recovery) throw elsewhere();
    await pg.unprepare(db);
    await writeEnv(slug, { COMPOSE_FILE: COMPOSE_FILES });
    await fs.rm(path.join(projectDir(slug), LAYER), { force: true });
    await composeOk(slug, UP, 15 * 60_000);
    store.removeDesired(projectKey(slug));
    store.removeDatabase(db.id);
    return { ok: true };
  });
}

/**
 * Changes with everything exportProject() gives except the data: the copy is
 * made anew then. The same on both servers, so a switch changes nothing.
 */
export async function projectCopyVersion(slug: string) {
  const { env } = await envOf(slug);
  env.delete('COMPOSE_FILE');
  const dir = projectDir(slug);
  const pitr = await archiveOf(slug);
  const hash = createHash('sha256').update(JSON.stringify([[...env].sort(), pitr?.generation ?? null]));
  const walk = async (at: string): Promise<void> => {
    const all = await fs.readdir(path.join(dir, at), { withFileTypes: true });
    for (const e of all.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const rel = path.join(at, e.name);
      if (LEFT_OUT.includes(rel) || rel === '.env' || e.name.includes('.tmp')) continue;
      if (e.isDirectory()) await walk(rel);
      else if (e.isFile()) {
        const s = await fs.stat(path.join(dir, rel));
        hash.update(JSON.stringify([rel, s.size, Math.floor(s.mtimeMs / 1000)]));
      }
    }
  };
  await walk('');
  return { version: hash.digest('hex').slice(0, 24) };
}

type CopyInput = {
  files: string;
  keys: string;
  keysId: string;
  image: string | null;
  bytes: number;
  /** Point-in-time recovery is on: the archive both servers write to, one after the other. */
  pitr: Archive | null;
};

/** Through a file: in a pipe nobody would notice that tar failed. */
const packing = (tar: string) =>
  `f=$(mktemp) && ${tar} -czf "$f" . && base64 "$f" | tr -d "\\n"; r=$?; rm -f "$f"; exit $r`;

/** What is in the folder, however it was packed: the copy's database is only restarted for other keys. */
async function keysId(db: pg.PgDb) {
  const r = await run(
    'docker',
    ['exec', '-u', 'root', db.container, 'sh', '-c', 'cd "$0" && find . -type f -exec sha256sum {} +', db.keys!],
    { timeoutMs: 60_000 },
  );
  if (r.code !== 0) throw new AgentError(500, `the project's keys could not be read: ${tail(r.stderr)}`);
  return createHash('sha256').update(r.stdout.split('\n').sort().join('\n')).digest('hex');
}

/** Everything the other server needs to make the same containers. */
export async function exportProject(slug: string): Promise<CopyInput> {
  const db = databaseOf(slug);
  return withLock(slug, async () => {
    const pitr = await archiveOf(slug);
    const packed = await run('sh', ['-c', packing('tar "$@"'), 'sh', ...LEFT_OUT.map((x) => `--exclude=./${x}`)], {
      cwd: projectDir(slug),
      timeoutMs: 5 * 60_000,
      maxOutput: MAX_FILES,
    });
    if (packed.code !== 0 || packed.truncated || !packed.stdout)
      throw new AgentError(500, `the project's files could not be packed: ${tail(packed.stderr)}`);
    const keys = await run(
      'docker',
      ['exec', '-u', 'root', db.container, 'sh', '-c', packing('tar -C "$0"'), db.keys!],
      { timeoutMs: 60_000 },
    );
    if (keys.code !== 0 || !keys.stdout)
      throw new AgentError(500, `the project's keys could not be read: ${tail(keys.stderr)}`);
    const id = await keysId(db);
    // For the day this server has the copy: it has these keys already.
    const known = store.database(db.id);
    if (known) store.saveDatabase(db.id, { pg: known.pg, spec: id });
    const du = await run('du', ['-sk', projectFiles(slug)], { timeoutMs: 5 * 60_000 });
    const bytes = (await pg.size(db)) + (Number(du.stdout.split(/\s/)[0]) || 0) * 1024;
    return { files: packed.stdout, keys: keys.stdout, keysId: id, image: await imageOf(db.container), bytes, pitr };
  });
}

// ---------------- its copy on the other server ----------------

const B64 = /^[A-Za-z0-9+/]+=*$/;

/** Its containers, created but not started: the guard fills the database and starts it. Repeatable. */
export async function makeProjectCopy(slug: string, input: CopyInput) {
  const dir = projectDir(slug);
  const db = databaseOf(slug);
  const key = projectKey(slug);
  if (![input.files, input.keys].every((x) => typeof x === 'string' && B64.test(x)))
    throw new AgentError(400, 'invalid files');
  if (!/^[0-9a-f]{64}$/.test(input.keysId)) throw new AgentError(400, 'invalid keys');
  if (input.image !== null && !DIGEST_RE.test(input.image)) throw new AgentError(400, 'invalid image');
  return withLock(slug, async () => {
    await notHere(db.id);
    const cur = store.database(db.id);
    if (!cur && existsSync(dir)) throw new AgentError(409, `project ${slug} already exists here`);
    const fresh = await unpack(slug, input.files);
    try {
      const env = parseEnv(await fs.readFile(path.join(fresh, '.env'), 'utf8'));
      if (env.get('HANGAR_SLUG') !== slug) throw new AgentError(400, 'invalid files');
      if (!cur) await roomFor(Number(input.bytes) || 0);
      // On record before anything else: what is here is a copy, and may be removed as one.
      store.saveDatabase(db.id, { pg: db, ...(cur?.spec ? { spec: cur.spec } : {}) });
      if (!cur) store.saveMode(db.id, 'empty');
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await notHere(db.id); // unpacking took a while
      await replaceFiles(fresh, dir);
      await joinArchive(slug, input.pitr ?? null);
      await fs.mkdir(path.join(dir, 'volumes/storage'), { recursive: true });
      await writeLayer(slug, input.image);
      await composeOk(slug, ['pull', '--quiet', '--ignore-buildable'], 30 * 60_000);
      await notHere(db.id); // that took a while
      await composeOk(slug, ['create', '--remove-orphans'], 10 * 60_000);
      if (cur?.spec !== input.keysId) {
        // Read when it starts: the guard starts it again, with these.
        await notHere(db.id);
        await pg.putKeys(db, input.keys);
        await run('docker', ['stop', db.container], { timeoutMs: 90_000 });
      }
      store.saveDatabase(db.id, { pg: db, spec: input.keysId });
      store.saveDesired(key, await desiredNow(slug, env));
      return { ok: true };
    } finally {
      await fs.rm(fresh, { recursive: true, force: true });
    }
  });
}

async function unpack(slug: string, files: string) {
  const fresh = path.join(HANGAR_HOME, 'failover', `files-${slug}`);
  await fs.rm(fresh, { recursive: true, force: true });
  await fs.mkdir(fresh, { recursive: true, mode: 0o700 });
  const r = await run('sh', ['-c', 'base64 -d | tar -C "$0" -xpzf -', fresh], { input: files, timeoutMs: 5 * 60_000 });
  if (r.code === 0) return fresh;
  await fs.rm(fresh, { recursive: true, force: true });
  throw new AgentError(400, `the project's files are damaged: ${tail(r.stderr)}`);
}

/** The same files as in `from`: what is no longer there goes, except the data. */
export async function replaceFiles(from: string, to: string, at = '') {
  for (const e of await fs.readdir(path.join(to, at), { withFileTypes: true })) {
    const rel = path.join(at, e.name);
    if (LEFT_OUT.includes(rel)) continue;
    const there = await fs.lstat(path.join(from, rel)).catch(() => null);
    if (there?.isDirectory() && e.isDirectory()) await replaceFiles(from, to, rel);
    else if (LEFT_OUT.some((x) => x.startsWith(`${rel}/`))) continue;
    else if (!there || there.isDirectory() || e.isDirectory())
      await fs.rm(path.join(to, rel), { recursive: true, force: true });
  }
  if (at) return;
  const r = await run('cp', ['-a', `${from}/.`, to], { timeoutMs: 5 * 60_000 });
  if (r.code !== 0) throw new AgentError(500, `the project's files could not be written: ${tail(r.stderr)}`);
}

/** The copy goes with its data; never the project itself. */
export async function removeProjectCopy(slug: string) {
  const dir = projectDir(slug);
  const db = databaseOf(slug);
  return withLock(slug, async () => {
    const known = store.database(db.id);
    if (!known) return { ok: true };
    const here = (why: string) => new AgentError(409, `${slug} ${why}`, 'FAILOVER_RUNS_HERE');
    const boxes = await dockerApi().list([projectKey(slug)], [db.container]);
    if (boxes.some((b) => b.running && (b.app || known.mode === 'primary'))) throw here('runs on this server');
    if (store.config()?.groups.some((g) => g.dbs.includes(db.id))) throw here('is still protected');
    // Of the time it ran here. Without it a few minutes cannot be recovered to.
    await shipAside(slug).catch((e) => log.warn('pitr', `${slug}: ${(e as Error).message}`));
    store.removeDesired(projectKey(slug));
    await run('docker', ['rm', '-f', pg.helperName(db.id)], { timeoutMs: 60_000 });
    if (existsSync(path.join(dir, 'docker-compose.yml'))) {
      await writeEnv(slug, { COMPOSE_FILE: COMPOSE_FILES }); // the layer may be missing or old
      await withoutVpn(`hangar-${slug}_default`, () =>
        composeOk(slug, ['--profile', '*', 'down', '-v', '--remove-orphans']),
      );
    }
    await fs.rm(dir, { recursive: true, force: true });
    store.removeDatabase(db.id);
    return { ok: true };
  });
}
