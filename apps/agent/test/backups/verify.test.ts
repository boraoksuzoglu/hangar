// Backup verification: every kind of dump is recognised by its first bytes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { dumpFormat } from '../../src/backups/verify.ts';

test('each dump is checked against its own format, by the names backups use', () => {
  const mongo = Buffer.from('6de299816800', 'hex');
  assert.deepEqual(dumpFormat('dump.rdb.age', Buffer.from('REDIS0012')), { format: 'Redis RDB', ok: true });
  assert.deepEqual(dumpFormat('db.dump.age', Buffer.from('PGDMP\x01')), { format: 'pg_dump', ok: true });
  assert.deepEqual(dumpFormat('mongo.archive.gz.age', mongo), { format: 'mongodump', ok: true });
  assert.equal(dumpFormat('dump.rdb.age', Buffer.from('PGDMP'))?.ok, false);
  assert.equal(dumpFormat('db.dump.age', Buffer.from('REDIS'))?.ok, false);
  assert.equal(dumpFormat('mongo.archive.gz.age', Buffer.alloc(2))?.ok, false);
  assert.equal(dumpFormat('db.sql.gz.age', Buffer.from('-- MariaDB')), undefined, 'checked by its last line');
});
