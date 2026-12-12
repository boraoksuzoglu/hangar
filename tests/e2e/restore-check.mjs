// Backup/restore check.
//   node restore-check.mjs seed    -> user + rows + a file in the project
//   node restore-check.mjs verify  -> the same user signs in and finds them
// env: SUPABASE_URL, SUPABASE_ADMIN_URL (local gateway, for /pg/), keys from
// the project's .env, E2E_EMAIL, E2E_PASSWORD (never printed)
import { createClient } from '@supabase/supabase-js';

const mode = process.argv[2];
const url = process.env.SUPABASE_URL;
const adminUrl = process.env.SUPABASE_ADMIN_URL || url;
const email = process.env.E2E_EMAIL;
const password = process.env.E2E_PASSWORD;
const pub = process.env.SUPABASE_PUBLISHABLE_KEY;
const secret = process.env.SUPABASE_SECRET_KEY;
const fail = (m) => {
  console.log(`FAIL ${m}`);
  process.exit(1);
};

async function sql(query) {
  const res = await fetch(`${adminUrl}/pg/query`, {
    method: 'POST',
    headers: { apikey: secret, authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  if (!res.ok) fail(`sql ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

const sb = createClient(url, pub, { auth: { persistSession: false } });
if (mode === 'seed') {
  await sql(`create table if not exists public.notes (id bigserial primary key, user_id uuid not null default auth.uid(), body text not null);
    alter table public.notes enable row level security;
    drop policy if exists own on public.notes;
    create policy own on public.notes for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
    insert into storage.buckets (id, name) values ('files', 'files') on conflict do nothing;
    drop policy if exists own_files on storage.objects;
    create policy own_files on storage.objects for all to authenticated
      using (bucket_id = 'files' and (storage.foldername(name))[1] = auth.uid()::text)
      with check (bucket_id = 'files' and (storage.foldername(name))[1] = auth.uid()::text);
    notify pgrst, 'reload schema';`);
  await new Promise((r) => setTimeout(r, 1000));
  const { data, error } = await sb.auth.signUp({ email, password });
  if (error) fail(`signUp: ${error.message}`);
  const uid = data.user.id;
  const ins = await sb.from('notes').insert([{ body: 'first note' }, { body: 'second note' }, { body: 'third note' }]);
  if (ins.error) fail(`insert: ${ins.error.message}`);
  const up = await sb.storage
    .from('files')
    .upload(`${uid}/hello.txt`, new Blob(['restored file content']), { upsert: true });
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
  console.log('PASS verify: same user signs in, 3 rows and the file are back');
} else fail('mode must be seed or verify');
process.exit(0);
