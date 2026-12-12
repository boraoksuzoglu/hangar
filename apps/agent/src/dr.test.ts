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
