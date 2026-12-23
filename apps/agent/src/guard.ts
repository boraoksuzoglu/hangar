// The failover guard: a container of its own on each of two paired servers
// (started by the agent, failover.ts). Apart from the agent, because an
// agent that crashed or is being updated could not stop anything.
//
// It listens on a unix socket for the agent and on one TCP port for the
// other server's guard (failover/link.ts).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { pipeline } from 'node:stream/promises';
import { timingSafeEqual } from 'node:crypto';
import { createGzip } from 'node:zlib';
import { startConfig } from './lib/config.ts';
import { bucketRecords } from './failover/bucket.ts';
import { dockerApi, PANEL } from './failover/docker.ts';
import { registryTooNew } from './failover/panel.ts';
import { guardSocket, projectFiles, store } from './failover/local.ts';
import { FailoverError, Runner } from './failover/run.ts';
import { sinceBoot } from './failover/store.ts';
import { log } from './lib/log.ts';

const { agentToken } = startConfig();
const config = store.config();
if (!config) {
  log.error('failover', 'this server is not paired');
  process.exit(1);
}

/** An image for the other server, so that both run exactly the same. */
async function sendImage(image: string, out: NodeJS.WritableStream) {
  const child = spawn('docker', ['save', image], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => (err = `${err}${d}`.slice(-2_000)));
  out.once('close', () => child.kill()); // the other side went away
  const ended = new Promise<number>((ok) => child.on('error', () => ok(-1)).on('close', (c) => ok(c ?? -1)));
  // Nothing is sent before it is clear that the image is there: the other
  // side then gets the reason instead of half a file.
  const first = await new Promise<boolean>((ok) => {
    child.stdout.once('readable', () => ok(child.stdout.readableLength > 0));
    child.stdout.once('end', () => ok(false));
  });
  if (!first) {
    await ended;
    throw new Error(err.trim().split('\n').pop() || 'the image could not be read');
  }
  await pipeline(
    child.stdout,
    createGzip({ level: 1 }),
    async function* (chunks) {
      yield* chunks;
      // Ends only if it is whole; otherwise the connection breaks off.
      if ((await ended) !== 0) throw new Error('the image could not be read to the end');
    },
    out,
  );
}

// The agent writes new access keys for the same bucket (failover.ts).
let s3 = JSON.stringify(config.s3);
let bucket = bucketRecords(config.s3);
const records = () => {
  const now = store.config()?.s3;
  if (now && JSON.stringify(now) !== s3) {
    s3 = JSON.stringify(now);
    bucket = bucketRecords(now);
  }
  return bucket;
};

const runner = new Runner({
  store,
  docker: dockerApi(),
  records: { get: (key) => records().get(key), put: (key, body, only) => records().put(key, body, only) },
  now: sinceBoot,
  sendImage,
  filesOf: projectFiles,
  unfit: (app, d) => (app === PANEL ? registryTooNew(d) : null),
});

const routes: Record<string, (body: Record<string, unknown>) => unknown> = {
  'GET /status': () => runner.status(),
  'POST /reload': () => runner.reload(),
  'POST /pause': (b) => runner.pause(String(b.app), Number(b.ms)),
  'POST /switch': (b) => runner.switchTo(String(b.group)),
  'POST /release': (b) => runner.guard.release(String(b.group)),
  'POST /retire': () => runner.guard.retire(),
  'POST /hold': (b) => runner.guard.hold(Number(b.ms)),
};

const wanted = Buffer.from(`Bearer ${agentToken}`);
const server = http.createServer(async (req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? null));
  };
  const got = Buffer.from(req.headers.authorization ?? '');
  if (got.length !== wanted.length || !timingSafeEqual(got, wanted)) return send(401, { error: 'unauthorized' });
  try {
    let raw = '';
    for await (const c of req) raw += c;
    const fn = routes[`${req.method} ${req.url}`];
    if (!fn) return send(404, { error: 'unknown request' });
    send(200, await fn(raw ? JSON.parse(raw) : {}));
  } catch (e) {
    send(e instanceof FailoverError ? 409 : 500, {
      error: (e as Error).message,
      ...(e instanceof FailoverError ? { code: e.code, params: { detail: e.message } } : {}),
    });
  }
});
server.requestTimeout = 0;

// A failure nobody expected must not end the guard: the next tick goes on,
// and without a permission it stops what it has to stop.
process.on('uncaughtException', (e) => log.error('failover', `unexpected: ${e.stack ?? e}`));
process.on('unhandledRejection', (e) => log.error('failover', `unexpected: ${(e as Error)?.stack ?? e}`));

const socket = guardSocket();
fs.rmSync(socket, { force: true });
server.listen(socket, () => fs.chmodSync(socket, 0o600));
runner.run().then(
  () => log.info('failover', `guard running as ${config.me}, link on port ${config.listen.port}`),
  (e) => {
    log.error('failover', `the guard could not start: ${(e as Error).message}`);
    process.exit(1); // Docker starts it again
  },
);

for (const sig of ['SIGTERM', 'SIGINT'] as const)
  process.on(sig, () => {
    // What runs keeps running: the next guard goes on with the time left.
    runner.close();
    process.exit(0);
  });
