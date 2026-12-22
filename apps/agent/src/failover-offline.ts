// Work on the data of a database whose container does not run (failover):
// a shell with its volumes and its own image.

import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { run, tail } from './exec.ts';
import type { Db } from './failover-engine.ts';

/** Where the folder with the link's socket is mounted in the container. */
export const LINK = '/hangar-failover';
/** For databases that only speak TCP: the socket, and the port in front of it (failover-engine.ts bridge()). */
export const BRIDGE_DOOR = 'link.sock';
export const BRIDGE_PORT = 7399;

export class DbError extends Error {}

export const docker = (args: string[], o: Parameters<typeof run>[2] = {}) =>
  run('docker', args, { timeoutMs: 20_000, ...o });

export const helperName = (id: string) => `hangar-failover-${id}`;

type Options = {
  user: string;
  env?: Record<string, string>;
  input?: string | Readable;
  ms: number;
  /** The guard may be filling the data directory at the same time. */
  beside?: boolean;
};

/**
 * A shell script with the volumes and image of a stopped container. Values
 * go in through the environment, never into the script or the command line.
 */
export async function offline(db: Db, script: string, o: Options) {
  const at = await docker(['inspect', '-f', '{{.State.Running}} {{.Image}}', db.container]);
  const [running, image] = at.stdout.trim().split(' ');
  if (at.code !== 0 || !image) throw new DbError(`${db.container} is missing`);
  if (running !== 'false' && !o.beside) throw new DbError(`${db.container} is running`);
  const env = { DATA: db.dataDir, LINK, ...o.env };
  const name = `${helperName(db.id)}${o.beside ? '-keys' : ''}`;
  await docker(['rm', '-f', name]); // left over from a guard that was stopped
  const args = ['run', '--rm', ...(o.input === undefined ? [] : ['-i']), '--name', name, '--network', 'none']
    .concat(['--volumes-from', db.container, '--user', o.user, '--entrypoint', 'sh'])
    .concat(Object.keys(env).flatMap((k) => ['-e', k]))
    .concat([image, '-c', `set -e\n${script}`]);
  const all = { timeoutMs: o.ms, env: { ...process.env, ...env } };
  const r =
    typeof o.input === 'object'
      ? await feed(args, o.input, all)
      : await docker(args, { ...all, ...(o.input === undefined ? {} : { input: o.input }) });
  if (r.code !== 0) {
    await docker(['rm', '-f', name]);
    throw new DbError(tail(r.stderr || r.stdout || `it ended with ${r.code}`, 5));
  }
  return r.stdout;
}

/** docker() with a stream as its input. One that breaks off is a failure, whatever the command says. */
async function feed(args: string[], from: Readable, o: { timeoutMs: number; env: NodeJS.ProcessEnv }) {
  const child = spawn('docker', args, { env: o.env, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = { stdout: '', stderr: '' };
  for (const k of ['stdout', 'stderr'] as const) child[k].on('data', (d) => (out[k] = `${out[k]}${d}`.slice(-100_000)));
  const timer = setTimeout(() => child.kill(), o.timeoutMs);
  const ended = new Promise<number>((ok) => child.on('error', () => ok(-1)).on('close', (c) => ok(c ?? -1)));
  try {
    const broke = await pipeline(from, child.stdin).then(
      () => null,
      (e: Error) => e,
    );
    if (broke) child.kill();
    const code = await ended;
    return { code: broke && code === 0 ? -1 : code, stdout: out.stdout, stderr: out.stderr || (broke?.message ?? '') };
  } finally {
    clearTimeout(timer);
  }
}
