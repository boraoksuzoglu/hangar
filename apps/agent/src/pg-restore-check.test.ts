import test from 'node:test';
import assert from 'node:assert/strict';
import { checkPgRestore, missingRows, parseTocEntry } from './pg-restore-check.ts';

const err = (toc: string, msg: string) =>
  `pg_restore: from TOC entry ${toc}\npg_restore: error: ${msg}\nCommand was: SELECT 1;\n`;
const ignored = (n: number) => `pg_restore: warning: errors ignored on restore: ${n}\n`;

test('TOC entries: kind, schema and name, multi-word kinds first', () => {
  assert.deepEqual(parseTocEntry('4183; 0 29191 TABLE DATA public orders postgres'), {
    kind: 'TABLE DATA',
    schema: 'public',
    name: 'orders',
  });
  assert.deepEqual(parseTocEntry('3912; 2606 16520 FK CONSTRAINT public orders orders_user_fkey postgres'), {
    kind: 'FK CONSTRAINT',
    schema: 'public',
    name: 'orders orders_user_fkey',
  });
  assert.deepEqual(parseTocEntry('5; 3079 16384 EXTENSION - pg_net'), {
    kind: 'EXTENSION',
    schema: null,
    name: 'pg_net',
  });
  assert.deepEqual(parseTocEntry('6; 0 0 COMMENT - EXTENSION pg_net '), {
    kind: 'COMMENT',
    schema: null,
    name: 'EXTENSION pg_net',
  });
  assert.equal(parseTocEntry('garbage'), null);
});

test('a clean restore and harmless errors pass', () => {
  assert.deepEqual(checkPgRestore('', { supabase: true, exitCode: 0 }), { critical: [], tolerated: [] });
  const stderr =
    'pg_restore: while PROCESSING TOC:\n' +
    err('6; 0 0 COMMENT - EXTENSION pg_net ', 'could not execute query: ERROR:  must be owner of extension pg_net') +
    err(
      '900; 0 0 ACL public TABLE orders postgres',
      'could not execute query: ERROR:  role "anon_old" does not exist',
    ) +
    err('77; 1259 17000 TABLE auth sessions supabase_auth_admin', 'could not execute query: ERROR:  relation exists') +
    ignored(3);
  const r = checkPgRestore(stderr, { supabase: true, exitCode: 1 });
  assert.deepEqual(r.critical, []);
  assert.equal(r.tolerated.length, 3);
});

test("errors on the user's data, a lost connection or an unfinished run are critical", () => {
  const data = err('4183; 0 29191 TABLE DATA public orders postgres', 'COPY failed for table "orders": ERROR:  x');
  const idx = err(
    '4200; 1259 30000 INDEX public orders_idx postgres',
    'could not execute query: ERROR:  out of memory',
  );
  const users = err('4100; 0 17111 TABLE DATA auth users supabase_auth_admin', 'COPY failed for table "users"');
  const rls = err('4300; 0 0 ROW SECURITY public orders postgres', 'could not execute query: ERROR:  x');
  const r = checkPgRestore(data + idx + users + rls + ignored(4), { supabase: true, exitCode: 1 });
  assert.equal(r.critical.length, 4);
  assert.match(r.critical[0], /^TABLE DATA public\.orders: COPY failed/);
  assert.match(r.critical[2], /auth\.users/);

  const lost = 'pg_restore: error: could not execute query: server closed the connection unexpectedly\n';
  assert.equal(checkPgRestore(lost + ignored(1), { supabase: true, exitCode: 1 }).critical.length, 1);
  // Killed half-way (no summary of ignored errors): did not finish.
  assert.match(checkPgRestore('', { supabase: true, exitCode: 137 }).critical[0], /did not finish/);
  assert.match(checkPgRestore('', { supabase: true, exitCode: 1 }).critical[0], /did not finish/);
});

test('outside a Supabase project, its schema names are not special', () => {
  const e = err('77; 1259 17000 TABLE auth sessions app', 'could not execute query: ERROR:  x') + ignored(1);
  assert.equal(checkPgRestore(e, { supabase: false, exitCode: 1 }).critical.length, 1);
  assert.equal(checkPgRestore(e, { supabase: true, exitCode: 1 }).critical.length, 0);
});

test("rows of any Auth, Storage or Vault table are the project's records: losing them is critical", () => {
  const rows = (schema: string, table: string) =>
    err(`4100; 0 17111 TABLE DATA ${schema} ${table} supabase_admin`, `COPY failed for table "${table}": ERROR:  x`);
  const r = checkPgRestore(
    rows('auth', 'mfa_factors') +
      rows('auth', 'sessions') +
      rows('vault', 'secrets') +
      rows('storage', 's3_multipart_uploads') +
      rows('realtime', 'schema_migrations') +
      ignored(5),
    { supabase: true, exitCode: 1 },
  );
  assert.deepEqual(
    r.critical.map((c) => c.split(':')[0]),
    [
      'TABLE DATA auth.mfa_factors',
      'TABLE DATA auth.sessions',
      'TABLE DATA vault.secrets',
      'TABLE DATA storage.s3_multipart_uploads',
    ],
  );
  // Supabase's own bookkeeping elsewhere stays a warning.
  assert.equal(r.tolerated.length, 1);
  assert.match(r.tolerated[0], /realtime\.schema_migrations/);
});

test('row counts: rows the backup counted must come back (small drift during the backup allowed)', () => {
  const atBackup = { 'public.orders': 1000, 'auth.users': 3, 'auth.mfa_factors': 2, 'vault.secrets': 40 };
  assert.deepEqual(missingRows({ ...atBackup }, atBackup), []);
  // More rows than counted (written during the backup) and a few fewer are fine.
  assert.deepEqual(missingRows({ ...atBackup, 'public.orders': 1004, 'vault.secrets': 36 }, atBackup), []);
  assert.deepEqual(missingRows({ ...atBackup, 'public.orders': 989 }, atBackup), [
    'public.orders: 1000 in the backup, 989 restored',
  ]);
  // A table that did not come back at all.
  const { 'auth.mfa_factors': _gone, ...rest } = atBackup;
  assert.deepEqual(missingRows(rest, atBackup), ['auth.mfa_factors: 2 in the backup, none restored']);
  // Tables the backup did not count (an older manifest) are not compared.
  assert.deepEqual(missingRows({ ...atBackup, 'auth.sessions': 0 }, atBackup), []);
});
