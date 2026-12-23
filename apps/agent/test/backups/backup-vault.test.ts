// Vault's key and project backups (vault-key.ts): a key that cannot be read
// is never taken for "no key" while Vault holds secrets (or when that cannot
// be told), the manifest says whether the key is in the backup, and a
// restore and a verification hold the backup to that. Stand-ins: docker
// (the project's db container), age (marks what it encrypts), tar and
// rclone (a folder as the bucket).
// Flags in the temp home: vault-key (the key file's contents), docker-down
// (reading the key and listing its folder fail as Docker does),
// vault-secrets (Vault's secret count; "?": the query fails).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-backup-vault-'));
const bin = path.join(home, 'bin');
const bucket = path.join(home, 'bucket');
const flag = (name: string) => path.join(home, name);
process.env.HANGAR_HOME = home;
delete process.env.HANGAR_BACKUP_AGE_RECIPIENT;
fs.mkdirSync(bin);
fs.mkdirSync(path.join(bucket, 'b'), { recursive: true });
fs.writeFileSync(
  path.join(bin, 'age'),
  `#!/bin/sh\n[ "$1" = "-r" ] && { printf 'FAKEAGE\\n'; exec cat; }\n[ "$1" = "-d" ] && { read -r m; [ "$m" = FAKEAGE ] || exit 1; exec cat; }\nexit 2\n`,
  { mode: 0o755 },
);
fs.writeFileSync(path.join(bin, 'tar'), '#!/bin/sh\ncat >/dev/null 2>&1; printf TAR\n', { mode: 0o755 });
fs.writeFileSync(
  path.join(bin, 'rclone'),
  `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const bucket = ${JSON.stringify(bucket)};
const args = process.argv.slice(2), cmd = args[0], key = (a) => path.join(bucket, a.replace(/^hb:/, ''));
if (cmd === 'rcat') {
  const f = key(args[1]);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const chunks = [];
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => fs.writeFileSync(f, Buffer.concat(chunks)));
} else if (cmd === 'cat') {
  const f = key(args[1]);
  if (!fs.existsSync(f)) { process.stderr.write('object not found'); process.exit(3); }
  process.stdout.write(fs.readFileSync(f));
} else process.exit(2);
`,
  { mode: 0o755 },
);
fs.writeFileSync(
  path.join(bin, 'docker'),
  `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const home = ${JSON.stringify(home)};
const args = process.argv.slice(2), has = (f) => fs.existsSync(path.join(home, f));
process.stdin.resume();
const out = (s) => { process.stdout.write(s); process.exit(0); };
if (args.includes('ps')) out('{"Service":"db","State":"running"}\\n');
if (args.includes('cat') || args.includes('ls')) {
  if (has('docker-down')) { process.stderr.write('Error response from daemon: container is restarting'); process.exit(1); }
  if (args.includes('ls')) out(has('vault-key') ? 'pgsodium_root.key\\n' : '');
  if (!has('vault-key')) { process.stderr.write('cat: No such file or directory'); process.exit(1); }
  out(fs.readFileSync(path.join(home, 'vault-key')));
}
const i = args.indexOf('-tAc');
if (i >= 0) {
  const sql = args[i + 1];
  if (/to_regclass/.test(sql)) out('t\\n');
  if (/from vault\\.secrets$/.test(sql)) {
    const n = has('vault-secrets') ? fs.readFileSync(path.join(home, 'vault-secrets'), 'utf8').trim() : '0';
    if (n === '?') process.exit(2);
    out(n + '\\n');
  }
  out('{}\\n');
}
if (args.includes('pg_dump')) out('PGDMP');
if (args.includes('pg_dumpall')) out('-- roles\\n');
if (args[0] === 'run') { process.stderr.write('no Docker here'); process.exit(1); }
process.exit(0);
`,
  { mode: 0o755 },
);
process.env.PATH = `${bin}:${process.env.PATH}`;
fs.mkdirSync(path.join(home, 'config'));
fs.writeFileSync(
  path.join(home, 'config', 'backup.env'),
  [
    'BACKUP_S3_ENDPOINT=https://s3.example.com',
    'BACKUP_S3_BUCKET=b',
    'BACKUP_S3_ACCESS_KEY_ID=k',
    'BACKUP_S3_SECRET_ACCESS_KEY=s',
    `BACKUP_AGE_RECIPIENT=age1${'q'.repeat(58)}`,
    '',
  ].join('\n'),
);
const proj = path.join(home, 'projects', 'demo');
fs.mkdirSync(proj, { recursive: true });
fs.writeFileSync(path.join(proj, '.env'), 'HANGAR_SLUG=demo\n');
fs.writeFileSync(path.join(proj, 'hangar.override.yml'), '');

const { backupProject, restoreProject } = await import('../../src/backups/backup.ts');
const { verifyProjectBackup } = await import('../../src/backups/verify.ts');

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

// 64 hex digits, built (not a literal that looks like a real key).
const KEY = Array.from({ length: 64 }, (_, i) => ((i * 3) % 16).toString(16)).join('');
const IDENTITY = 'AGE-SECRET-KEY-1X';
const set = (f: string, text: string | null) =>
  text === null ? fs.rmSync(flag(f), { force: true }) : fs.writeFileSync(flag(f), text);
const reset = () => ['vault-key', 'docker-down', 'vault-secrets'].forEach((f) => set(f, null));
const backupsIn = () =>
  fs.existsSync(path.join(bucket, 'b', 'demo'))
    ? fs.readdirSync(path.join(bucket, 'b', 'demo'), { recursive: true }).map(String)
    : [];
// One backup folder per second.
const nextSecond = () => new Promise((r) => setTimeout(r, 1100));
const objectOf = (prefix: string, name: string) => path.join(bucket, 'b', prefix, name);

test("a backup fails when Vault's key cannot be read and Vault holds secrets, or that is unknown", async () => {
  reset();
  set('docker-down', '');
  set('vault-secrets', '2');
  await assert.rejects(backupProject('demo'), /Vault's key .* could not be read .*Vault holds 2 secret\(s\).*not made/);
  set('vault-secrets', '?');
  await assert.rejects(backupProject('demo'), /it could not be checked whether Vault holds secrets/);
  assert.deepEqual(backupsIn(), [], 'nothing uploaded, no manifest');
  // A key file that is not a key is not "no key" either.
  reset();
  set('vault-key', 'not a key\n');
  set('vault-secrets', '1');
  await assert.rejects(backupProject('demo'), /is not a key this Hangar knows/);
  assert.deepEqual(backupsIn(), []);
});

test('a missing key file is not "no key" while Vault holds secrets (Postgres keeps the key it loaded)', async () => {
  reset(); // no key file: the folder lists without it
  set('vault-secrets', '2');
  await assert.rejects(backupProject('demo'), /Vault's key .* is missing, and Vault holds 2 secret\(s\).*not made/);
  set('vault-secrets', '?');
  await assert.rejects(backupProject('demo'), /is missing, and it could not be checked whether Vault holds secrets/);
  assert.deepEqual(backupsIn(), [], 'nothing uploaded, no manifest');
});

test("a backup says in its manifest whether it carries Vault's key", async () => {
  reset();
  set('vault-key', `${KEY}\n`);
  const withKey = await backupProject('demo');
  assert.equal(withKey.vaultKey, true);
  assert.ok('vault-key.age' in withKey.objects);
  assert.equal(fs.readFileSync(objectOf(withKey.prefix, 'vault-key.age'), 'utf8'), `FAKEAGE\n${KEY}`);
  const stored = JSON.parse(fs.readFileSync(objectOf(withKey.prefix, 'manifest.json'), 'utf8'));
  assert.equal(stored.vaultKey, true);

  // No key file (confirmed: the folder lists without it) and no secret: nothing to carry.
  await nextSecond();
  reset();
  const none = await backupProject('demo');
  assert.equal(none.vaultKey, false);
  assert.ok(!('vault-key.age' in none.objects));

  // Unreadable, but Vault holds no secret: nothing depends on it.
  await nextSecond();
  set('docker-down', '');
  set('vault-secrets', '0');
  const noSecrets = await backupProject('demo');
  assert.equal(noSecrets.vaultKey, false);
});

test('a restore and a verification fail when the declared Vault key is missing or not a key', async () => {
  reset();
  await nextSecond();
  set('vault-key', `${KEY}\n`);
  const b = await backupProject('demo');
  reset();
  const input = {
    source: b.prefix,
    identity: IDENTITY,
    gwPort: 54321,
    publicUrl: 'https://restored.example.com',
    keepKeys: true,
  };
  const target = path.join(home, 'projects', 'restored');
  const vaultCheck = async () =>
    (await verifyProjectBackup({ source: b.prefix, identity: IDENTITY })).checks.find((c) => c.name === 'vault key');

  // Intact: the verification says so (its database part fails here: no Docker).
  assert.deepEqual(await vaultCheck(), { name: 'vault key', ok: true, detail: "Vault's key is present" });

  // Not a key.
  fs.writeFileSync(objectOf(b.prefix, 'vault-key.age'), 'FAKEAGE\nnot-a-key');
  await assert.rejects(
    restoreProject('restored', input),
    /says it carries Vault's key, but vault-key\.age is not a valid key/,
  );
  assert.ok(!fs.existsSync(target), 'nothing made');
  assert.equal((await vaultCheck())?.ok, false);

  // Gone from the bucket: the manifest still says it is there.
  fs.rmSync(objectOf(b.prefix, 'vault-key.age'));
  await assert.rejects(
    restoreProject('restored', input),
    /says it carries Vault's key, but vault-key\.age could not be read/,
  );
  assert.ok(!fs.existsSync(target), 'nothing made');
  const c = await vaultCheck();
  assert.equal(c?.ok, false);
  assert.match(c?.detail ?? '', /could not be read/);
  const v = await verifyProjectBackup({ source: b.prefix, identity: IDENTITY });
  assert.equal(v.ok, false);
});
