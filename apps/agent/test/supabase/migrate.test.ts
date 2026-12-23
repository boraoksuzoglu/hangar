import test from 'node:test';
import assert from 'node:assert/strict';
import { compareGrants, lacking, loadResult } from '../../src/supabase/migrate.ts';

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

test('lacking: entries the other side does not have, each as often as it is there', () => {
  assert.deepEqual(lacking(['a', 'b', 'b'], ['b', 'c']), ['a', 'b']);
  assert.deepEqual(lacking([], ['a']), []);
});

test('compareGrants: more and fewer permissions than the source', () => {
  const a = 'table public.notes: SELECT to authenticated\ntable public.notes: INSERT to authenticated\n';
  assert.deepEqual(compareGrants(a, a), { extra: 0, missing: 0, sample: [] });
  const r = compareGrants(a, 'table public.notes: SELECT to authenticated\ntable public.notes: SELECT to anon\n');
  assert.deepEqual(r, {
    extra: 1,
    missing: 1,
    sample: ['table public.notes: SELECT to anon', 'table public.notes: INSERT to authenticated'],
  });
  // MAINTAIN is new in Postgres 17: no difference when the source is older.
  const pg17 = `${a}table public.notes: MAINTAIN to authenticated\n`;
  assert.equal(compareGrants(a, pg17).extra, 0);
  assert.equal(compareGrants(pg17, a).missing, 1);
});
