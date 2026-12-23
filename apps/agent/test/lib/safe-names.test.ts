import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { inside, isSafeObjectName, manifestObjectNames, walObjectName, WAL_NAME_RE } from '../../src/lib/safe-names.ts';

test('WAL object names: only segments, history, backup and partial files', () => {
  assert.equal(walObjectName('wal/000000010000000000000003.gz.age'), '000000010000000000000003');
  assert.equal(walObjectName('wal/000000010000000000000003.partial.gz.age'), '000000010000000000000003.partial');
  assert.equal(walObjectName('wal/00000002.history.gz.age'), '00000002.history');
  assert.equal(
    walObjectName('wal/000000010000000000000003.00000028.backup.gz.age'),
    '000000010000000000000003.00000028.backup',
  );
  for (const bad of [
    'wal/FFFFFFFFFFFFFFFFFFFFFFFF";touch /tmp/x;".gz.age',
    'wal/FFFFFFFFFFFFFFFFFFFFFFFF$(id).gz.age',
    'wal/../../../etc/passwd.gz.age',
    'wal/sub/000000010000000000000003.gz.age',
    'wal/000000010000000000000003.gz',
    'wal/000000010000000000000003',
    'wal/00000001000000000000000g.gz.age',
    'wal/0000000100000000000000031.gz.age',
    'base/2026-01-01/000000Z/label.age',
    'wal/.gz.age',
  ])
    assert.equal(walObjectName(bad), null, bad);
  assert.ok(WAL_NAME_RE.test('000000010000000000000003'));
  assert.ok(!WAL_NAME_RE.test('000000010000000000000003\n'));
});

test('manifest object names: one plain lower-case file name ending in .age', () => {
  for (const ok of [
    'db.dump.age',
    'roles.sql.age',
    'storage.tar.age',
    'config.tar.age',
    'mongo.archive.gz.age',
    'dump.rdb.age',
    'events.tar.age',
    'hangar.tar.age',
    'hangar.db.age',
  ])
    assert.ok(isSafeObjectName(ok), ok);
  for (const bad of [
    '../../../../hangar.env.age',
    '..age',
    '../x.age',
    '/etc/x.age',
    'a/b.age',
    '.hidden.age',
    'x..age',
    'a\\b.age',
    'A.age',
    'x .age',
    'x.age\n',
    'db.dump',
    '',
    'x'.repeat(200) + '.age',
  ])
    assert.equal(isSafeObjectName(bad), false, JSON.stringify(bad));
  assert.deepEqual(manifestObjectNames({ 'db.dump.age': 1, 'manifest.json': 2, 'storage.tar.age': 3 }), [
    'db.dump.age',
    'storage.tar.age',
  ]);
  assert.throws(
    () => manifestObjectNames({ 'db.dump.age': 1, '../../../../hangar.env.age': 2 }),
    /unexpected object name/,
  );
  assert.throws(() => manifestObjectNames(null), /no object list/);
});

test('inside: resolved paths stay inside their folder', () => {
  const work = path.resolve('/tmp/hangar-drill/1');
  assert.equal(inside(work, 'enc', 'db.dump.age'), path.join(work, 'enc', 'db.dump.age'));
  assert.throws(() => inside(work, 'enc', '../../../../hangar.env.age'));
  assert.throws(() => inside(work, '/etc/passwd'));
  assert.throws(() => inside(work, '.'));
  assert.throws(() => inside(work, 'a', '..', '..', '1x'));
});
