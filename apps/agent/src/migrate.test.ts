import test from 'node:test';
import assert from 'node:assert/strict';
import { loadResult } from './migrate.ts';

test('loadResult: SQL errors are counted, the load goes on', () => {
  const r = loadResult(
    [],
    'psql:/w/schema.sql:12: ERROR:  relation "x" already exists\nNOTICE: fine\npsql:/w/data.sql:3: ERROR:  duplicate key\n',
  );
  assert.equal(r.errors, 2);
  assert.deepEqual(r.sample, ['ERROR:  relation "x" already exists', 'ERROR:  duplicate key']);
  assert.deepEqual(loadResult([], ''), { errors: 0, sample: [] });
});

test('loadResult: a killed or failed process stops the move', () => {
  // psql killed half-way (out of memory): exit 137, "Killed", no ERROR: lines.
  assert.throws(
    () => loadResult(['docker compose exec -T exited 137: Killed'], 'Killed\n'),
    (e: Error & { status?: number }) => e.status === 502 && /did not finish/.test(e.message) && /137/.test(e.message),
  );
  assert.throws(() => loadResult(['psql exited 2: server closed the connection unexpectedly'], ''), /did not finish/);
  // The reader of the dump failing counts too.
  assert.throws(() => loadResult(['sh exited 1: cat: data.sql: No such file'], ''), /did not finish/);
});

test('loadResult: the database password never shows', () => {
  assert.throws(
    () => loadResult(['psql exited 2: password authentication failed for s3cret-pw'], '', 's3cret-pw'),
    (e: Error) => !e.message.includes('s3cret-pw') && e.message.includes('***'),
  );
  const r = loadResult([], 'ERROR:  bad s3cret-pw\n', 's3cret-pw');
  assert.equal(r.sample[0], 'ERROR:  bad ***');
});
