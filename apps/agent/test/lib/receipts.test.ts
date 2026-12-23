// Ownership receipts: a move removes only the copy it made.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-receipts-'));
process.env.HANGAR_HOME = home;
const { markOrigin, receiptOf, requireOrigin, requireReceipt, verifyOrigin, writeReceipt } =
  await import('../../src/lib/receipts.ts');
const { writeAppEnv, deleteApp } = await import('../../src/apps/apps.ts');

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const refused = (code: string) => (e: Error & { status?: number; code?: string }) =>
  e.status === 409 && e.code === code;

test('a folder carries the receipt of the move that made it, and only that one opens it', async () => {
  const dir = fs.mkdtempSync(path.join(home, 'copy-'));
  await writeReceipt(dir, 'service-db-abc123-ff00aa');
  await requireReceipt(dir, 'service-db-abc123-ff00aa');
  await requireReceipt(dir, undefined); // no receipt asked: as before
  await assert.rejects(requireReceipt(dir, 'service-db-zzz999-000000'), refused('MOVE_RECEIPT_MISMATCH'));
  // A folder made by something else has none.
  const other = fs.mkdtempSync(path.join(home, 'other-'));
  await assert.rejects(requireReceipt(other, 'service-db-abc123-ff00aa'), refused('MOVE_RECEIPT_MISMATCH'));
  assert.equal(receiptOf(''), undefined);
  assert.throws(
    () => receiptOf('../etc'),
    (e: Error & { status?: number }) => e.status === 400,
  );
});

test("an app move's first write needs a new folder; its removal needs the same receipt", async () => {
  await writeAppEnv('moved', { A: '1' }, 'app-moved-k1-aa11bb');
  assert.equal(
    fs.readFileSync(path.join(home, 'apps', 'moved', '.hangar-receipt'), 'utf8').trim(),
    'app-moved-k1-aa11bb',
  );
  // Already there (another move, or an app that was never moved): refused.
  await assert.rejects(
    writeAppEnv('moved', { A: '2' }, 'app-moved-k2-cc22dd'),
    (e: Error & { status?: number }) => e.status === 409,
  );
  // Ordinary env writes do not care.
  await writeAppEnv('moved', { A: '3' });
  assert.equal(fs.readFileSync(path.join(home, 'apps', 'moved', 'env'), 'utf8'), 'A=3\n');
  await assert.rejects(deleteApp('moved', 'app-moved-k2-cc22dd'), refused('MOVE_RECEIPT_MISMATCH'));
  assert.ok(fs.existsSync(path.join(home, 'apps', 'moved')));
});

test("the original a move keeps is marked with the move's id; only that mark removes it", async () => {
  const dir = path.join(home, 'apps', 'kept');
  fs.mkdirSync(dir, { recursive: true });
  await markOrigin(dir, 'app-kept-k1-aa11bb');
  await requireOrigin(dir, 'app-kept-k1-aa11bb');
  await requireOrigin(dir, undefined); // ordinary deletes do not ask
  await assert.rejects(requireOrigin(dir, 'app-kept-k9-ffffff'), refused('MOVE_ORIGIN_MISMATCH'));
  await assert.rejects(deleteApp('kept', undefined, 'app-kept-k9-ffffff'), refused('MOVE_ORIGIN_MISMATCH'));
  assert.ok(fs.existsSync(dir));
  // A folder of that name that replaced the original (a rebuilt server) has no mark.
  fs.rmSync(dir, { recursive: true });
  fs.mkdirSync(dir);
  await assert.rejects(requireOrigin(dir, 'app-kept-k1-aa11bb'), refused('MOVE_ORIGIN_MISMATCH'));
  // Nothing to mark: refused, nothing created.
  await assert.rejects(
    markOrigin(path.join(home, 'apps', 'nothing'), 'app-nothing-k1-aa11bb'),
    (e: Error & { status?: number }) => e.status === 404,
  );
  assert.ok(!fs.existsSync(path.join(home, 'apps', 'nothing')));
  await assert.rejects(markOrigin(dir, '../x'), (e: Error & { status?: number }) => e.status === 400);
});

test('starting a kept original again needs its mark: a missing or replaced folder is refused', async () => {
  const dir = path.join(home, 'services', 'again');
  fs.mkdirSync(dir, { recursive: true });
  await markOrigin(dir, 'service-again-k1-aa11bb');
  assert.deepEqual(await verifyOrigin(dir, 'service-again-k1-aa11bb'), { verified: 'service-again-k1-aa11bb' });
  // Another move's mark, or none asked for: never a yes.
  await assert.rejects(verifyOrigin(dir, 'service-again-k2-cc22dd'), refused('MOVE_ORIGIN_MISMATCH'));
  await assert.rejects(verifyOrigin(dir, undefined), (e: Error & { status?: number }) => e.status === 400);
  // Replaced under the same name (a rebuilt server, a manual recovery): no mark.
  fs.rmSync(dir, { recursive: true });
  fs.mkdirSync(dir);
  await assert.rejects(verifyOrigin(dir, 'service-again-k1-aa11bb'), refused('MOVE_ORIGIN_MISMATCH'));
  // Gone.
  fs.rmSync(dir, { recursive: true });
  await assert.rejects(verifyOrigin(dir, 'service-again-k1-aa11bb'), refused('MOVE_ORIGIN_MISMATCH'));
});
