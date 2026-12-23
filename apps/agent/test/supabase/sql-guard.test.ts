import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readOnlyStatement, sqlStatements, wrapReadOnly } from '../../src/supabase/sql-guard.ts';

test('statements: semicolons inside strings, names, dollar quotes and comments do not split', () => {
  assert.deepEqual(sqlStatements('select 1'), ['select 1']);
  assert.deepEqual(sqlStatements('select 1;'), ['select 1']);
  assert.deepEqual(sqlStatements('  select 1 ;  -- done\n'), ['select 1']);
  assert.deepEqual(sqlStatements("select ';', 'it''s;', E'a\\';b', \"x;y\" from t"), [
    "select ';', 'it''s;', E'a\\';b', \"x;y\" from t",
  ]);
  assert.deepEqual(sqlStatements('select $$a;b$$, $tag$ ; $$ ; $tag$'), ['select $$a;b$$, $tag$ ; $$ ; $tag$']);
  assert.deepEqual(sqlStatements('select 1 /* a; /* nested; */ b; */ + 1'), ['select 1 /* a; /* nested; */ b; */ + 1']);
  assert.deepEqual(sqlStatements('select 1 -- x; y\n + 1'), ['select 1 -- x; y\n + 1']);
  assert.deepEqual(sqlStatements('select 1; select 2'), ['select 1', 'select 2']);
  assert.deepEqual(sqlStatements(';;\n-- only a comment\n;/* c */'), []);
  assert.deepEqual(sqlStatements('select a$1 from t; select 2'), ['select a$1 from t', 'select 2']);
  for (const bad of ["select 'x", 'select "x', 'select $$x', 'select 1 /* x', 'select $a$ x $b$'])
    assert.throws(() => sqlStatements(bad), /unterminated/, bad);
});

test('read-only: one statement, no transaction control, wrapped in a rolled-back read-only transaction', () => {
  for (const bad of [
    'select 1; select 2',
    'COMMIT; BEGIN READ WRITE; delete from auth.users',
    'select 1; commit; begin read write; drop table x',
    'set session characteristics as transaction read write; insert into t values (1)',
    "select set_config('default_transaction_read_only', 'off', false); delete from t",
    'select 1;\n;\nselect 2 -- two',
  ])
    assert.throws(() => readOnlyStatement(bad), /single statement/, bad);
  for (const bad of [
    'commit',
    'COMMIT AND CHAIN',
    'begin read write',
    ' /* x */ rollback',
    '-- c\nend',
    'start transaction read write',
    'abort',
    'savepoint a',
    'release a',
    "prepare transaction 'x'",
  ])
    assert.throws(() => readOnlyStatement(bad), /control transactions/, bad);
  assert.throws(() => readOnlyStatement('  -- nothing\n'), /empty/);
  assert.equal(readOnlyStatement('select * from t;'), 'select * from t');
  assert.equal(readOnlyStatement('with x as (select 1) select * from x'), 'with x as (select 1) select * from x');
  assert.equal(readOnlyStatement('select 1 as begin'), 'select 1 as begin');
  // A trailing line comment cannot hide the final ROLLBACK.
  assert.equal(wrapReadOnly('select 1 -- note'), 'ROLLBACK;\nBEGIN READ ONLY;\nselect 1 -- note\n;\nROLLBACK;');
  assert.equal(sqlStatements(wrapReadOnly('select 1 -- note')).length, 4);
});
