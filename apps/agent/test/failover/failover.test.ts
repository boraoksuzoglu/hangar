// The agent's part of failover: who may start an app, what happens when the
// guard is gone, how certificates reach the server that stands by.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hgf-'));
process.env.HANGAR_HOME = HOME;
process.env.HANGAR_AGENT_TOKEN = 'zz-test-token';
process.env.HANGAR_AGENT_SOCKET = path.join(HOME, 'agent.sock');
process.env.HANGAR_PROXY_MODE = 'nginx';
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const { store, whileChanging, setDesired, restartPolicy, guardSocket } = await import('../../src/failover/local.ts');
const { guardArgs, watchGuard } = await import('../../src/failover/failover.ts');
const { certProblem, importCerts, copiedCert } = await import('../../src/failover/certs.ts');
const { agentConfig } = await import('../../src/lib/config.ts');
const { renderCaddyfile } = await import('../../src/proxy/caddy.ts');

const app = { container: 'hangar-app-web-1', port: 4001, workers: [], stopped: false, deploy: 1 };

/** A guard that answers `allowed` and remembers what it was asked. */
function fakeGuard(allowed: boolean, lease = Infinity) {
  const asked: { app: string; ms: number }[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    assert.equal(req.headers.authorization, 'Bearer zz-test-token');
    if (req.url === '/status') return res.end(JSON.stringify({ health: { lease, promise: null } }));
    asked.push(JSON.parse(raw));
    res.end(JSON.stringify({ protected: true, allowed }));
  });
  return new Promise<{ asked: typeof asked; close: () => void }>((ok) =>
    server.listen(guardSocket(), () => ok({ asked, close: () => server.close() })),
  );
}

test('an app without failover never asks for anything', async () => {
  assert.equal(restartPolicy('web'), 'unless-stopped');
  assert.equal(await whileChanging('web', async () => 'done'), 'done');
});

test('a protected app is changed only where it may run', async () => {
  store.saveDesired('web', app);
  assert.equal(restartPolicy('web'), 'no');
  let ran = false;
  const change = () => whileChanging('web', async () => void (ran = true));

  // Nobody can say whether it may run here: then it may not.
  await assert.rejects(change, { code: 'FAILOVER_GUARD_DOWN' });
  const no = await fakeGuard(false);
  await assert.rejects(change, { code: 'FAILOVER_NOT_HERE', status: 409 });
  no.close();
  assert.equal(ran, false);

  const yes = await fakeGuard(true);
  await change();
  assert.equal(ran, true);
  assert.deepEqual(
    yes.asked.map((a) => a.ms > 0),
    [true, false],
    'held off, then let go',
  );
  // A deploy is only over once it says what runs from then on ...
  yes.asked.length = 0;
  await whileChanging('web', async () => {}, false);
  assert.equal(yes.asked.length, 1);
  await setDesired('web', { container: 'hangar-app-web-2', deploy: 2 });
  assert.equal(yes.asked.at(-1)!.ms, 0);
  assert.equal(store.desired('web')!.deploy, 2);
  // ... or when it failed.
  yes.asked.length = 0;
  await assert.rejects(
    whileChanging('web', () => Promise.reject(new Error('build failed')), false),
    /build failed/,
  );
  assert.equal(yes.asked.at(-1)!.ms, 0);
  yes.close();
});

test('with the guard gone the agent ends what may no longer run', async () => {
  const boxes = [
    { name: 'hangar-app-web-2', app: 'web', running: true },
    { name: 'hangar-wrk-web-q', app: 'web', running: false },
  ];
  const killed: string[] = [];
  const docker = { list: async () => boxes, kill: async (n: string) => void killed.push(n) } as never;
  await watchGuard(1e9, docker); // not paired
  store.saveConfig({
    groups: [{ id: 'g1', home: 'a', data: false, domains: [], apps: [{ slug: 'web', ports: [4001], health: '/' }] }],
  } as never);
  store.saveState({ ok: 1_000_000 });
  await watchGuard(1_020_000, docker);
  assert.deepEqual(killed, []);
  // It has one, but could not write that down (a full disk).
  const guard = await fakeGuard(true, 5_000);
  await watchGuard(1_200_000, docker);
  assert.deepEqual(killed, []);
  guard.close();
  await watchGuard(1_200_000, docker);
  assert.deepEqual(killed, ['hangar-app-web-2']);
});

test('the guard gets no secret on its command line and no more rights than it needs', () => {
  const args = guardArgs('sha256:abc', '/var/lib/docker/volumes');
  assert.ok(!args.join(' ').includes('zz-test-token'));
  assert.ok(!args.includes('--privileged'));
  assert.ok(args.includes('no-new-privileges') && args.includes('--read-only'));
});

const cert = (name: string, days: number) => {
  const [key, crt] = [path.join(HOME, 'k.pem'), path.join(HOME, 'c.pem')];
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', String(days)].concat([
      '-subj',
      `/CN=${name}`,
      '-addext',
      `subjectAltName=DNS:${name}`,
    ]),
    { stdio: 'ignore' },
  );
  return { crt: fs.readFileSync(crt, 'utf8'), key: fs.readFileSync(key, 'utf8') };
};

test('certificates for the server that stands by', async () => {
  const [one, two, other] = [cert('app.example.com', 60), cert('app.example.com', 80), cert('b.example.com', 60)];
  assert.equal(certProblem('app.example.com', one), null);
  assert.match(certProblem('app.example.com', other)!, /cover/);
  assert.match(certProblem('app.example.com', { crt: one.crt, key: two.key })!, /key/);
  const days = (n: number) => Date.now() + n * 86_400_000;
  assert.match(certProblem('app.example.com', one, days(54))!, /soon/);
  // A short-lived one is used for most of its life.
  const short = cert('app.example.com', 3);
  assert.equal(certProblem('app.example.com', short), null);
  assert.match(certProblem('app.example.com', short, days(2.8))!, /soon/);

  assert.equal((await importCerts({ certs: { 'app.example.com': one } })).changed, true);
  const first = await copiedCert('app.example.com');
  const external = path.join(HOME, 'proxy/nginx/external/app.example.com');
  assert.ok(fs.readFileSync(external, 'utf8').includes(`${first}.crt`));
  assert.equal((await importCerts({ certs: { 'app.example.com': one } })).changed, false);

  // Renewed over there: another file name, or the proxy would not read it again.
  await importCerts({ certs: { 'app.example.com': two } });
  assert.notEqual(await copiedCert('app.example.com'), first);
  // One that is broken does not replace one that works.
  const r = await importCerts({ certs: { 'app.example.com': other } });
  assert.ok(r.rejected['app.example.com']);
  assert.ok(await copiedCert('app.example.com'));
  // No longer protected.
  await importCerts({ certs: {} });
  assert.equal(await copiedCert('app.example.com'), null);
  await assert.rejects(importCerts({ certs: { '../x': one } }), /invalid domain/);
});

test('caddy: its own certificate, back from the other server, is not used as a copy', async () => {
  const [own, renewed] = [cert('own.example.com', 60), cert('own.example.com', 80)];
  // `docker exec caddy find|cat` on a folder instead of the container.
  const [bin, data] = [path.join(HOME, 'bin'), path.join(HOME, 'caddy-data')];
  for (const d of [bin, data]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(data, 'own.example.com.crt'), own.crt);
  fs.writeFileSync(path.join(data, 'own.example.com.key'), own.key);
  const shim = `#!/bin/sh\nshift 2\n[ "$1" = find ] && { shift 2; exec find '${data}' "$@"; }\nexec "$@"\n`;
  fs.writeFileSync(path.join(bin, 'docker'), shim, { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = `${bin}:${PATH}`;
  agentConfig().proxyMode = 'caddy';
  try {
    const r = await importCerts({ certs: { 'own.example.com': own } });
    assert.deepEqual([r.have, await copiedCert('own.example.com')], [['own.example.com'], null]);
    await importCerts({ certs: { 'own.example.com': renewed } });
    assert.ok(await copiedCert('own.example.com'), 'one that was renewed over there is');
    assert.equal((await importCerts({ certs: { 'own.example.com': own } })).changed, true);
    assert.equal(await copiedCert('own.example.com'), null);
  } finally {
    process.env.PATH = PATH;
    agentConfig().proxyMode = 'nginx';
  }
});

test('caddy serves a copied certificate instead of requesting one', () => {
  const site = { domain: 'app.example.com', kind: 'app' as const, port: 4001, slug: 'web' };
  assert.ok(!renderCaddyfile([site]).includes('tls '));
  assert.match(
    renderCaddyfile([{ ...site, tls: 'app.example.com-0123456789ab' }]),
    /app\.example\.com \{\n\ttls \/etc\/caddy\/certs-in\/app\.example\.com-0123456789ab\.crt \/etc\/caddy\/certs-in\/app\.example\.com-0123456789ab\.key\n/,
  );
});
