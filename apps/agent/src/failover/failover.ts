// Failover on this server, as the core asks for it: pairing with another
// server, the guard container, and the ready copies of what the other server
// runs. What happens when a server is lost is the guard's work
// (failover/guard.ts, failover/run.ts); nothing here is needed for it.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  activate,
  appContainers,
  appDir,
  createFromImage,
  deleteApp,
  deployApp,
  hostPortOf,
  writeAppEnv,
  type DeployInput,
  type RunImageInput,
} from '../apps/apps.ts';
import { backupConfig, type S3 } from '../backups/backup.ts';
import { agentConfig } from '../lib/config.ts';
import { run, tail, withLock } from '../lib/exec.ts';
import { importCerts } from './certs.ts';
import { unprotectProject } from './projects.ts';
import { refreshPanel } from './panel.ts';
import { roomFor, unprotectService } from './services.ts';
import { bucketRecords, BucketLocked, conditionalWrites } from './bucket.ts';
import { readOwnBucket, recordsPlace, samePlace, type OwnBucket } from './place.ts';
import { dockerApi } from './docker.ts';
import { KILL_MS } from './guard.ts';
import { linkClient } from './link.ts';
import { guardCall, guardSocket, store } from './local.ts';
import { dropTwins } from './rehearse.ts';
import { foldersOfApp, volumesDir } from './volumes.ts';
import { parseFolders, useFolders } from '../apps/folders.ts';
import { sinceBoot, type FailoverConfig, type FailoverGroup } from './store.ts';
import { replaceWorkers } from '../apps/jobs.ts';
import { log } from '../lib/log.ts';
import { hangarImage } from '../system/maintenance.ts';
import { AgentError, HANGAR_HOME } from '../supabase/projects.ts';
import { secretMounts, writeSecretFiles } from '../apps/secret-files.ts';
import { ensureSite } from '../apps/static-sites.ts';
import { SLUG_RE } from '../lib/patterns.ts';

const GUARD = 'hangar-guard';
const ID_RE = /^[a-z0-9][a-z0-9-]{1,60}$/;
const HOST_RE = /^[A-Za-z0-9.:-]{1,253}$/;
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const bad = (what: string) => new AgentError(400, `invalid ${what}`);
const isPort = (p: unknown): p is number => Number.isInteger(p) && (p as number) >= 1024 && (p as number) <= 65535;

// ---------------- the pair ----------------

function placeOf(input: unknown): { own?: OwnBucket; s3: S3 } {
  let own: OwnBucket | undefined;
  try {
    own = readOwnBucket(input);
  } catch (e) {
    throw new AgentError(400, (e as Error).message, 'FAILOVER_BUCKET_INVALID');
  }
  const s3 = recordsPlace(backupConfig().s3, own);
  if (!s3) throw new AgentError(409, 'failover needs a backup storage (Settings → Backups)', 'FAILOVER_NO_BUCKET');
  return { own, s3 };
}

/** Whether this server can be paired: the storage has to refuse a write that comes second. */
export async function failoverCheck(input: { bucket?: unknown } = {}) {
  const { s3 } = placeOf(input.bucket);
  const ok = await conditionalWrites(bucketRecords(s3)).catch((e) => {
    if (e instanceof BucketLocked) throw new AgentError(409, e.message, 'FAILOVER_BUCKET_LOCKED');
    throw new AgentError(502, (e as Error).message, 'FAILOVER_BUCKET_UNREACHABLE');
  });
  if (!ok)
    throw new AgentError(
      409,
      'this storage does not support conditional writes; without them two servers could run the same app',
      'FAILOVER_BUCKET_UNSUITABLE',
    );
  // Both servers have to look at the same place.
  return { bucket: `${s3.endpoint}/${s3.bucket}`, arch: process.arch };
}

export async function failoverPair(input: Partial<FailoverConfig> & { bucket?: unknown }) {
  const { me, peer, key, listen, to } = input;
  if (typeof me !== 'string' || typeof peer !== 'string' || !ID_RE.test(me) || !ID_RE.test(peer) || me === peer)
    throw bad('server name');
  if (typeof key !== 'string' || Buffer.from(key, 'base64').length !== 32) throw bad('key');
  for (const end of [listen, to]) if (!end || !HOST_RE.test(end.host ?? '') || !isPort(end.port)) throw bad('address');
  const cur = store.config();
  if (cur && cur.me !== me)
    throw new AgentError(409, 'this server is already paired with another one', 'FAILOVER_ALREADY_PAIRED');
  const { own, s3 } = placeOf(input.bucket);
  if (!cur && !(await portIsFree(listen!.port)))
    throw new AgentError(409, `port ${listen!.port} is taken on this server`, 'FAILOVER_PORT_TAKEN', {
      port: listen!.port,
    });
  store.saveConfig({
    me,
    peer,
    key,
    listen: listen!,
    to: to!,
    s3,
    own,
    dns: cur?.dns ?? null,
    ips: cur?.ips ?? { v4: null, v6: null },
    groups: cur?.groups ?? [],
  });
  // New access keys alone reach the running guard by themselves (guard.ts).
  const link = (c: Pick<FailoverConfig, 'peer' | 'key' | 'listen' | 'to'>) =>
    JSON.stringify([c.peer, c.key, c.listen.host, c.listen.port, c.to.host, c.to.port]);
  const onlyKeys = !!cur && samePlace(s3, cur.s3) && link(cur) === link({ peer, key, listen: listen!, to: to! });
  await startGuard(!onlyKeys);
  return { ok: true };
}

const portIsFree = (port: number) =>
  new Promise<boolean>((ok) => {
    const s = net.createServer();
    s.once('error', () => ok(false)).listen(port, () => s.close(() => ok(true)));
  });

/** The groups of the pair and where addresses point: the whole list every time. */
export async function failoverGroups(input: { groups?: unknown; dns?: unknown; ips?: unknown; rev?: unknown }) {
  const c = store.config();
  if (!c) throw new AgentError(409, 'this server is not paired', 'FAILOVER_NOT_PAIRED');
  if (!Array.isArray(input.groups) || input.groups.length > 200) throw bad('groups');
  const groups = (input.groups as FailoverGroup[]).map((g) => {
    if (!ID_RE.test(g.id) || ![c.me, c.peer].includes(g.home)) throw bad('group');
    const dbs = (g.dbs ?? []).map(String);
    if (!dbs.every((id) => /^(svc|sb)-[a-z0-9-]+$/.test(id))) throw bad('database');
    return {
      id: g.id,
      home: g.home,
      data: dbs.length > 0,
      dbs,
      apps: g.apps.map((a) => {
        if (
          !SLUG_RE.test(a.slug.replace(/^(sb|svc|hg)\./, '')) ||
          !a.ports.every(isPort) ||
          !/^\/[^\s]*$/.test(a.health)
        )
          throw bad('app');
        return { slug: a.slug, ports: a.ports, health: a.health };
      }),
      domains: g.domains.map((d) => {
        if (!DOMAIN_RE.test(d)) throw bad('domain');
        return d;
      }),
    };
  });
  const dns = input.dns as FailoverConfig['dns'];
  if (dns && !/^https?:\/\/[^\s]+$/.test(dns.api)) throw bad('dns');
  const ips = (input.ips ?? {}) as Partial<FailoverConfig['ips']>;
  // Something that runs is only watched once this server may run it:
  // otherwise the guard would stop it at once.
  const added = groups.filter((g) => !c.groups.some((x) => x.id === g.id));
  if (added.length) {
    const lease = (await guardCall<{ health: { lease: number | null } }>('GET', '/status')).health.lease;
    if (lease === null || lease > 40_000)
      throw new AgentError(409, 'the guard cannot reach the backup storage yet', 'FAILOVER_GUARD_NOT_READY');
  }
  store.saveConfig({
    ...c,
    groups,
    dns: dns ? { api: dns.api, token: dns.token, proxied: dns.proxied === true } : null,
    ips: { v4: ips.v4 ?? null, v6: ips.v6 ?? null },
    rev: '',
    s3: currentKeys(c),
  });
  const done = await guardCall('POST', '/reload', {}, 60_000);
  // Only now: until the guard knows it, the core has to send it again.
  const now = store.config();
  if (now) store.saveConfig({ ...now, rev: String(input.rev ?? '') });
  return done;
}

// New access keys for the same place are taken over; another place never.
function currentKeys(c: FailoverConfig) {
  const now = recordsPlace(backupConfig().s3, c.own);
  return now && samePlace(now, c.s3) ? now : c.s3;
}

function newKeys() {
  const c = store.config();
  if (c && JSON.stringify(currentKeys(c)) !== JSON.stringify(c.s3)) store.saveConfig({ ...c, s3: currentKeys(c) });
}

/** The pair ends. What runs here goes on as an ordinary app; copies for the other server go. */
export async function failoverUnpair() {
  return withLock('failover-guard', async () => {
    // Nothing watches them any more: what runs starts by itself again. What
    // does not run stays as it is (a copy, or an app the other server runs).
    for (const g of store.config()?.groups ?? [])
      for (const a of g.apps) {
        const boxes = (await dockerApi().list([a.slug])).filter((b) => b.running);
        await restartRule(
          boxes.map((b) => b.name),
          'unless-stopped',
        ).catch((e) => log.error('failover', `${a.slug}: ${(e as Error).message}`));
      }
    // One without a database (those with one follow).
    for (const g of store.config()?.groups ?? [])
      for (const { slug } of g.apps.filter(
        (a) => a.slug.startsWith('svc.') && !g.dbs.includes(a.slug.replace('.', '-')),
      ))
        if ((await dockerApi().list([slug])).some((b) => b.running))
          await unprotectService(slug.slice(4)).catch((e) => log.error('failover', `${slug}: ${(e as Error).message}`));
    for (const id of store.config()?.groups.flatMap((g) => g.dbs) ?? []) {
      const db = store.database(id);
      if (!db) continue;
      // The database itself goes on without its copy; a copy only stops: it is not what runs elsewhere.
      if (db.mode === 'primary' && (await running(db.pg.container)))
        await (id.startsWith('sb-') ? unprotectProject(id.slice(3)) : unprotectService(id.slice(4))).catch((e) =>
          log.error('failover', `${id}: ${(e as Error).message}`),
        );
      else await run('docker', ['stop', db.pg.container], { timeoutMs: 60_000 });
    }
    await run('docker', ['rm', '-f', GUARD], { timeoutMs: 60_000 });
    await fs.rm(guardSocket(), { force: true });
    store.clear();
    await importCerts({}).catch((e) => log.error('failover', `certificates: ${(e as Error).message}`));
    return { ok: true };
  });
}

const running = async (container: string) => (await dockerApi().list([], [container])).some((b) => b.running);

export async function failoverStatus() {
  const c = store.config();
  if (!c) return { paired: false };
  return {
    paired: true,
    me: c.me,
    arch: process.arch,
    build: agentConfig().buildCommit || null,
    rev: c.rev ?? '',
    bucketChanged: !samePlace(recordsPlace(backupConfig().s3, c.own), c.s3),
    guard: await guardCall<object>('GET', '/status').catch((e) => ({ error: (e as Error).message })),
  };
}

// ---------------- the guard container ----------------

/** Starts the guard, or replaces it by one of the version this agent runs. */
export async function startGuard(anew = false) {
  return withLock('failover-guard', async () => {
    if (!store.config()) return;
    const image = await hangarImage();
    const id = (await run('docker', ['image', 'inspect', '-f', '{{.Id}}', image], { timeoutMs: 20_000 })).stdout.trim();
    const cur = await run('docker', ['inspect', '-f', '{{.Image}} {{.State.Running}}', GUARD], { timeoutMs: 20_000 });
    if (!anew && cur.code === 0 && cur.stdout.trim() === `${id} true`) return;
    await run('docker', ['rm', '-f', GUARD], { timeoutMs: 60_000 });
    const r = await run('docker', guardArgs(id, await volumesDir()), { timeoutMs: 60_000 });
    if (r.code !== 0) throw new AgentError(500, `could not start the failover guard: ${tail(r.stderr)}`);
    log.info('failover', 'started the guard');
  });
}

export function guardArgs(image: string, volumes: string) {
  const c = agentConfig();
  const runDir = path.dirname(guardSocket());
  return [
    'run',
    '-d',
    '--name',
    GUARD,
    '--label',
    'hangar.guard=1',
    '--restart',
    'unless-stopped',
    // The host's network: apps listen on its 127.0.0.1, and the other server
    // reaches the link port. The host's processes: to end an app when Docker
    // does not.
    '--network',
    'host',
    '--pid',
    'host',
    '--cap-drop',
    'ALL',
    '--cap-add',
    'KILL',
    // Files of persistent folders, with the owners they have.
    ...['DAC_OVERRIDE', 'CHOWN', 'FOWNER', 'FSETID'].flatMap((x) => ['--cap-add', x]),
    '--security-opt',
    'no-new-privileges',
    '--read-only',
    '--memory',
    '512m',
    // Last to go when the machine runs out of memory.
    '--oom-score-adj',
    '-900',
    '--log-opt',
    'max-size=10m',
    '--log-opt',
    'max-file=3',
    '-v',
    '/var/run/docker.sock:/var/run/docker.sock',
    '-v',
    `${HANGAR_HOME}/failover:${HANGAR_HOME}/failover`,
    // Storage files on disk, for the copy on the other server.
    '-v',
    `${HANGAR_HOME}/projects:${HANGAR_HOME}/projects`,
    // The panel's registry, for the same.
    '-v',
    `${HANGAR_HOME}/data:${HANGAR_HOME}/data`,
    '-v',
    `${volumes}:${volumes}`,
    '-v',
    `hangar_hangar-run:${runDir}`,
    // Taken from this process: never on a command line. Nothing else of
    // hangar.env is needed there.
    '-e',
    'HANGAR_AGENT_TOKEN',
    '-e',
    `HANGAR_HOME=${HANGAR_HOME}`,
    '-e',
    `HANGAR_AGENT_SOCKET=${c.agentSocket}`,
    // For a helper of its own (failover/engine.ts bridge()).
    '-e',
    `HANGAR_GUARD_IMAGE=${image}`,
    image,
    'node',
    '--disable-warning=ExperimentalWarning',
    'apps/agent/src/guard.ts',
  ];
}

/**
 * A second pair of eyes: the guard renews its permission every 20 s and says
 * so on disk. If that stops (it crashed, it hangs), the other server takes
 * over; whatever runs here is ended before that. A guard that answers is
 * asked first: on a full disk it cannot write, but still knows.
 */
export async function watchGuard(now = sinceBoot(), docker = dockerApi()) {
  const c = store.config();
  if (!c?.groups.length) return;
  const { ok } = store.state();
  if (ok !== undefined && now - ok < KILL_MS) return;
  const health = await guardCall<{ health: { lease: number | null; promise: number | null } }>(
    'GET',
    '/status',
    undefined,
    3_000,
  ).then(
    (s) => s.health,
    () => null,
  );
  if (Math.min(health?.lease ?? Infinity, health?.promise ?? Infinity) < KILL_MS) return;
  const live = c.groups.flatMap((g) => g.dbs.map((id) => store.database(id))).filter((d) => d && d.mode !== 'standby');
  const boxes = await docker.list(
    c.groups.flatMap((g) => g.apps.map((a) => a.slug)),
    live.map((d) => d!.pg.container),
  );
  for (const b of boxes.filter((x) => x.running)) {
    log.error('failover', `this server has had no permission for ${KILL_MS / 1000} s: ending ${b.name}`);
    await docker.kill(b.name).catch((e) => log.error('failover', `${b.name}: ${(e as Error).message}`));
  }
}

export function startFailover() {
  const once = (what: string, fn: () => Promise<unknown>) => () =>
    fn().catch((e) => log.error('failover', `${what}: ${(e as Error).message}`));
  const guard = once('the guard', () => (newKeys(), startGuard()));
  void guard();
  setInterval(guard, 60_000).unref();
  void once('left-over trials', () => dropTwins())();
  const panel = once('the panel', refreshPanel);
  void panel();
  setInterval(panel, 60_000).unref();
  setInterval(
    once('watching the guard', () => watchGuard()),
    5_000,
  ).unref();
}

// ---------------- an app where it runs ----------------

/** From now on the guard starts and stops this app, not Docker. */
export async function protectApp(slug: string, input: { container?: unknown; deploy?: unknown; stopped?: unknown }) {
  appDir(slug);
  const container = typeof input.container === 'string' && input.container ? input.container : null;
  const boxes = await appContainers(slug);
  if (container && !boxes.some((b) => b.name === container)) throw new AgentError(404, 'no such container');
  const workers = await workerNames(slug);
  const folders = await foldersOfApp(slug);
  store.saveDesired(slug, {
    container,
    port: container ? await hostPortOf(container) : null,
    workers,
    stopped: input.stopped === true,
    deploy: Number(input.deploy) || 0,
    folders,
  });
  // It is used here: what it has and the other server does not is never thrown away.
  for (const f of folders) store.saveFiles(`${slug}@${f.id}`, { epoch: 0, at: 0, owned: true });
  await restartRule([...boxes.map((b) => b.name), ...workers], 'no');
  return { ok: true };
}

/** An ordinary app again (its group is no longer in the list, failoverGroups). */
export async function unprotectApp(slug: string) {
  appDir(slug);
  const names = [...(await appContainers(slug)).map((b) => b.name), ...(await workerNames(slug))];
  store.removeDesired(slug);
  await restartRule(names, 'unless-stopped');
  return { ok: true };
}

async function workerNames(slug: string) {
  const r = await run(
    'docker',
    [
      'ps',
      '-a',
      '--filter',
      `label=hangar.appjob=${slug}`,
      '--filter',
      'label=hangar.kind=worker',
      '--format',
      '{{.Names}}',
    ],
    { timeoutMs: 30_000 },
  );
  if (r.code !== 0) throw new AgentError(500, `docker ps failed: ${tail(r.stderr)}`);
  return r.stdout.split('\n').filter(Boolean);
}

async function restartRule(names: string[], rule: string) {
  if (!names.length) return;
  const r = await run('docker', ['update', '--restart', rule, ...names], { timeoutMs: 60_000 });
  if (r.code !== 0) throw new AgentError(500, `docker update failed: ${tail(r.stderr)}`);
}

// ---------------- its copy on the other server ----------------

type CopyInput = Omit<RunImageInput, 'deployId'> & {
  deploy: number;
  static: boolean;
  stopped: boolean;
  env: Record<string, string>;
  secretFiles: unknown[];
  workers: { name: string; command: string; memory: string }[];
  /** Persistent folders (the guard fills them), and what is in them. */
  folders?: string[];
  bytes?: number;
  /** Another processor type: built here instead of taken over. */
  build?: DeployInput;
};

/**
 * Everything the app needs to start here without anyone's help: created, not
 * started. Repeated with every change; what is there already stays.
 */
export async function makeCopy(slug: string, input: CopyInput) {
  return withLock(`copy:${slug}`, async () => {
    const container = input.static ? null : `hangar-app-${slug}-${input.deploy}`;
    await notHere(slug);
    const folders = parseFolders(input.folders);
    if (folders.length && !store.desired(slug)) await roomFor(Number(input.bytes) || 0);
    await writeAppEnv(slug, input.env);
    await writeSecretFiles(slug, { files: input.secretFiles });
    const tag = Number(/:(\d+)$/.exec(input.image)?.[1]);
    if (!tag || !input.image.startsWith(`hangar-app/${slug}:`)) throw bad('image');
    if (!(await hasImage(input.image))) {
      if (input.build) await deployApp(slug, { ...input.build, deployId: tag, copy: true });
      else await fetchImage(input.image);
    }
    // That took a while: the other server may have been lost meanwhile.
    await notHere(slug);
    const { image, extraEnv, networks, cpus } = input;
    await useFolders(slug, folders, image, () => {});
    const spec = createHash('sha256')
      .update(JSON.stringify([image, input.hostPort, input.containerPort, input.memory, cpus, input.env, extraEnv]))
      .update(JSON.stringify([networks, await secretMounts(slug), folders]))
      .digest('hex');
    if (input.static) await ensureSite(slug, image);
    else if (!(await appContainers(slug)).some((b) => b.name === container) || store.desired(slug)?.spec !== spec)
      await createFromImage(slug, { ...input, deployId: input.deploy });
    const workers = input.static || input.stopped ? [] : input.workers;
    await replaceWorkers(slug, { image, extraEnv, networks, cpus, workers }, false);
    // Only now: until here the guard would have started the version before.
    store.saveDesired(slug, {
      container,
      port: container ? input.hostPort : null,
      workers: workers.map((w) => `hangar-wrk-${slug}-${w.name}`),
      stopped: input.stopped,
      deploy: input.deploy,
      folders: await foldersOfApp(slug),
      spec,
    });
    await activate(slug, container ?? '', [input.image], input.static ? [tag] : [], input.deploy);
    // (activate wrote it anew)
    store.saveDesired(slug, { ...store.desired(slug)!, stopped: input.stopped, spec });
    return { ok: true };
  });
}

const hasImage = async (image: string) =>
  (await run('docker', ['image', 'inspect', '-f', '{{.Id}}', image], { timeoutMs: 20_000 })).code === 0;

/** A copy is only changed while this server may not run the app: a static site has no container that would show it. */
async function notHere(slug: string) {
  const { groups } = store.config() ?? { groups: [] };
  const g = groups.find((x) => x.apps.some((a) => a.slug === slug));
  const may =
    g &&
    (await guardCall<{ groups: { id: string; mayRun: boolean }[] }>('GET', '/status')).groups.find((x) => x.id === g.id)
      ?.mayRun;
  if (may || (await appContainers(slug)).some((b) => b.state === 'running'))
    throw new AgentError(409, `${slug} runs on this server`, 'FAILOVER_RUNS_HERE');
}

/** The image over the link: exactly what runs there. */
async function fetchImage(image: string) {
  const c = store.config();
  if (!c) throw new AgentError(409, 'this server is not paired', 'FAILOVER_NOT_PAIRED');
  const link = linkClient({ me: c.me, peer: c.peer, key: Buffer.from(c.key, 'base64') }, c.to);
  const from = await link.stream(`image:${image}`).catch((e) => {
    throw new AgentError(502, `the image did not come from the other server: ${(e as Error).message}`);
  });
  const child = spawn('docker', ['load', '--quiet'], { stdio: ['pipe', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => (err += d));
  const ended = new Promise<number>((ok) => child.on('error', () => ok(-1)).on('close', (n) => ok(n ?? -1)));
  await pipeline(from, child.stdin).catch((e) => {
    child.kill();
    throw new AgentError(502, `the image did not arrive completely: ${(e as Error).message}`);
  });
  if ((await ended) !== 0) throw new AgentError(500, `docker load failed: ${tail(err, 3)}`);
}

/** The copy goes; never something that runs. */
export async function removeCopy(slug: string) {
  return withLock(`copy:${slug}`, async () => {
    await notHere(slug);
    store.removeDesired(slug);
    if (existsSync(appDir(slug))) await deleteApp(slug);
    return { ok: true };
  });
}
