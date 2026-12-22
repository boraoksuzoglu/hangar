// Backup/restore check.
//   node restore-check.mjs seed    -> user + rows + a file in the project
//   node restore-check.mjs verify  -> the same user signs in and finds them
// env: SUPABASE_URL, keys from the project's .env, E2E_EMAIL, E2E_PASSWORD
// (never printed). Before seed, tests/ci/e2e.sh creates the schema
// (restore-seed.sql) with psql.
import { createClient } from '@supabase/supabase-js';

const mode = process.argv[2];
const url = process.env.SUPABASE_URL;
const email = process.env.E2E_EMAIL;
const password = process.env.E2E_PASSWORD;
const pub = process.env.SUPABASE_PUBLISHABLE_KEY;
const fail = (m) => {
  console.log(`FAIL ${m}`);
  process.exit(1);
};

const sb = createClient(url, pub, { auth: { persistSession: false } });
if (mode === 'seed') {
  const { data, error } = await sb.auth.signUp({ email, password });
  if (error) fail(`signUp: ${error.message}`);
  const uid = data.user.id;
  const ins = await sb.from('notes').insert([{ body: 'first note' }, { body: 'second note' }, { body: 'third note' }]);
  if (ins.error) fail(`insert: ${ins.error.message}`);
  const up = await sb.storage
    .from('files')
    .upload(`${uid}/hello.txt`, new Blob(['restored file content'], { type: 'text/x-hangar' }), { upsert: true });
  if (up.error) fail(`upload: ${up.error.message}`);
  console.log('PASS seed: 1 user, 3 rows, 1 file');
} else if (mode === 'verify') {
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  if (error) fail(`sign-in with the original password: ${error.message}`);
  const rows = await sb.from('notes').select('body').order('id');
  if (rows.error) fail(`select: ${rows.error.message}`);
  if (rows.data.map((r) => r.body).join(',') !== 'first note,second note,third note')
    fail(`rows: ${JSON.stringify(rows.data)}`);
  const file = await sb.storage.from('files').download(`${data.user.id}/hello.txt`);
  if (file.error) fail(`download: ${file.error.message}`);
  if ((await file.data.text()) !== 'restored file content') fail('file content differs');
  if (file.data.type !== 'text/x-hangar') fail(`the file's type is ${file.data.type}`);
  console.log('PASS verify: same user signs in, 3 rows and the file are back');
} else fail('mode must be seed or verify');
process.exit(0);
