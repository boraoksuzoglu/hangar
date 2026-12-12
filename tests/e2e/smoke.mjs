// End-to-end smoke test for one Hangar project, using supabase-js.
//
// Env (from the project's .env, never printed):
//   SUPABASE_URL                     gateway URL to test (e.g. http://127.0.0.1:54101)
//   SUPABASE_PUBLISHABLE_KEY, SUPABASE_SECRET_KEY, ANON_KEY, SERVICE_ROLE_KEY
//
// Checks: admin SQL through /pg/query, auth sign-up/sign-in, table CRUD under
// RLS, realtime postgres_changes, storage upload/download/signed URL, and
// both key styles (sb_publishable_/sb_secret_ and legacy JWT keys).

import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';

const url = process.env.SUPABASE_URL;
// /pg/ is internal-only; when testing through a public domain, admin SQL goes
// to the local gateway.
const adminUrl = process.env.SUPABASE_ADMIN_URL || url;
const publishable = process.env.SUPABASE_PUBLISHABLE_KEY;
const secret = process.env.SUPABASE_SECRET_KEY;
const anonLegacy = process.env.ANON_KEY;
const serviceLegacy = process.env.SERVICE_ROLE_KEY;
if (!url || !publishable || !secret || !anonLegacy || !serviceLegacy) {
  console.error('missing env');
  process.exit(2);
}

const results = [];
async function step(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t });
    console.log(`PASS ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    results.push({ name, ok: false, ms: Date.now() - t });
    console.log(`FAIL ${name}: ${e?.message ?? e}`);
  }
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

async function sql(query, apikey = secret) {
  const res = await fetch(`${adminUrl}/pg/query`, {
    method: 'POST',
    headers: { apikey, authorization: `Bearer ${apikey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`pg/query ${res.status}: ${body.slice(0, 200)}`);
  return JSON.parse(body);
}

await step('admin SQL via /pg/query (secret key)', async () => {
  await sql(`
    create table if not exists public.smoke_todos (
      id bigserial primary key,
      user_id uuid not null default auth.uid() references auth.users on delete cascade,
      title text not null,
      done boolean not null default false
    );
    alter table public.smoke_todos enable row level security;
    drop policy if exists "own rows" on public.smoke_todos;
    create policy "own rows" on public.smoke_todos for all to authenticated
      using (user_id = auth.uid()) with check (user_id = auth.uid());
    do $$ begin
      if not exists (select 1 from pg_publication_tables
                     where pubname = 'supabase_realtime' and tablename = 'smoke_todos') then
        alter publication supabase_realtime add table public.smoke_todos;
      end if;
    end $$;
    insert into storage.buckets (id, name, public) values ('smoke', 'smoke', false)
      on conflict (id) do nothing;
    drop policy if exists "smoke own folder" on storage.objects;
    create policy "smoke own folder" on storage.objects for all to authenticated
      using (bucket_id = 'smoke' and (storage.foldername(name))[1] = auth.uid()::text)
      with check (bucket_id = 'smoke' and (storage.foldername(name))[1] = auth.uid()::text);
    notify pgrst, 'reload schema';
  `);
  await new Promise((r) => setTimeout(r, 1000));
});

await step('admin SQL via /pg/query (legacy service_role key)', async () => {
  const rows = await sql('select 1 as one', serviceLegacy);
  assert(rows?.[0]?.one === 1, 'unexpected result');
});

await step('/pg/query rejects the publishable key', async () => {
  let rejected = false;
  try {
    await sql('select 1', publishable);
  } catch {
    rejected = true;
  }
  assert(rejected, 'publishable key could run admin SQL');
});

const supabase = createClient(url, publishable, { auth: { persistSession: false } });
const email = `smoke-${randomUUID().slice(0, 8)}@example.com`;
const password = randomUUID();
let user;

await step('auth sign-up', async () => {
  const { data, error } = await supabase.auth.signUp({ email, password });
  if (error) throw error;
  assert(data.session, 'no session (auto-confirm off?)');
  user = data.user;
});

await step('auth sign-in', async () => {
  await supabase.auth.signOut();
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
  assert(data.session?.access_token, 'no access token');
  user = data.user;
});

const changes = [];
let channel;
await step('realtime subscribe', async () => {
  // SUBSCRIBED arrives before the postgres_changes listener is ready; Realtime
  // then sends a system message for the extension.
  let cdcReady;
  const cdcReadyP = new Promise((r) => (cdcReady = r));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('subscribe timeout')), 15000);
    channel = supabase
      .channel('smoke')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'smoke_todos' }, (p) => changes.push(p))
      .on('system', {}, (p) => {
        if (p?.extension === 'postgres_changes' && p?.status === 'ok') cdcReady();
      })
      .subscribe((status, err) => {
        if (status === 'SUBSCRIBED') {
          clearTimeout(timer);
          resolve();
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          clearTimeout(timer);
          reject(err ?? new Error(status));
        }
      });
  });
  const ready = await Promise.race([cdcReadyP.then(() => true), new Promise((r) => setTimeout(() => r(false), 15000))]);
  assert(ready, 'postgres_changes listener not ready after 15 s');
});

// Realtime checks RLS for INSERT/UPDATE against the live row, so each event
// must arrive before the row changes again.
async function waitForEvent(type) {
  const t = Date.now();
  while (Date.now() - t < 10000) {
    if (changes.some((c) => c.eventType === type)) return Date.now() - t;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no realtime ${type} event (got: ${changes.map((c) => c.eventType).join(',') || 'nothing'})`);
}

let todoId;
await step('CRUD insert', async () => {
  const { data, error } = await supabase.from('smoke_todos').insert({ title: 'first' }).select().single();
  if (error) throw error;
  assert(data.user_id === user.id, 'wrong owner');
  todoId = data.id;
});
await step('realtime INSERT event', async () => {
  await waitForEvent('INSERT');
});
await step('CRUD select', async () => {
  const { data, error } = await supabase.from('smoke_todos').select('*');
  if (error) throw error;
  assert(data.length === 1 && data[0].id === todoId, `expected only own row, got ${data.length}`);
});
await step('CRUD update', async () => {
  const { data, error } = await supabase.from('smoke_todos').update({ done: true }).eq('id', todoId).select().single();
  if (error) throw error;
  assert(data.done === true, 'not updated');
});
await step('realtime UPDATE event', async () => {
  await waitForEvent('UPDATE');
});
await step('RLS hides rows from anon', async () => {
  const anon = createClient(url, anonLegacy, { auth: { persistSession: false } });
  const { data, error } = await anon.from('smoke_todos').select('*');
  if (error) throw error;
  assert(data.length === 0, 'anon can see rows');
});
await step('CRUD delete', async () => {
  const { error } = await supabase.from('smoke_todos').delete().eq('id', todoId);
  if (error) throw error;
});

await step('realtime DELETE event', async () => {
  await waitForEvent('DELETE');
});
if (channel) await supabase.removeChannel(channel);

const path = () => `${user.id}/hello.txt`;
await step('storage upload', async () => {
  const { error } = await supabase.storage
    .from('smoke')
    .upload(path(), new Blob(['hello hangar'], { type: 'text/plain' }), { upsert: true });
  if (error) throw error;
});
await step('storage download', async () => {
  const { data, error } = await supabase.storage.from('smoke').download(path());
  if (error) throw error;
  assert((await data.text()) === 'hello hangar', 'content mismatch');
});
await step('storage signed URL', async () => {
  const { data, error } = await supabase.storage.from('smoke').createSignedUrl(path(), 60);
  if (error) throw error;
  const res = await fetch(data.signedUrl);
  assert(res.ok && (await res.text()) === 'hello hangar', `signed URL fetch ${res.status}`);
});
await step('storage RLS blocks other folders', async () => {
  const { error } = await supabase.storage.from('smoke').upload(`someone-else/x.txt`, new Blob(['x']));
  assert(error, 'upload to another folder was allowed');
});

if (adminUrl !== url)
  await step('/pg/ is closed on the public address', async () => {
    const res = await fetch(`${url}/pg/query`, {
      method: 'POST',
      headers: { apikey: secret, 'content-type': 'application/json' },
      body: '{"query":"select 1"}',
    });
    assert(res.status === 404, `status ${res.status}`);
  });

await step('admin (secret key) can list users', async () => {
  const admin = createClient(url, secret, { auth: { persistSession: false } });
  const { data, error } = await admin.auth.admin.listUsers();
  if (error) throw error;
  assert(
    data.users.some((u) => u.id === user.id),
    'user not listed',
  );
  await admin.storage.from('smoke').remove([path()]);
  await admin.auth.admin.deleteUser(user.id);
});

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
