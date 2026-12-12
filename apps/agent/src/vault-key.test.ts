// Vault's root key travels with a project backup (vault-key.ts). docker is a
// stand-in: it records its arguments, prints key.txt for `cat`, keeps what
// `dd` reads, and fails `test -f` when no-file exists.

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
  *" cat "*) cat ${at('key.txt')} || exit 1 ;;
  *" test -f "*) [ ! -e ${at('no-file')} ] || exit 1 ;;
  *" dd "*) cat > ${at('written.txt')} ;;
esac
`,
  { mode: 0o755 },
);
process.env.PATH = `${bin}:${process.env.PATH}`;

const { parseVaultKey, readVaultKey, writeVaultKey, VAULT_KEY_FILE } = await import('./vault-key.ts');

// 64 hex digits, built (not a literal that looks like a real key).
const KEY = Array.from({ length: 64 }, (_, i) => (i % 16).toString(16)).join('');
const reset = () => {
  for (const f of ['args.txt', 'key.txt', 'written.txt', 'no-file']) fs.rmSync(path.join(home, f), { force: true });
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

test('writeVaultKey: replaces the new key in place, then restarts the database', async () => {
  reset();
  await writeVaultKey(home, `${KEY}\n`);
  assert.equal(fs.readFileSync(path.join(home, 'written.txt'), 'utf8'), KEY, 'the key alone, no newline');
  assert.deepEqual(args(), [
    `compose exec -T db test -f ${VAULT_KEY_FILE}`,
    `compose exec -T db dd of=${VAULT_KEY_FILE} status=none`,
    'compose restart db',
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
