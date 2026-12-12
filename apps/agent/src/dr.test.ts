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

const stage = (...args: string[]) =>
  spawnSync(process.execPath, [path.join(import.meta.dirname, 'dr.ts'), 'stage', ...args], {
    env: { ...process.env, HANGAR_HOME: home, PATH: `${bin}:${process.env.PATH}` },
    encoding: 'utf8',
  });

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
  spawnSync(process.execPath, [path.join(import.meta.dirname, 'dr.ts'), ...args], {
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
  assert.match(stage('--force').stderr, /stopped while installing/, 'no new stage over an unfinished install');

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
  assert.equal(drRun('pending').stdout.trim(), 'no');
  assert.ok(!fs.existsSync(data('.restore-installing')));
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
