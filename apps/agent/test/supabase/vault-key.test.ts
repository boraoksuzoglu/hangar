// Vault's root key travels with a project backup (vault-key.ts). docker is a
// stand-in: it records its arguments, prints key.txt for `cat`, keeps what
// `dd` reads, fails `test -f` when no-file exists, answers `select 1` unless
// not-ready exists, and answers the Vault queries from vault.txt
// ("<has vault> <secrets> <undecryptable>"; fail-vault: they fail); `ls`
// of the key folder lists key.txt's name when it exists and fails with
// docker-down (as `cat` then does too).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-vault-key-'));
const bin = path.join(home, 'bin');
const at = (f: string) => JSON.stringify(path.join(home, f));
fs.mkdirSync(bin);
fs.writeFileSync(
  path.join(bin, 'docker'),
  `#!/bin/sh
printf '%s\\n' "$*" >> ${at('args.txt')}
case "$*" in
  *" cat "*) [ -e ${at('docker-down')} ] && { echo 'Error response from daemon' >&2; exit 1; }; cat ${at('key.txt')} || exit 1 ;;
  *" ls "*) [ -e ${at('docker-down')} ] && exit 1; [ -e ${at('key.txt')} ] && echo pgsodium_root.key; exit 0 ;;
  *" test -f "*) [ ! -e ${at('no-file')} ] || exit 1 ;;
  *" dd "*) cat > ${at('written.txt')} ;;
  *"select 1") [ -e ${at('not-ready')} ] && exit 2; echo 1 ;;
  *"to_regclass"*) [ -e ${at('fail-vault')} ] && { echo 'connection refused' >&2; exit 2; }; cut -d' ' -f1 ${at('vault.txt')} ;;
  *"from vault.secrets") cut -d' ' -f2 ${at('vault.txt')} ;;
  *"decrypted_secret is null") cut -d' ' -f3 ${at('vault.txt')} ;;
esac
`,
  { mode: 0o755 },
);
process.env.PATH = `${bin}:${process.env.PATH}`;

const {
  dbReady,
  parseVaultKey,
  probeVaultKey,
  readVaultKey,
  vaultKeyDeclared,
  vaultUnreadable,
  writeVaultKey,
  VAULT_KEY_FILE,
} = await import('../../src/supabase/vault-key.ts');

// 64 hex digits, built (not a literal that looks like a real key).
const KEY = Array.from({ length: 64 }, (_, i) => (i % 16).toString(16)).join('');
const reset = () => {
  for (const f of [
    'args.txt',
    'key.txt',
    'written.txt',
    'no-file',
    'not-ready',
    'vault.txt',
    'fail-vault',
    'docker-down',
  ])
    fs.rmSync(path.join(home, f), { force: true });
};
const args = () => fs.readFileSync(path.join(home, 'args.txt'), 'utf8').trim().split('\n');

test('parseVaultKey: 64 hex digits, as the image writes them', () => {
  assert.equal(parseVaultKey(KEY), KEY);
  assert.equal(parseVaultKey(`${KEY}\n`), KEY);
  assert.equal(parseVaultKey(KEY.toUpperCase()), KEY.toUpperCase());
  assert.equal(parseVaultKey(KEY.slice(1)), null);
  assert.equal(parseVaultKey(`${KEY}0`), null);
  assert.equal(parseVaultKey(`${KEY.slice(1)}g`), null);
  assert.equal(parseVaultKey(''), null);
});

test('readVaultKey: the db container key file, or null', async () => {
  reset();
  fs.writeFileSync(path.join(home, 'key.txt'), KEY);
  assert.equal(await readVaultKey(home), KEY);
  assert.deepEqual(args(), [`compose exec -T db cat ${VAULT_KEY_FILE}`]);
  reset();
  assert.equal(await readVaultKey(home), null, 'no key file: nothing to carry');
  fs.writeFileSync(path.join(home, 'key.txt'), 'not a key');
  assert.equal(await readVaultKey(home), null);
});

test('probeVaultKey: absent only when the container says so; anything else is a failure', async () => {
  reset();
  fs.writeFileSync(path.join(home, 'key.txt'), `${KEY}\n`);
  assert.deepEqual(await probeVaultKey(home), { state: 'present', key: KEY });
  reset();
  assert.deepEqual(await probeVaultKey(home), { state: 'absent' });
  assert.deepEqual(args(), [
    `compose exec -T db cat ${VAULT_KEY_FILE}`,
    'compose exec -T db ls -A1 /etc/postgresql-custom',
  ]);
  fs.writeFileSync(path.join(home, 'docker-down'), '');
  const down = await probeVaultKey(home);
  assert.equal(down.state, 'failed');
  assert.match(down.state === 'failed' ? down.why : '', /could not be read \(Error response from daemon\)/);
  reset();
  fs.writeFileSync(path.join(home, 'key.txt'), 'not a key');
  assert.equal((await probeVaultKey(home)).state, 'failed');
});

test("vaultKeyDeclared: the manifest's field, or the object in an older manifest's list", () => {
  assert.equal(vaultKeyDeclared({ vaultKey: true, objects: {} }), true);
  assert.equal(vaultKeyDeclared({ vaultKey: false, objects: { 'db.dump.age': 1 } }), false);
  assert.equal(vaultKeyDeclared({ objects: { 'vault-key.age': 64 } }), true);
  assert.equal(vaultKeyDeclared({ objects: { 'db.dump.age': 1 } }), false);
  assert.equal(vaultKeyDeclared({}), false);
});

test('writeVaultKey: replaces the new key in place, then restarts the database', async () => {
  reset();
  await writeVaultKey(home, `${KEY}\n`);
  assert.equal(fs.readFileSync(path.join(home, 'written.txt'), 'utf8'), KEY, 'the key alone, no newline');
  assert.deepEqual(args(), [
    `compose exec -T db test -f ${VAULT_KEY_FILE}`,
    `compose exec -T db dd of=${VAULT_KEY_FILE} status=none`,
    'compose restart db',
    'compose exec -T db psql -U supabase_admin -d template1 -tAc select 1',
  ]);
});

test('writeVaultKey: refuses a key that is not one, and a container without a key file', async () => {
  reset();
  await assert.rejects(writeVaultKey(home, 'AGE-SECRET-KEY-1XYZ'), /Vault key \(vault-key\.age\) is not valid/);
  assert.equal(fs.existsSync(path.join(home, 'args.txt')), false, 'docker was not called');
  fs.writeFileSync(path.join(home, 'no-file'), '');
  await assert.rejects(writeVaultKey(home, KEY), /no Vault key file to replace/);
  assert.equal(fs.existsSync(path.join(home, 'written.txt')), false);
});

test('dbReady: waits for Postgres to answer, and gives up', async () => {
  reset();
  await dbReady(home, 3, 1);
  assert.equal(args().length, 1);
  reset();
  fs.writeFileSync(path.join(home, 'not-ready'), '');
  await assert.rejects(dbReady(home, 3, 1), /did not accept connections/);
  assert.equal(args().length, 3);
});

test('vaultUnreadable: null when the secrets decrypt or there are none, else why not', async () => {
  reset();
  const vault = (v: string) => fs.writeFileSync(path.join(home, 'vault.txt'), `${v}\n`);
  vault('f 0 0');
  assert.equal(await vaultUnreadable(home, 'x'), null, 'no Vault at all');
  vault('t 0 0');
  assert.equal(await vaultUnreadable(home, 'x'), null, 'no secrets');
  vault('t 3 0');
  assert.equal(await vaultUnreadable(home, 'x'), null, 'all three decrypt');
  vault('t 3 3');
  assert.equal(
    await vaultUnreadable(home, "the source's key could not be read"),
    "Vault's 3 secret(s) cannot be decrypted on the copy (the source's key could not be read)",
  );
  fs.writeFileSync(path.join(home, 'fail-vault'), '');
  assert.match((await vaultUnreadable(home, 'x')) ?? '', /^could not check Vault: connection refused/);
});
