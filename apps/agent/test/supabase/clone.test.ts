// A project clone carries the source's Vault key into the copy before the
// data comes in (vault-key.ts), and says so when it could not. docker is a
// stand-in: it records "<project>: <args>", answers `ps` with a running db,
// prints the source's key for `cat`, keeps what `dd` reads, and answers the
// Vault checks from flags (vault-bad: the copy's secrets do not decrypt).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-clone-'));
const bin = path.join(home, 'bin');
const flag = (f: string) => path.join(home, f);
process.env.HANGAR_HOME = home;
fs.mkdirSync(bin);
fs.writeFileSync(
  path.join(bin, 'docker'),
  `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const home = ${JSON.stringify(home)}, at = (f) => path.join(home, f);
const args = process.argv.slice(2), a = args.join(' '), who = path.basename(process.cwd());
fs.appendFileSync(at('args.txt'), who + ': ' + a + '\\n');
const drain = (cb) => { process.stdin.on('data', () => {}); process.stdin.on('end', cb); };
if (args.includes('ps')) { console.log(JSON.stringify({ Service: 'db', State: 'running' })); process.exit(0); }
if (args.includes('cat')) {
  if (who !== 'src' || !fs.existsSync(at('src-key'))) process.exit(1);
  process.stdout.write(fs.readFileSync(at('src-key'))); process.exit(0);
}
if (args.includes('dd')) {
  const chunks = [];
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => fs.writeFileSync(at('written.txt'), Buffer.concat(chunks)));
  return;
}
if (args.includes('pg_dump')) { process.stdout.write('DUMP'); process.exit(0); }
if (args.includes('pg_dumpall')) { process.stdout.write('-- roles'); process.exit(0); }
const i = args.indexOf('-tAc');
if (i >= 0) {
  const sql = args[i + 1];
  if (sql === 'select 1') console.log('1');
  else if (/count\\(\\*\\) from auth.users/.test(sql)) console.log('1');
  else if (/to_regclass\\('vault.secrets'\\)/.test(sql)) console.log('t');
  else if (/from vault.secrets/.test(sql)) console.log('2');
  else if (/decrypted_secret is null/.test(sql)) console.log(fs.existsSync(at('vault-bad')) ? '2' : '0');
  process.exit(0);
}
if (args.includes('pg_restore') || args.includes('psql')) return drain(() => process.exit(0));
process.exit(0);
`,
  { mode: 0o755 },
);
// Hangar's image has GNU tar; the one of macOS does not know these options.
if (process.platform === 'darwin')
  fs.writeFileSync(
    path.join(bin, 'tar'),
    `#!/bin/sh
for a; do shift; case $a in --xattrs*) ;; *) set -- "$@" "$a" ;; esac; done
exec /usr/bin/tar "$@"
`,
    { mode: 0o755 },
  );
process.env.PATH = `${bin}:${process.env.PATH}`;

const src = path.join(home, 'projects', 'src');
fs.mkdirSync(path.join(src, 'volumes', 'storage'), { recursive: true });
fs.mkdirSync(path.join(src, 'volumes', 'functions'), { recursive: true });
fs.writeFileSync(path.join(src, '.env'), 'HANGAR_SLUG=src\nSITE_URL=https://app.example.com\n');

const { cloneProject } = await import('../../src/supabase/clone.ts');
const { VAULT_KEY_FILE } = await import('../../src/supabase/vault-key.ts');

// 64 hex digits, built (not a literal that looks like a real key).
const KEY = Array.from({ length: 64 }, (_, i) => ((i * 7) % 16).toString(16)).join('');
const reset = () => {
  for (const f of ['args.txt', 'written.txt', 'src-key', 'vault-bad']) fs.rmSync(flag(f), { force: true });
  fs.rmSync(path.join(home, 'projects', 'copy'), { recursive: true, force: true });
};
const calls = () => fs.readFileSync(flag('args.txt'), 'utf8').trim().split('\n');
const first = (re: RegExp) => calls().findIndex((l) => re.test(l));
const input = { gwPort: 8100, publicUrl: 'https://copy.example.com' };

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test("clone: the source's Vault key goes into the copy before its data", async () => {
  reset();
  fs.writeFileSync(flag('src-key'), `${KEY}\n`);
  const r = await cloneProject('src', 'copy', input);
  assert.equal(fs.readFileSync(flag('written.txt'), 'utf8'), KEY);
  const read = first(new RegExp(`^src: compose exec -T db cat ${VAULT_KEY_FILE}$`));
  const written = first(new RegExp(`^copy: compose exec -T db dd of=${VAULT_KEY_FILE}`));
  const restarted = first(/^copy: compose restart db$/);
  const restored = first(/^copy: .* pg_restore /);
  assert.ok(read >= 0 && written > read, 'read from the source, written into the copy');
  assert.ok(restarted > written, 'the database restarts with the key');
  assert.ok(restored > restarted, 'and only then the data comes in');
  assert.ok(r.report.includes("Vault's key copied"), r.report.join('; '));
  assert.ok(!r.report.some((l) => l.startsWith('warning:')), r.report.join('; '));
});

test('clone: a source without a Vault key is a warning when the copy cannot read its secrets', async () => {
  reset();
  fs.writeFileSync(flag('vault-bad'), '');
  const r = await cloneProject('src', 'copy', input);
  assert.equal(fs.existsSync(flag('written.txt')), false, 'no key written');
  assert.equal(first(/ dd /), -1);
  const w = r.report.find((l) => l.startsWith('warning:')) ?? '';
  assert.match(w, /Vault's 2 secret\(s\) cannot be decrypted on the copy/);
  assert.match(w, /source's Vault key could not be read/);
});

test('clone: secrets that do not decrypt even with the key are a warning too', async () => {
  reset();
  fs.writeFileSync(flag('src-key'), KEY);
  fs.writeFileSync(flag('vault-bad'), '');
  const r = await cloneProject('src', 'copy', input);
  assert.match(r.report.find((l) => l.startsWith('warning:')) ?? '', /even with the source's Vault key/);
});
