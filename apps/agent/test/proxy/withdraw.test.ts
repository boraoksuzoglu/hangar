// A site taken off the proxy before something replaces it: nginx applies a
// site list later, through its host helper (host/nginx/hangar-nginx-sync),
// so a sync that returned is not a withdrawal. confirmWithdrawn waits for
// the helper's report of a reload from that list (or a newer one); a failed
// reload or no report in time fails. Caddy's reload is synchronous: the
// configuration it last loaded says. Stand-ins: nginx, systemctl, curl,
// flock, getent, certbot, sleep and rm for the helper (flags in the temp
// home: nginx-t-fails, reload-fails, reload-not-applied (the reload is
// signalled but nginx keeps the old configuration), retrigger, die-after-rm
// (the run is killed right after it removed a site file)); "running" holds
// the generation the running nginx answers with. docker for Caddy
// (caddy-reload-fails).

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-withdraw-'));
const bin = path.join(home, 'bin');
const flag = (name: string) => path.join(home, name);
process.env.HANGAR_HOME = home;
fs.mkdirSync(bin);
const stub = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
const ROOT = path.join(home, 'proxy', 'nginx');
stub(
  'nginx',
  `#!/bin/sh
case "$1" in
  -v) echo "nginx version: nginx/1.26.0" >&2 ;;
  -t) if [ -f "${flag('nginx-t-fails')}" ]; then echo "nginx: [emerg] unknown directive in /etc/nginx/x.conf" >&2; exit 1; fi ;;
esac
exit 0
`,
);
stub(
  'systemctl',
  `#!/bin/sh
echo "$*" >> "${flag('systemctl.log')}"
if [ -f "${flag('retrigger')}" ]; then rm -f "${flag('retrigger')}"; echo "2999-01-01T00:00:00.000Z" > "${ROOT}/trigger"; fi
if [ -f "${flag('reload-fails')}" ]; then echo "Job for nginx.service failed." >&2; exit 1; fi
# The master takes the configuration on disk, unless it rejects it (and still returns 0 here).
if [ "$1" = reload ] && [ ! -f "${flag('reload-not-applied')}" ]; then
  sed -n 's/.*return 200 "//p' "${ROOT}/sites/hangar-generation.conf" 2>/dev/null | sed 's/";$//' > "${flag('running')}"
fi
exit 0
`,
);
stub(
  'curl',
  `#!/bin/sh
case "$*" in
  *hangar-generation*) [ -f "${flag('running')}" ] && cat "${flag('running')}"; exit 0 ;;
esac
exit 7
`,
);
stub('sleep', '#!/bin/sh\nexit 0\n');
stub(
  'rm',
  `#!/bin/sh
/bin/rm "$@"
case "$*" in
  *"/sites/"*.conf*) if [ -f "${flag('die-after-rm')}" ]; then /bin/rm -f "${flag('die-after-rm')}"; kill -9 $PPID; fi ;;
esac
`,
);
stub('flock', '#!/bin/sh\nexit 0\n');
stub('getent', '#!/bin/sh\nexit 2\n');
stub('certbot', '#!/bin/sh\nexit 1\n');
stub(
  'docker',
  `#!/bin/sh
case "$*" in
  *" reload "*) if [ -f "${flag('caddy-reload-fails')}" ]; then echo "loading new config: listen tcp :443: bind" >&2; exit 1; fi ;;
esac
exit 0
`,
);
process.env.PATH = `${bin}:${process.env.PATH}`;

const HELPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../host/nginx/hangar-nginx-sync');
const { syncSites, confirmWithdrawn } = await import('../../src/proxy/nginx.ts');
const { syncCaddy, caddyWithdrawn } = await import('../../src/proxy/caddy.ts');

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const SITES = path.join(ROOT, 'sites');
const keep = { domain: 'keep.example.com', kind: 'app' as const, port: 3000, slug: 'keep' };
const set = (f: string, on: boolean) => (on ? fs.writeFileSync(flag(f), '') : fs.rmSync(flag(f), { force: true }));
// A site the server's nginx served before (the list it got when it connected).
const installed = (d: string) => {
  fs.mkdirSync(SITES, { recursive: true });
  fs.writeFileSync(path.join(SITES, `${d}.conf`), 'server {}\n');
};
const helper = () => {
  const r = spawnSync('sh', [HELPER], {
    env: { ...process.env, HANGAR_HOME: home, HANGAR_NGINX_ACME_WEBROOT: path.join(home, 'webroot') },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return r;
};
const applied = () => fs.readFileSync(path.join(ROOT, 'applied'), 'utf8').trim().split('\t');
const trigger = () => fs.readFileSync(path.join(ROOT, 'trigger'), 'utf8').trim();
const reloads = () =>
  fs.existsSync(flag('systemctl.log'))
    ? fs
        .readFileSync(flag('systemctl.log'), 'utf8')
        .split('\n')
        .filter((l) => l === 'reload nginx').length
    : 0;
const settled = (p: Promise<unknown>) => {
  const s = { done: false };
  p.then(
    () => (s.done = true),
    () => (s.done = true),
  );
  return s;
};

test('nginx: the start waits until the helper reloaded without the withdrawn site', async () => {
  installed('gone.example.com');
  await syncSites([keep]);
  const want = trigger();
  // The sync returned, but the old site is still installed and served.
  const wait = confirmWithdrawn(['gone.example.com'], 10_000, 50);
  const s = settled(wait);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(s.done, false, 'no confirmation before the helper ran');
  assert.ok(fs.existsSync(path.join(SITES, 'gone.example.com.conf')));
  const before = reloads();
  helper();
  assert.deepEqual(await wait, { confirmed: true, at: applied()[1] });
  assert.equal(fs.existsSync(path.join(SITES, 'gone.example.com.conf')), false);
  assert.ok(reloads() > before, 'nginx reloaded'); // (and for the shared default server, on this first run)
  assert.equal(applied()[0], 'ok');
  assert.equal(applied()[2], want, 'the report names the list it ran from');
});

test('nginx: a failed reload is no withdrawal; it is tried again until it succeeds', async () => {
  installed('gone2.example.com');
  await syncSites([keep]);
  set('nginx-t-fails', true);
  try {
    helper();
  } finally {
    set('nginx-t-fails', false);
  }
  // The file is gone, but nginx still serves what it loaded before.
  assert.equal(fs.existsSync(path.join(SITES, 'gone2.example.com.conf')), false);
  assert.equal(applied()[0], 'error');
  await assert.rejects(
    confirmWithdrawn(['gone2.example.com'], 2000, 50),
    /nginx: nginx did not reload without the removed sites: nginx -t failed: nginx: \[emerg\] unknown directive/,
  );
  // systemctl's reload fails: the same.
  await syncSites([keep]);
  set('reload-fails', true);
  try {
    helper();
  } finally {
    set('reload-fails', false);
  }
  await assert.rejects(
    confirmWithdrawn(['gone2.example.com'], 2000, 50),
    /systemctl reload nginx failed: Job for nginx\.service failed/,
  );
  // The next run reloads although nothing is left to remove.
  await syncSites([keep]);
  const before = reloads();
  helper();
  assert.equal(reloads(), before + 1);
  assert.equal((await confirmWithdrawn(['gone2.example.com'], 2000, 50)).confirmed, true);
  // And then no more.
  await syncSites([keep]);
  helper();
  assert.equal(reloads(), before + 1);
  assert.equal(applied()[3], 'nothing to remove');
});

test('nginx: no report from this list in time, or the site still listed, is no withdrawal', async () => {
  installed('gone3.example.com');
  await syncSites([keep]); // the helper does not run (stopped, or busy elsewhere)
  await assert.rejects(
    confirmWithdrawn(['gone3.example.com'], 300, 50),
    /did not confirm within 0 s that it no longer serves gone3\.example\.com: the host helper last ran from an older site list/,
  );
  // A report from this list that says ok while the file is still there (it is not the helper's) is not taken.
  fs.writeFileSync(path.join(ROOT, 'applied'), `ok\t2026-12-12T00:00:00Z\t${trigger()}\treloaded\n`);
  await assert.rejects(confirmWithdrawn(['gone3.example.com'], 300, 50), /these sites are still installed/);
  await assert.rejects(confirmWithdrawn(['keep.example.com'], 300, 50), /still in this server's site list/);
  await assert.rejects(confirmWithdrawn(['../x'], 300, 50), /invalid domain/);
  helper();
  assert.equal((await confirmWithdrawn(['gone3.example.com'], 300, 50)).confirmed, true);
});

test('nginx: a reload that is signalled but not taken up by nginx is no withdrawal', async () => {
  installed('gone5.example.com');
  await syncSites([keep]);
  set('reload-not-applied', true); // systemctl returns 0; the master keeps the old configuration
  try {
    helper();
  } finally {
    set('reload-not-applied', false);
  }
  assert.equal(applied()[0], 'error');
  await assert.rejects(
    confirmWithdrawn(['gone5.example.com'], 2000, 50),
    /the reload was signalled, but nginx did not start serving the new configuration/,
  );
  assert.ok(fs.existsSync(path.join(ROOT, '.reload-pending')), 'tried again on the next run');
  await syncSites([keep]);
  helper();
  assert.equal(applied()[3], 'reloaded');
  assert.equal((await confirmWithdrawn(['gone5.example.com'], 2000, 50)).confirmed, true);
  assert.equal(fs.existsSync(path.join(ROOT, '.reload-pending')), false);
  // The generation file is not a site: never removed as one.
  assert.ok(fs.existsSync(path.join(SITES, 'hangar-generation.conf')));
  // It answers on a Unix socket only: no TCP listen, so it can never serve a
  // public request or become the default server of a port.
  const gen = fs.readFileSync(path.join(SITES, 'hangar-generation.conf'), 'utf8');
  const listens = [...gen.matchAll(/^\s*listen\s+([^;]+);/gm)].map((m) => m[1].trim());
  assert.deepEqual(listens, ['unix:/run/hangar-nginx-generation.sock']);
});

test('nginx: a run killed after removing a site leaves the reload for the next one', async () => {
  installed('gone6.example.com');
  await syncSites([keep]);
  set('die-after-rm', true);
  const killed = spawnSync('sh', [HELPER], {
    env: { ...process.env, HANGAR_HOME: home, HANGAR_NGINX_ACME_WEBROOT: path.join(home, 'webroot') },
    encoding: 'utf8',
  });
  set('die-after-rm', false);
  assert.notEqual(killed.status, 0, 'the run was cut off');
  assert.equal(fs.existsSync(path.join(SITES, 'gone6.example.com.conf')), false, 'the file was removed');
  // The next run has nothing left to remove, but nginx was never reloaded.
  await syncSites([keep]);
  const before = reloads();
  helper();
  assert.equal(reloads(), before + 1, 'reloaded');
  assert.equal(applied()[3], 'reloaded');
});

test('nginx: a trigger written while the helper runs makes it run again', async () => {
  installed('gone4.example.com');
  await syncSites([keep]);
  set('retrigger', true); // a sync during the reload
  helper();
  assert.equal(applied()[2], '2999-01-01T00:00:00.000Z', 'the second run reported the newer list');
  assert.equal(fs.existsSync(flag('retrigger')), false);
});

test('caddy: confirmed only by the configuration it loaded last', async () => {
  assert.throws(() => caddyWithdrawn(['a.example.com']), /was not loaded/);
  const site = (domain: string) => ({ domain, kind: 'app' as const, port: 3000, slug: 'a' });
  await syncCaddy([site('a.example.com')]);
  assert.throws(() => caddyWithdrawn(['a.example.com']), /still served: a\.example\.com/);
  assert.deepEqual(caddyWithdrawn(['b.example.com']), { confirmed: true });
  // The reload without it fails: Caddy runs the old configuration still.
  set('caddy-reload-fails', true);
  try {
    await assert.rejects(syncCaddy([]), /caddy reload failed/);
  } finally {
    set('caddy-reload-fails', false);
  }
  assert.throws(() => caddyWithdrawn(['a.example.com']), /was not loaded/);
  await syncCaddy([]);
  assert.deepEqual(caddyWithdrawn(['a.example.com']), { confirmed: true });
});
