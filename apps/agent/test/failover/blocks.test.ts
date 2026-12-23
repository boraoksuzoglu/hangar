import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { applyRedo, BLOCK, difference, hashes, saveRedo } from '../../src/failover/blocks.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hgbl-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const at = (name: string) => path.join(dir, name);

/** Brings `old` to `now` over the changes only; returns how many bytes they took. */
async function carry(old: Buffer, now: Buffer) {
  fs.writeFileSync(at('new'), now);
  fs.writeFileSync(at('copy'), old);
  await saveRedo(Readable.from(difference(at('new'), await hashes(at('copy')))), [], at('redo'));
  assert.equal(await applyRedo(at('redo'), at('copy'), now.length, 1_700_000_000_000), true);
  assert.ok(fs.readFileSync(at('copy')).equals(now));
  assert.equal(fs.statSync(at('copy')).mtimeMs, 1_700_000_000_000);
  return fs.statSync(at('redo')).size;
}

test('only what is different goes over the link', async () => {
  const old = randomBytes(40 * BLOCK + 123);
  assert.ok((await carry(old, old)) < 100);
  const now = Buffer.from(old);
  now[3 * BLOCK + 5] ^= 1;
  now[30 * BLOCK] ^= 1;
  const size = await carry(old, now);
  assert.ok(size > 2 * BLOCK && size < 2 * BLOCK + 100, String(size));
});

test('longer, shorter, empty', async () => {
  const old = randomBytes(5 * BLOCK);
  await carry(old, Buffer.concat([old, randomBytes(2 * BLOCK + 7)]));
  await carry(old, old.subarray(0, 2 * BLOCK + 1));
  await carry(old, Buffer.alloc(0));
  await carry(Buffer.alloc(0), old);
});

test('changes that broke off are never used', async () => {
  const [old, now] = [randomBytes(6 * BLOCK), randomBytes(6 * BLOCK)];
  fs.writeFileSync(at('new'), now);
  fs.writeFileSync(at('copy'), old);
  const parts: Buffer[] = [];
  for await (const b of difference(at('new'), await hashes(at('copy')))) parts.push(b);
  const all = Buffer.concat(parts);
  for (const length of [0, 4, BLOCK, 3 * BLOCK + 50, all.length - 1])
    await assert.rejects(saveRedo(Readable.from([all.subarray(0, length)]), [], at('part')), /broke off/);
  assert.ok(fs.readFileSync(at('copy')).equals(old));
});

test('written half when the machine stopped: the same again makes it whole', async () => {
  const [old, now] = [randomBytes(6 * BLOCK), randomBytes(7 * BLOCK)];
  fs.writeFileSync(at('new'), now);
  fs.writeFileSync(at('copy'), old);
  await saveRedo(Readable.from(difference(at('new'), await hashes(at('copy')))), [], at('redo'));
  fs.writeFileSync(at('copy'), Buffer.concat([now.subarray(0, 2 * BLOCK + 9), old.subarray(2 * BLOCK + 9)]));
  assert.equal(await applyRedo(at('redo'), at('copy'), now.length, 0), true);
  assert.ok(fs.readFileSync(at('copy')).equals(now));
});

test('a copy that is not what the hashes were made of is noticed', async () => {
  const old = randomBytes(6 * BLOCK);
  const now = Buffer.from(old);
  now[0] ^= 1;
  fs.writeFileSync(at('new'), now);
  fs.writeFileSync(at('copy'), old);
  await saveRedo(Readable.from(difference(at('new'), await hashes(at('copy')))), [], at('redo'));
  const other = Buffer.from(old);
  other[4 * BLOCK] ^= 1;
  fs.writeFileSync(at('copy'), other);
  assert.equal(await applyRedo(at('redo'), at('copy'), now.length, 0), false);
});
