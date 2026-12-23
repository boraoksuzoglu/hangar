// The panel itself under failover. For the guards it is an app like any other
// (PANEL): one container that runs on one server only, and one folder, the
// core's data (the registry and its key), copied every few seconds.
//
// - Its home is the main server, where ./hangar creates the container. Here
//   the guard starts it, not Docker; ./hangar asks for that first
//   (panel-change.ts).
// - The other server creates its own from its own image, with the settings of
//   the main one.
// - While it runs there, the main server is one that is managed from
//   elsewhere: this agent connects to the core like that of a joined server
//   (node.ts). It goes to the panel's port on this machine, where the guard
//   passes everything on over the link.

import { createHash } from 'node:crypto';
import fsSync, { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { agentConfig } from '../lib/config.ts';
import { run, tail, withLock } from '../lib/exec.ts';
import { PANEL, PANEL_BOX } from './docker.ts';
import { guardCall, store } from './local.ts';
import type { Desired, Folder } from './store.ts';
import { hangarImage } from '../system/maintenance.ts';
import { AgentError, HANGAR_HOME } from '../supabase/projects.ts';
import { REGISTRY_SCHEMA } from '../lib/schema.ts';

const DATA = path.join(HANGAR_HOME, 'data');
const CORE_USER = 1000;
const settingsFile = () => path.join(store.dir, 'core.env');
const tokenFile = () => path.join(store.dir, 'core.token');
const TOKEN_RE = /^hgn_[A-Za-z0-9_-]{43}$/;

// Files on their way to or from an agent, and the nightly copy: only of use where they are.
const SKIP = ['uploads', 'nodes', 'registry-backup.db', 'registry-backup.db-journal'];
const folder = (): Folder => ({ id: 'data', path: DATA, skip: SKIP, every: 5_000, inside: true });
const key = `${PANEL}@data`;

export const panelProtected = () => store.desired(PANEL) !== null;
/** This server only has a copy of it. */
const isCopy = () => existsSync(settingsFile());

const desired = (port: number, spec?: string): Desired => ({
  container: PANEL_BOX,
  port,
  workers: [],
  stopped: false,
  deploy: REGISTRY_SCHEMA,
  folders: [folder()],
  ...(spec ? { spec } : {}),
});

const portOf = (v: unknown) => {
  if (!Number.isInteger(v) || (v as number) < 1024 || (v as number) > 65535) throw new AgentError(400, 'invalid port');
  return v as number;
};

async function restartRule(rule: 'no' | 'unless-stopped') {
  const r = await run('docker', ['update', '--restart', rule, PANEL_BOX], { timeoutMs: 60_000 });
  if (r.code !== 0) throw new AgentError(500, `docker update failed: ${tail(r.stderr)}`);
}

// ---------------- on the main server ----------------

/** `token`: what this agent shows to the core while that runs on the other server. */
export async function protectPanel(input: { port?: unknown; token?: unknown }) {
  if (typeof input.token !== 'string' || !TOKEN_RE.test(input.token)) throw new AgentError(400, 'invalid token');
  if (isCopy() || agentConfig().nodeToken) throw new AgentError(409, 'the panel does not belong to this server');
  store.saveDesired(PANEL, desired(portOf(input.port)));
  store.saveFiles(key, { epoch: 0, at: 0, owned: true });
  await fs.writeFile(tokenFile(), input.token, { mode: 0o600 });
  await restartRule('no');
  return { ok: true };
}

export async function unprotectPanel() {
  if (isCopy()) throw new AgentError(409, 'the panel does not belong to this server');
  store.removeDesired(PANEL);
  await fs.rm(tokenFile(), { force: true });
  await restartRule('unless-stopped');
  return { ok: true };
}

/** After an update of this server: another version of the panel is here now. */
export async function refreshPanel() {
  const d = store.desired(PANEL);
  if (!d) return;
  // The main server would renew the copy; it may be the one that is lost.
  if (isCopy())
    return withLock('copy:panel', async () => renewCopy(d.port!, await fs.readFile(settingsFile(), 'utf8')));
  if (d.deploy === REGISTRY_SCHEMA) return;
  store.saveDesired(PANEL, { ...d, deploy: REGISTRY_SCHEMA });
}

/** Where the core answers while it runs on the other server; null when it runs here. */
export async function panelElsewhere(): Promise<{ url: string; token: string } | null> {
  const d = store.desired(PANEL);
  const g = store.config()?.groups.find((x) => x.apps.some((a) => a.slug === PANEL));
  if (!d || !g || isCopy()) return null;
  type Status = { peer: string; groups: { id: string; owner: string | null }[] };
  const s = await guardCall<Status>('GET', '/status');
  if (s.groups.find((x) => x.id === g.id)?.owner !== s.peer) return null;
  return { url: `http://127.0.0.1:${d.port}`, token: (await fs.readFile(tokenFile(), 'utf8')).trim() };
}

// ---------------- its copy on the other server ----------------

export async function makePanelCopy(input: { port?: unknown; env?: unknown }) {
  return withLock('copy:panel', async () => {
    if (!agentConfig().nodeToken) throw new AgentError(409, 'this is the main server');
    await notHere();
    const port = portOf(input.port);
    const env = Object.entries((input.env ?? {}) as Record<string, unknown>).map(([k, v]) => {
      if (!/^HANGAR_[A-Z0-9_]+$/.test(k) || typeof v !== 'string' || /[\r\n\0]/.test(v))
        throw new AgentError(400, 'invalid settings');
      return `${k}=${v}`;
    });
    // Its own agent on this server: this one.
    const text = [...env, `HANGAR_AGENT_TOKEN=${agentConfig().agentToken}`, ''].join('\n');
    await renewCopy(port, text);
    return { ok: true };
  });
}

/** Its container, from the image and the settings of now. One that runs is left as it is. */
async function renewCopy(port: number, text: string) {
  const docker = (...args: string[]) => run('docker', args, { timeoutMs: 60_000 });
  const id = (await docker('image', 'inspect', '-f', '{{.Id}}', await hangarImage())).stdout.trim();
  if (!id) throw new AgentError(500, 'the Hangar image is missing');
  const spec = createHash('sha256').update(`${id}\n${text}`).digest('hex');
  const was = await docker('inspect', '-f', '{{.State.Running}}', PANEL_BOX);
  if (was.code === 0 && was.stdout.trim() === 'true') return;
  if (was.code !== 0 || store.desired(PANEL)?.spec !== spec) {
    await fs.mkdir(DATA, { recursive: true, mode: 0o700 });
    // This agent has written here already (the code of apps): as root, where the core cannot.
    for (const at of [DATA, path.join(DATA, 'uploads')]) {
      await fs.mkdir(at, { recursive: true });
      await fs.chown(at, CORE_USER, CORE_USER);
    }
    await fs.writeFile(settingsFile(), text, { mode: 0o600 });
    await fs.chmod(settingsFile(), 0o600);
    const next = `${PANEL_BOX}-next`;
    await docker('rm', '-f', next);
    const r = await run('docker', coreArgs(id, next), { timeoutMs: 60_000 });
    if (r.code !== 0) throw new AgentError(500, `could not create the panel's container: ${tail(r.stderr)}`);
    // Without -f: the guard may have started it this very moment.
    const gone = await docker('rm', PANEL_BOX);
    if (gone.code !== 0 && !/No such container/i.test(gone.stderr)) {
      await docker('rm', '-f', next);
      throw new AgentError(409, 'the panel runs on this server', 'FAILOVER_RUNS_HERE');
    }
    const named = await docker('rename', next, PANEL_BOX);
    if (named.code !== 0) throw new AgentError(500, `docker rename failed: ${tail(named.stderr)}`);
  }
  store.saveDesired(PANEL, desired(port, spec));
}

/** The same as `core` in compose/docker-compose.yml. */
export function coreArgs(image: string, name = PANEL_BOX) {
  return [
    'create',
    ...['--name', name],
    ...['--restart', 'no'],
    ...['--network', 'host'],
    ...['--user', `${CORE_USER}:${CORE_USER}`],
    ...['--env-file', settingsFile()],
    ...['-e', 'HANGAR_DATA=/data'],
    ...['-e', 'HANGAR_AGENT_SOCKET=/run/hangar/agent.sock'],
    ...['-v', `${DATA}:/data`],
    ...['-v', 'hangar_hangar-run:/run/hangar'],
    ...['--memory', '512m'],
    ...['--log-opt', 'max-size=10m', '--log-opt', 'max-file=3'],
    image,
  ];
}

/** The copy goes, and the registry with it; never one that runs. */
export async function removePanelCopy() {
  return withLock('copy:panel', async () => {
    if (!agentConfig().nodeToken) throw new AgentError(409, 'this is the main server');
    await notHere();
    const r = await run('docker', ['rm', PANEL_BOX], { timeoutMs: 60_000 });
    if (r.code !== 0 && !/No such container/i.test(r.stderr))
      throw new AgentError(500, `docker rm failed: ${tail(r.stderr)}`);
    store.removeDesired(PANEL);
    await fs.rm(settingsFile(), { force: true });
    for (const name of await fs.readdir(DATA).catch(() => []))
      if (!SKIP.includes(name)) await fs.rm(path.join(DATA, name), { recursive: true, force: true });
    return { ok: true };
  });
}

async function notHere() {
  const g = store.config()?.groups.find((x) => x.apps.some((a) => a.slug === PANEL));
  type Status = { groups: { id: string; mayRun: boolean }[] };
  const may = g && (await guardCall<Status>('GET', '/status')).groups.find((x) => x.id === g.id)?.mayRun;
  const r = await run('docker', ['inspect', '-f', '{{.State.Running}}', PANEL_BOX], { timeoutMs: 20_000 });
  if (may || (r.code === 0 && r.stdout.trim() === 'true'))
    throw new AgentError(409, 'the panel runs on this server', 'FAILOVER_RUNS_HERE');
}

// ---------------- for the guard ----------------

let read: { mtime: number; schema: number } | null = null;
/** A registry that a newer Hangar has written cannot be opened by an older one. */
export function registryTooNew(d: Desired, dir = DATA, stat = (f: string) => fsSync.statSync(f).mtimeMs) {
  const file = path.join(dir, 'hangar.db');
  try {
    const mtime = stat(file);
    if (read?.mtime !== mtime) {
      // Immutable: SQLite would put files of its own beside it.
      const db = new DatabaseSync(`file:${encodeURI(file)}?immutable=1`, { readOnly: true });
      try {
        const row = db.prepare('SELECT version FROM schema_version').get() as { version: number };
        read = { mtime, schema: row.version };
      } finally {
        db.close();
      }
    }
    return read.schema > d.deploy ? 'this server has an older version of Hangar: update it' : null;
  } catch (e) {
    // Not here yet: Files.missing says so.
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'its data cannot be read right now';
  }
}
