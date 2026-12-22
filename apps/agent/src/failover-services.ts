// A database service that failover protects, as the core asks for it: made fit
// for a live copy where it runs, and its copy's container on the other
// server. The copying itself is the guard's work (failover-data.ts).
//
// Both servers pin the exact image: a copy made by another build may sort
// text differently, and its indexes would be wrong without any error.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { run, tail, withLock } from './exec.ts';
import { guardCall, store } from './failover-local.ts';
import * as pg from './failover-pg.ts';
import { parseEnv } from './project-env.ts';
import { AgentError, HANGAR_HOME } from './projects.ts';
import { serviceDir } from './services.ts';

/** The templates whose data can be copied live. */
const KINDS = ['postgres'];
const OVERRIDE = 'compose.override.yml';
const FILE_RE = /^[A-Za-z0-9.][A-Za-z0-9._-]{0,80}$/;
export const DIGEST_RE = /^[a-z0-9][a-z0-9./:_-]*@sha256:[0-9a-f]{64}$/;

export const databaseId = (slug: string) => `svc-${slug}`;

const compose = (slug: string, args: string[], timeoutMs = 10 * 60_000) =>
  run('docker', ['compose', ...args], { cwd: serviceDir(slug), timeoutMs });

async function composeOk(slug: string, args: string[], timeoutMs?: number) {
  const r = await compose(slug, args, timeoutMs);
  if (r.code !== 0) throw new AgentError(500, `docker compose ${args[0]} failed: ${tail(r.stderr || r.stdout)}`);
}

async function describe(slug: string) {
  const dir = serviceDir(slug);
  if (!existsSync(path.join(dir, '.env'))) throw new AgentError(404, `service ${slug} not found`);
  return { dir, db: databaseOf(slug, await fs.readFile(path.join(dir, '.env'), 'utf8')) };
}

function databaseOf(slug: string, envText: string): pg.PgDb {
  const env = parseEnv(envText);
  const template = env.get('HANGAR_TEMPLATE') ?? '';
  if (env.get('HANGAR_SLUG') !== slug || !KINDS.includes(template))
    throw new AgentError(400, `${template || slug} cannot be copied live`);
  return {
    id: databaseId(slug),
    container: `hangar-svc-${slug}`,
    user: env.get('POSTGRES_USER') ?? 'postgres',
    database: env.get('POSTGRES_DB') ?? 'postgres',
    dataDir: '/var/lib/postgresql/data',
  };
}

/** What failover adds to the compose file: Docker never starts it by itself, and the way to the other server. */
export const overrideFile = (id: string, image: string | null) =>
  `# Written by Hangar while failover protects this service.
services:
  postgres:
${image ? `    image: ${image}\n` : ''}    restart: "no"
    volumes:
      - ${JSON.stringify(`${HANGAR_HOME}/failover/pg/${id}:${pg.LINK}`)}
`;

async function writeOverride(dir: string, id: string, image: string | null) {
  store.socketDir(id);
  const file = path.join(dir, OVERRIDE);
  await fs.writeFile(`${file}.tmp`, overrideFile(id, image), { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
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

// ---------------- where it runs ----------------

/** Fit for a live copy. It is restarted once, for the settings and the way to the other server. */
export async function protectService(slug: string) {
  const c = store.config();
  if (!c) throw new AgentError(409, 'this server is not paired', 'FAILOVER_NOT_PAIRED');
  const { dir, db } = await describe(slug);
  return withLock(`svc:${slug}`, async () => {
    const image = await imageOf(db.container);
    await pg.prepare(db, pg.pgPassword(c.key, db.id));
    // In this order: without a mode it would pass for a copy.
    store.saveMode(db.id, 'primary');
    store.saveDatabase(db.id, { pg: db });
    await writeOverride(dir, db.id, image);
    await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600'], 15 * 60_000);
    if (!(await pg.state(db)).prepared) {
      await composeOk(slug, ['restart']);
      await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600'], 15 * 60_000);
      if (!(await pg.state(db)).prepared) throw new AgentError(500, `${slug}: the settings did not take effect`);
    }
    return { ok: true };
  });
}

/** An ordinary service again (its group is no longer in the list, failoverGroups). */
export async function unprotectService(slug: string) {
  const { dir, db } = await describe(slug);
  return withLock(`svc:${slug}`, async () => {
    const known = store.database(db.id);
    if (!known) return { ok: true };
    // Only what is the database here: started alone, a copy would show old data.
    if (known.mode !== 'primary') throw new AgentError(409, `${slug} is a copy here`, 'FAILOVER_NOT_HERE');
    const up = await run('docker', ['inspect', '-f', '{{.State.Running}}', db.container], { timeoutMs: 20_000 });
    if (up.stdout.trim() !== 'true')
      await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600'], 15 * 60_000);
    if ((await pg.state(db)).recovery) throw new AgentError(409, `${slug} is a copy here`, 'FAILOVER_NOT_HERE');
    await pg.unprepare(db);
    await fs.rm(path.join(dir, OVERRIDE), { force: true });
    await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600'], 15 * 60_000);
    store.removeDatabase(db.id);
    return { ok: true };
  });
}

/** Everything the other server needs to make the same container. */
export async function exportService(slug: string) {
  const { dir, db } = await describe(slug);
  const files: Record<string, string> = {};
  for (const e of await fs.readdir(dir, { withFileTypes: true }))
    if (e.isFile() && FILE_RE.test(e.name) && e.name !== OVERRIDE && !/^\.hangar-(receipt|origin)|\.tmp$/.test(e.name))
      files[e.name] = await fs.readFile(path.join(dir, e.name), 'utf8');
  return { files, image: await imageOf(db.container), bytes: await pg.size(db) };
}

// ---------------- its copy on the other server ----------------

type CopyInput = { files: Record<string, string>; image: string | null; bytes: number };

/** Its container, created but not started: the guard fills and starts it. Repeatable. */
export async function makeServiceCopy(slug: string, input: CopyInput) {
  const dir = serviceDir(slug);
  const id = databaseId(slug);
  const names = Object.keys(input.files ?? {});
  if (!names.includes('.env') || !names.includes('compose.yml')) throw new AgentError(400, 'invalid files');
  if (!names.every((n) => FILE_RE.test(n) && typeof input.files[n] === 'string'))
    throw new AgentError(400, 'invalid files');
  if (input.image !== null && !DIGEST_RE.test(input.image)) throw new AgentError(400, 'invalid image');
  const db = databaseOf(slug, input.files['.env']);
  return withLock(`svc:${slug}`, async () => {
    await notHere(id);
    const cur = store.database(id);
    if (!cur && existsSync(dir)) throw new AgentError(409, `service ${slug} already exists here`);
    const spec = createHash('sha256')
      .update(JSON.stringify([input.files, input.image]))
      .digest('hex');
    const made = await run('docker', ['inspect', '-f', '{{.Id}}', `hangar-svc-${slug}`], { timeoutMs: 20_000 });
    if (cur?.spec === spec && made.code === 0) return { ok: true };
    if (!cur) await roomFor(Number(input.bytes) || 0);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    // On record before anything else: what is here is a copy, and may be removed as one.
    store.saveDatabase(id, { pg: db });
    if (!cur) store.saveMode(id, 'empty');
    for (const [name, text] of Object.entries(input.files))
      await fs.writeFile(path.join(dir, name), text, { mode: name.startsWith('.') ? 0o600 : 0o644 });
    await writeOverride(dir, id, input.image);
    await composeOk(slug, ['pull', '--quiet'], 30 * 60_000);
    await notHere(id); // that took a while
    await composeOk(slug, ['create'], 5 * 60_000);
    store.saveDatabase(id, { pg: db, spec });
    return { ok: true };
  });
}

export async function roomFor(bytes: number) {
  const s = await fs.statfs(HANGAR_HOME);
  const free = s.bavail * s.bsize;
  const needed = bytes * 1.2 + 2 * 1024 ** 3;
  if (free < needed)
    throw new AgentError(409, 'not enough free disk space for a copy of the database', 'FAILOVER_NO_ROOM', {
      needed: Math.ceil(needed / 1024 ** 3),
      free: Math.floor(free / 1024 ** 3),
    });
}

export async function notHere(id: string) {
  const group = store.config()?.groups.find((g) => g.dbs.includes(id));
  if (!group) return;
  const { groups } = await guardCall<{ groups: { id: string; mayRun: boolean }[] }>('GET', '/status');
  if (groups.find((g) => g.id === group.id)?.mayRun)
    throw new AgentError(409, `${id} runs on this server`, 'FAILOVER_RUNS_HERE');
}

/** The copy goes with its data; never the database itself. */
export async function removeServiceCopy(slug: string) {
  const dir = serviceDir(slug);
  const id = databaseId(slug);
  return withLock(`svc:${slug}`, async () => {
    const known = store.database(id);
    if (!known) return { ok: true };
    const up = await run('docker', ['inspect', '-f', '{{.State.Running}}', known.pg.container], { timeoutMs: 20_000 });
    if (known.mode === 'primary' && up.stdout.trim() === 'true')
      throw new AgentError(409, `${slug} runs on this server`, 'FAILOVER_RUNS_HERE');
    if (store.config()?.groups.some((g) => g.dbs.includes(id)))
      throw new AgentError(409, `${slug} is still protected`, 'FAILOVER_RUNS_HERE');
    await run('docker', ['rm', '-f', pg.helperName(id)], { timeoutMs: 60_000 });
    if (existsSync(path.join(dir, 'compose.yml'))) await composeOk(slug, ['down', '-v', '--remove-orphans']);
    await fs.rm(dir, { recursive: true, force: true });
    store.removeDatabase(id);
    return { ok: true };
  });
}
