// restore-all's stage step (dr.ts stage): it changes nothing on the server
// (the storage settings wait until install), and with --at it shows which
// backup each project and service would come from, never a newer one. age,
// age-keygen and rclone are stand-ins (a bucket in a local folder).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-drstage-'));
const bin = path.join(home, 'bin');
const bucket = path.join(home, 'bucket', 'b');
fs.mkdirSync(bin);
fs.mkdirSync(bucket, { recursive: true });
fs.writeFileSync(
  path.join(bin, 'age'),
  `#!/bin/sh
if [ "$1" = "-d" ]; then IFS= read -r h; [ "$h" = FAKEAGE ] || exit 1; exec cat; fi
exit 2
`,
  { mode: 0o755 },
);
fs.writeFileSync(path.join(bin, 'age-keygen'), `#!/bin/sh\necho age1${'q'.repeat(58)}\n`, { mode: 0o755 });
fs.writeFileSync(
  path.join(bin, 'rclone'),
  `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const root = ${JSON.stringify(path.dirname(bucket))};
const args = process.argv.slice(2);
const target = path.join(root, args[args.length - 1].replace(/^hb:/, ''));
if (args[0] === 'lsf') { console.log(fs.readdirSync(target).join('\\n')); process.exit(0); }
if (args[0] === 'cat') { fs.createReadStream(target).pipe(process.stdout); }
else if (args[0] === 'lsjson') {
  if (!fs.existsSync(target)) { console.error('directory not found'); process.exit(3); }
  const out = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else out.push(JSON.stringify({ Path: path.relative(target, f), Size: 1, ModTime: '2026-12-10T00:30:00Z' })); } };
  walk(target);
  console.log('[\\n' + out.join(',\\n') + '\\n]');
} else process.exit(2);
`,
  { mode: 0o755 },
);

// A registry with one project and one service, its backup, and theirs.
const reg = path.join(home, 'reg');
fs.mkdirSync(path.join(reg, 'data'), { recursive: true });
const db = new DatabaseSync(path.join(reg, 'data', 'registry-backup.db'));
db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY);
  CREATE TABLE projects (slug TEXT, server_id INTEGER); CREATE TABLE services (slug TEXT, server_id INTEGER);
  CREATE TABLE apps (slug TEXT, server_id INTEGER); CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT INTO users DEFAULT VALUES; INSERT INTO projects VALUES ('demo', NULL); INSERT INTO services VALUES ('cache', NULL);`);
db.close();
const put = (key: string, body: Buffer | string) => {
  fs.mkdirSync(path.dirname(path.join(bucket, key)), { recursive: true });
  fs.writeFileSync(path.join(bucket, key), body);
};
const tar = execFileSync('tar', ['-C', reg, '-cf', '-', 'data']);
for (const at of ['2026-12-10/003012Z', '2026-12-11/003012Z'])
  put(`_hangar/${at}/hangar.tar.age`, Buffer.concat([Buffer.from('FAKEAGE\n'), tar]));
for (const at of ['2026-12-09/003000Z', '2026-12-10/003000Z', '2026-12-11/003000Z']) {
  for (const f of ['db.dump.age', 'storage.tar.age', 'config.tar.age', 'manifest.json']) put(`demo/${at}/${f}`, 'x');
  put(`_services/cache/${at}/manifest.json`, '{}');
}
const W = path.join(home, 'restore');
fs.mkdirSync(W);
fs.writeFileSync(
  path.join(W, 'target.env'),
  'BACKUP_S3_ENDPOINT=https://s3.example.com\nBACKUP_S3_BUCKET=b\nBACKUP_S3_ACCESS_KEY_ID=k\nBACKUP_S3_SECRET_ACCESS_KEY=s\n',
);
fs.writeFileSync(path.join(W, 'identity'), 'AGE-SECRET-KEY-1GOOD\n');
const targetEnv = fs.readFileSync(path.join(W, 'target.env'), 'utf8');

const stage = (...args: string[]) => {
  // ./hangar removes both when it ends: given again, as restore-all does.
  fs.writeFileSync(path.join(W, 'target.env'), targetEnv);
  fs.writeFileSync(path.join(W, 'identity'), 'AGE-SECRET-KEY-1GOOD\n');
  return spawnSync(process.execPath, [path.join(import.meta.dirname, '../src/dr.ts'), 'stage', ...args], {
    env: { ...process.env, HANGAR_HOME: home, PATH: `${bin}:${process.env.PATH}` },
    encoding: 'utf8',
  });
};

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('stage changes nothing but the staging area; --at shows a plan of that moment', () => {
  const r = stage('--at', '2026-12-10/003012Z');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.from, '_hangar/2026-12-10/003012Z');
  assert.equal(out.pointInTime, '2026-12-10/003012Z');
  assert.deepEqual(out.plan, {
    projects: { demo: 'demo/2026-12-10/003000Z' },
    services: { cache: '_services/cache/2026-12-10/003000Z' },
  });
  assert.ok(!fs.existsSync(path.join(home, 'config', 'backup.env')), 'the active settings are untouched');
  assert.match(fs.readFileSync(path.join(W, 'backup.env.staged'), 'utf8'), /BACKUP_S3_BUCKET=b/);
  assert.ok(fs.existsSync(path.join(W, 'hangar', 'data', 'registry-backup.db')));

  // Without --at: the newest of everything, and no plan.
  const latest = JSON.parse(stage().stdout);
  assert.equal(latest.from, '_hangar/2026-12-11/003012Z');
  assert.equal(latest.plan, undefined);
  assert.deepEqual(latest.projectsWithoutBackup, []);

  // Before any backup of them: named as missing.
  fs.mkdirSync(path.join(bucket, '_hangar', '2026-12-08', '003012Z'), { recursive: true });
  fs.copyFileSync(
    path.join(bucket, '_hangar', '2026-12-10', '003012Z', 'hangar.tar.age'),
    path.join(bucket, '_hangar', '2026-12-08', '003012Z', 'hangar.tar.age'),
  );
  const early = JSON.parse(stage('--at', '2026-12-08/003012Z').stdout);
  assert.deepEqual(early.projectsWithoutBackup, ['demo']);
  assert.deepEqual(early.servicesWithoutBackup, ['cache']);
  assert.match(stage('--at', 'friday').stderr, /--at must look like/);
});

// ---------------- install: recoverable at every step ----------------

const drRun = (...args: string[]) =>
  spawnSync(process.execPath, [path.join(import.meta.dirname, '../src/dr.ts'), ...args], {
    env: { ...process.env, HANGAR_HOME: home, PATH: `${bin}:${process.env.PATH}` },
    encoding: 'utf8',
  });
const REGISTRY = `CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT);
  CREATE TABLE projects (slug TEXT, server_id INTEGER, status TEXT, status_message TEXT NOT NULL DEFAULT '');
  CREATE TABLE services (slug TEXT, server_id INTEGER, status TEXT, status_message TEXT NOT NULL DEFAULT '');
  CREATE TABLE apps (slug TEXT, server_id INTEGER, status TEXT, active_port INTEGER, live_deployment_id INTEGER);
  CREATE TABLE deployments (id INTEGER PRIMARY KEY, status TEXT);
  CREATE TABLE sessions (id TEXT);
  CREATE TABLE backups (project_slug TEXT, status TEXT, prefix TEXT, finished_at TEXT);
  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);`;
const emails = (file: string) => {
  const d = new DatabaseSync(file, { readOnly: true });
  try {
    return (d.prepare('SELECT email FROM users ORDER BY id').all() as { email: string }[]).map((r) => r.email);
  } finally {
    d.close();
  }
};
const data = (f: string) => path.join(home, 'data', f);

test('install: what it replaces is saved first; an interrupted one is rolled back or finished', () => {
  // This server's own registry (--force: it is replaced), keys and settings.
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  const live = new DatabaseSync(data('hangar.db'));
  live.exec(REGISTRY + `INSERT INTO users (email) VALUES ('live@example.com');`);
  live.close();
  fs.writeFileSync(data('secret.key'), 'LIVE KEY');
  fs.writeFileSync(path.join(home, 'config', 'backup.env'), 'BACKUP_S3_BUCKET=live\n');
  fs.mkdirSync(path.join(home, 'apps', 'web', 'source'), { recursive: true });
  fs.writeFileSync(path.join(home, 'apps', 'web', 'env'), 'LIVE=1\n');
  fs.writeFileSync(path.join(home, 'apps', 'web', 'source', 'index.html'), 'live code');

  // The backup's registry: a stopped project, an app with its env and code.
  const full = path.join(home, 'full');
  fs.mkdirSync(path.join(full, 'data'), { recursive: true });
  const b = new DatabaseSync(path.join(full, 'data', 'registry-backup.db'));
  b.exec(
    REGISTRY +
      `INSERT INTO users (email) VALUES ('old@example.com');
       INSERT INTO projects VALUES ('demo', NULL, 'stopped', ''), ('far', 7, 'running', '');
       INSERT INTO services VALUES ('cache', NULL, 'running', '');
       INSERT INTO apps VALUES ('web', NULL, 'live', 55001, 3);
       INSERT INTO sessions VALUES ('s1');`,
  );
  b.close();
  fs.writeFileSync(path.join(full, 'data', 'secret.key'), 'BACKUP KEY');
  fs.mkdirSync(path.join(full, 'apps', 'web', 'source'), { recursive: true });
  fs.writeFileSync(path.join(full, 'apps', 'web', 'env'), 'FROM_BACKUP=1\n');
  fs.writeFileSync(path.join(full, 'apps', 'web', 'source', 'index.html'), 'backup code');
  put(
    '_hangar/2026-12-12/003012Z/hangar.tar.age',
    Buffer.concat([Buffer.from('FAKEAGE\n'), execFileSync('tar', ['-C', full, '-cf', '-', 'data', 'apps'])]),
  );
  const restage = () => {
    const r = stage('--force');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).from, '_hangar/2026-12-12/003012Z');
  };
  restage();

  // Interrupted after the registry and the keys were swapped (the apps'
  // folder cannot be written: a full disk, a kill).
  fs.chmodSync(path.join(home, 'apps', 'web'), 0o500);
  const cut = drRun('install');
  fs.chmodSync(path.join(home, 'apps', 'web'), 0o700);
  assert.notEqual(cut.status, 0);
  assert.deepEqual(emails(data('hangar.db')), ['old@example.com'], 'the new registry was already in place');
  assert.equal(fs.readFileSync(data('secret.key'), 'utf8'), 'BACKUP KEY');
  assert.ok(fs.existsSync(data('.restore-installing')), 'the core will not start on it');
  assert.equal(drRun('pending').stdout.trim(), 'yes');
  assert.match(stage('--force').stderr, /did not finish installing/, 'no new stage over an unfinished install');

  // Rolled back: everything as before, together.
  const rb = drRun('rollback');
  assert.equal(rb.status, 0, rb.stderr);
  assert.deepEqual(emails(data('hangar.db')), ['live@example.com']);
  assert.equal(fs.readFileSync(data('secret.key'), 'utf8'), 'LIVE KEY');
  assert.equal(fs.readFileSync(path.join(home, 'config', 'backup.env'), 'utf8'), 'BACKUP_S3_BUCKET=live\n');
  assert.equal(fs.readFileSync(path.join(home, 'apps', 'web', 'env'), 'utf8'), 'LIVE=1\n');
  assert.equal(fs.readFileSync(path.join(home, 'apps', 'web', 'source', 'index.html'), 'utf8'), 'live code');
  assert.ok(!fs.existsSync(data('.restore-installing')));
  assert.equal(drRun('pending').stdout.trim(), 'no');
  const firstCopy = /a copy stays in (\S+)\)/.exec(rb.stdout)![1];

  // Interrupted again, then finished: the saved copy is still the live
  // generation (not the half-installed one), and the result is complete.
  restage();
  fs.chmodSync(path.join(home, 'apps', 'web'), 0o500);
  const cut2 = drRun('install', '--rehearsal');
  fs.chmodSync(path.join(home, 'apps', 'web'), 0o700);
  assert.notEqual(cut2.status, 0);
  const done = drRun('install');
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stderr, /finishing the install interrupted/, cut2.stderr);
  const previous = /kept in (\S+)\)/.exec(done.stdout)![1];
  assert.deepEqual(emails(path.join(previous, 'data', 'hangar.db')), ['live@example.com']);
  assert.equal(fs.readFileSync(path.join(previous, 'data', 'secret.key'), 'utf8'), 'LIVE KEY');
  assert.equal(fs.readFileSync(path.join(previous, 'apps', 'web', 'source', 'index.html'), 'utf8'), 'live code');
  // In place: the core may start, but the install is not over (and can be
  // rolled back) until the core answered on it.
  assert.equal(drRun('pending').stdout.trim(), 'installed');
  assert.ok(!fs.existsSync(data('.restore-installing')));
  // What it was started with (the interrupted run's --rehearsal), for --resume.
  assert.equal(drRun('journal').stdout.trim(), 'installed 1 - _hangar/2026-12-12/003012Z');
  assert.match(drRun('install').stdout, /installed already/, 'a resume does not install it again');
  assert.equal(drRun('done').status, 0);
  assert.equal(drRun('pending').stdout.trim(), 'no');
  assert.ok(!fs.existsSync(data('hangar.db.restore')));
  assert.equal(fs.readFileSync(data('secret.key'), 'utf8'), 'BACKUP KEY');
  assert.match(fs.readFileSync(path.join(home, 'config', 'backup.env'), 'utf8'), /BACKUP_S3_BUCKET=b/);
  assert.equal(fs.readFileSync(path.join(home, 'apps', 'web', 'env'), 'utf8'), 'FROM_BACKUP=1\n');
  assert.equal(fs.readFileSync(path.join(home, 'apps', 'web', 'source', 'index.html'), 'utf8'), 'backup code');
  const reg2 = new DatabaseSync(data('hangar.db'), { readOnly: true });
  try {
    const status = (t: string) =>
      (reg2.prepare(`SELECT slug, status FROM ${t} ORDER BY slug`).all() as { slug: string; status: string }[]).map(
        (r) => `${r.slug}:${r.status}`,
      );
    assert.deepEqual(status('projects'), ['demo:restoring', 'far:running'], 'joined servers keep theirs');
    assert.deepEqual(status('apps'), ['web:restoring']);
    const kv = (k: string) => (reg2.prepare('SELECT value FROM kv WHERE key = ?').get(k) as { value: string })?.value;
    const marker = JSON.parse(kv('restore_all'));
    assert.equal(marker.from, '_hangar/2026-12-12/003012Z');
    // The backups chosen at stage time, and what was stopped, for dr apply.
    assert.deepEqual(marker.plan.projects, { demo: 'demo/2026-12-11/003000Z' });
    assert.deepEqual(marker.stopped, { projects: ['demo'], services: [] });
    // The interrupted run's --rehearsal holds for the run that finished it.
    assert.ok(kv('rehearsal'));
    assert.equal((reg2.prepare('SELECT count(*) AS n FROM sessions').get() as { n: number }).n, 0);
  } finally {
    reg2.close();
  }
  assert.match(drRun('rollback').stderr, /no install to roll back/);
  // Each install saved into a folder of its own; none was removed.
  assert.notEqual(previous, firstCopy);
  assert.deepEqual(emails(path.join(firstCopy, 'data', 'hangar.db')), ['live@example.com']);
});

test('install: the core may start once it is in place, and it can still be rolled back until it did', () => {
  // The backup brings back an app whose env file this server does not have,
  // and env files of a joined server; an earlier restore's are still waiting.
  fs.rmSync(path.join(home, 'apps', 'web', 'env'));
  const waiting = path.join(W, 'servers', 'edge', 'apps', 'old');
  fs.mkdirSync(waiting, { recursive: true });
  fs.writeFileSync(path.join(waiting, 'env'), 'FROM_AN_EARLIER_RESTORE=1\n');
  const full = path.join(home, 'full');
  fs.mkdirSync(path.join(full, 'servers', 'edge', 'apps', 'api'), { recursive: true });
  fs.writeFileSync(path.join(full, 'servers', 'edge', 'apps', 'api', 'env'), 'JOINED=1\n');
  put(
    '_hangar/2026-12-12/003012Z/hangar.tar.age',
    Buffer.concat([Buffer.from('FAKEAGE\n'), execFileSync('tar', ['-C', full, '-cf', '-', 'data', 'apps', 'servers'])]),
  );
  const live = emails(data('hangar.db'));
  assert.equal(stage('--force').status, 0);
  const ins = drRun('install');
  assert.equal(ins.status, 0, ins.stderr);
  assert.equal(drRun('pending').stdout.trim(), 'installed');
  assert.equal(fs.readFileSync(path.join(home, 'apps', 'web', 'env'), 'utf8'), 'FROM_BACKUP=1\n');
  assert.ok(fs.existsSync(path.join(W, 'servers', 'edge', 'apps', 'api', 'env')));
  // The core did not come up on it: rolled back.
  const rb = drRun('rollback');
  assert.equal(rb.status, 0, rb.stderr);
  assert.deepEqual(emails(data('hangar.db')), live);
  assert.ok(!fs.existsSync(path.join(home, 'apps', 'web', 'env')), 'an env file the app did not have is removed');
  assert.equal(
    fs.readFileSync(path.join(waiting, 'env'), 'utf8'),
    'FROM_AN_EARLIER_RESTORE=1\n',
    "an earlier restore's waiting env files are back",
  );
  assert.ok(!fs.existsSync(path.join(W, 'servers', 'edge', 'apps', 'api')));
  assert.equal(drRun('pending').stdout.trim(), 'no');
});

test('install: an error reading what it replaces is an error, never "not there"', () => {
  assert.equal(stage('--force').status, 0);
  const before = fs.readdirSync(W).filter((f) => f.startsWith('previous-')).length;
  fs.chmodSync(path.join(home, 'data'), 0o600);
  let r;
  try {
    r = drRun('install');
  } finally {
    fs.chmodSync(path.join(home, 'data'), 0o700);
  }
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /could not save the current registry.*nothing was changed.*cannot read/);
  assert.equal(drRun('pending').stdout.trim(), 'no');
  assert.equal(fs.readdirSync(W).filter((f) => f.startsWith('previous-')).length, before);
  assert.ok(fs.existsSync(path.join(W, 'hangar', 'data', 'registry-backup.db')), 'the staged copy is kept');
});

// ---------------- ./hangar restore-all --resume ----------------
// The root `hangar` script with stand-ins: docker runs dr.ts here (the
// agent) or answers for compose and the core; curl says the core answers;
// sleep does not wait.

// What the core's `cli.ts dr pending` answers (absent: "no").
const corePending = path.join(home, 'core-pending');
const repo = path.resolve(import.meta.dirname, '..', '..', '..');
const fakes = path.join(home, 'hangar-bin');
const calls = path.join(home, 'hangar-calls');
const hangar = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('sh', [path.join(repo, 'hangar'), 'restore-all', ...args], {
    env: { ...process.env, HANGAR_HOME: home, PATH: `${fakes}:${bin}:${process.env.PATH}`, ...env },
    encoding: 'utf8',
    input: '',
  });

test('restore-all --resume: a failed attempt keeps the staged copy, and it finishes as it was started', () => {
  fs.mkdirSync(fakes, { recursive: true });
  fs.writeFileSync(
    path.join(fakes, 'docker'),
    `#!/bin/sh
echo "$*" >> ${JSON.stringify(calls)}
if [ "$1" = exec ]; then
  while [ "$1" != node ]; do shift; done; shift
  case "$*" in
    *apps/agent/src/dr.ts*) cd ${JSON.stringify(repo)} && exec ${JSON.stringify(process.execPath)} "$@" ;;
    *"cli.ts dr pending"*) cat ${JSON.stringify(corePending)} 2>/dev/null || echo no; exit 0 ;;
    *cli.ts*) cat >/dev/null; echo "dr apply: ok"; exit 0 ;;
  esac
fi
exit 0
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(fakes, 'curl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(fakes, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(
    path.join(home, 'hangar.env'),
    'HANGAR_PROXY_MODE=none\nHANGAR_PANEL_URL=https://hangar.example.com\n',
  );

  // An install interrupted half-way (not a rehearsal, no --at).
  assert.equal(stage('--force').status, 0);
  fs.chmodSync(path.join(home, 'apps', 'web'), 0o500);
  const cut = drRun('install');
  fs.chmodSync(path.join(home, 'apps', 'web'), 0o700);
  assert.notEqual(cut.status, 0);
  assert.equal(drRun('pending').stdout.trim(), 'yes');

  // A wrong key file path: the resume stops, the staged copy stays.
  const wrongKey = hangar(['--resume'], { HANGAR_RESTORE_KEY: path.join(home, 'no-such-key') });
  assert.equal(wrongKey.status, 1, wrongKey.stderr);
  assert.match(wrongKey.stderr, /key file not found/);
  assert.ok(fs.existsSync(path.join(W, 'hangar', 'data', 'registry-backup.db')), 'the staged registry is kept');
  assert.ok(fs.existsSync(path.join(W, 'backup.env.staged')), 'the staged storage settings are kept');

  // Options that would change what is being finished are refused.
  const key = path.join(home, 'key.agekey');
  fs.writeFileSync(key, 'AGE-SECRET-KEY-1GOOD\n');
  for (const args of [
    ['--resume', '--rehearsal'],
    ['--resume', '--at', '2026-12-10/003012Z'],
  ]) {
    const r = hangar(args, { HANGAR_RESTORE_KEY: key });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /takes no --at, --force or --rehearsal/);
  }
  const asRehearsal = hangar(['--resume'], { HANGAR_RESTORE_KEY: key, HANGAR_REHEARSAL: '1' });
  assert.equal(asRehearsal.status, 2);
  assert.match(asRehearsal.stderr, /not a rehearsal/);
  assert.equal(drRun('pending').stdout.trim(), 'yes');

  // Finished: it says what it finishes, and the install ends once the core answered.
  const ok = hangar(['--resume'], { HANGAR_RESTORE_KEY: key });
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.match(ok.stdout, /Resuming the interrupted restore-all of _hangar\/2026-12-12\/003012Z: a real restore/);
  assert.doesNotMatch(ok.stdout, /REHEARSAL/);
  assert.equal(drRun('pending').stdout.trim(), 'no');
  assert.ok(!fs.existsSync(path.join(W, 'identity')), 'the key copy is removed');
});

test('install: a crash between "installed" and the guard removal is resumable', () => {
  assert.equal(stage('--force').status, 0);
  assert.equal(drRun('install').status, 0);
  // Cut off right after the journal said "installed": the guard is still there.
  fs.writeFileSync(data('.restore-installing'), 'restore-all is installing\n');
  assert.equal(drRun('pending').stdout.trim(), 'installed');
  // --resume finishes that phase (the core can start), then ends the install.
  const key = path.join(home, 'key.agekey');
  const r = hangar(['--resume'], { HANGAR_RESTORE_KEY: key });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.ok(!fs.existsSync(data('.restore-installing')), 'the core may start');
  assert.equal(drRun('pending').stdout.trim(), 'no');
});

test('rollback: cut off half-way, the core does not start, nothing but a rollback ends it, and it finishes', () => {
  assert.equal(stage('--force').status, 0);
  const live = emails(data('hangar.db'));
  const liveKey = fs.readFileSync(data('secret.key'), 'utf8');
  const ins = drRun('install');
  assert.equal(ins.status, 0, ins.stderr);
  assert.ok(!fs.existsSync(data('.restore-installing')), 'installed: the guard is gone');
  // The rollback stops after the registry went back, before the apps' env
  // files (a full disk, a kill).
  fs.chmodSync(path.join(home, 'apps', 'web'), 0o500);
  const cut = drRun('rollback');
  fs.chmodSync(path.join(home, 'apps', 'web'), 0o700);
  assert.notEqual(cut.status, 0);
  assert.deepEqual(emails(data('hangar.db')), live, 'the registry was already back');
  assert.ok(fs.existsSync(data('.restore-installing')), 'a mixed generation: the core must not start');
  assert.equal(drRun('pending').stdout.trim(), 'rollback');
  // Not finished the other way round, not started over.
  assert.match(drRun('install').stderr, /rollback of this install was interrupted/);
  assert.notEqual(drRun('done').status, 0);
  const key = path.join(home, 'key.agekey');
  for (const args of [['--resume'], []]) {
    const r = hangar(args, { HANGAR_RESTORE_KEY: key, HANGAR_YES: '1' });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /--rollback did not finish.*restore-all --rollback/);
  }
  assert.ok(fs.existsSync(data('.restore-installing')));

  // Run again: everything back, then the core may start.
  const journal = fs.readFileSync(path.join(W, 'install.json'), 'utf8');
  const rb = drRun('rollback');
  assert.equal(rb.status, 0, rb.stderr);
  assert.deepEqual(emails(data('hangar.db')), live);
  assert.equal(fs.readFileSync(data('secret.key'), 'utf8'), liveKey);
  assert.ok(!fs.existsSync(data('.restore-installing')));
  assert.equal(drRun('pending').stdout.trim(), 'no');

  // Cut off between the guard's removal and the journal's: everything was
  // back, so only the journal goes (nothing is copied over again).
  assert.equal(JSON.parse(journal).phase, 'rolling-back');
  fs.writeFileSync(path.join(W, 'install.json'), journal);
  fs.writeFileSync(data('secret.key'), 'WRITTEN SINCE');
  const end = drRun('rollback');
  assert.equal(end.status, 0, end.stderr);
  assert.equal(fs.readFileSync(data('secret.key'), 'utf8'), 'WRITTEN SINCE');
  assert.equal(drRun('pending').stdout.trim(), 'no');
  fs.writeFileSync(data('secret.key'), liveKey);
});

test('restore-all --resume after the install ended: only dr apply is left, and only while it waits', () => {
  const key = path.join(home, 'key.agekey');
  assert.equal(drRun('pending').stdout.trim(), 'no');
  try {
    // The install ended (done), dr apply never ran: the core's marker waits.
    fs.writeFileSync(corePending, 'waiting\n');
    fs.writeFileSync(calls, '');
    const r = hangar(['--resume'], { HANGAR_RESTORE_KEY: key });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /registry is in place; restoring the projects, services and apps/);
    const ran = fs.readFileSync(calls, 'utf8');
    assert.match(ran, /cli\.ts dr apply/);
    assert.doesNotMatch(ran, /dr\.ts install|stop core/, 'the registry is not installed again');

    // dr apply already started (and was cut off): not started a second time.
    fs.writeFileSync(corePending, 'applying\n');
    const twice = hangar(['--resume'], { HANGAR_RESTORE_KEY: key });
    assert.equal(twice.status, 1);
    assert.match(twice.stderr, /already started and was cut off/);

    fs.writeFileSync(corePending, 'no\n');
    const none = hangar(['--resume'], { HANGAR_RESTORE_KEY: key });
    assert.equal(none.status, 1);
    assert.match(none.stderr, /nothing to resume/);
  } finally {
    fs.rmSync(corePending, { force: true });
  }
});
