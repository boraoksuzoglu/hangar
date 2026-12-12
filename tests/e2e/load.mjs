// Light load for RAM measurement: N workers doing REST reads/writes as one
// signed-in user, M realtime channels, a few storage uploads, for D seconds.
// Uses the table/bucket that smoke.mjs creates.
//   env: SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_SECRET_KEY
//   args: [workers=20] [channels=50] [seconds=60]
import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';

const [workers = 20, channels = 50, seconds = 60] = process.argv.slice(2).map(Number);
const url = process.env.SUPABASE_URL;
const sb = createClient(url, process.env.SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false } });
const admin = createClient(url, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false } });

const email = `load-${randomUUID().slice(0, 8)}@example.com`;
const { data: su, error } = await sb.auth.signUp({ email, password: randomUUID() });
if (error) throw error;
const uid = su.user.id;

let events = 0;
const chans = [];
for (let i = 0; i < channels; i++) {
  const c = sb
    .channel(`load-${i}`)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'smoke_todos' }, () => events++)
    .subscribe();
  chans.push(c);
}
await new Promise((r) => setTimeout(r, 3000));

let ops = 0;
let errors = 0;
const end = Date.now() + seconds * 1000;
async function worker(i) {
  while (Date.now() < end) {
    const r1 = await sb.from('smoke_todos').insert({ title: `w${i}` });
    const r2 = await sb.from('smoke_todos').select('*').limit(50);
    if (r1.error || r2.error) errors++;
    ops += 2;
    if (ops % 200 === 0) {
      const { error: e } = await sb.storage
        .from('smoke')
        .upload(`${uid}/f-${ops}.bin`, new Blob([randomUUID().repeat(1000)]), { upsert: true });
      if (e) errors++;
    }
  }
}
await Promise.all(Array.from({ length: workers }, (_, i) => worker(i)));
await new Promise((r) => setTimeout(r, 2000));
console.log(`ops=${ops} (${Math.round(ops / seconds)}/s) errors=${errors} realtime_events=${events}`);

for (const c of chans) await sb.removeChannel(c);
const { data: files } = await admin.storage.from('smoke').list(uid, { limit: 1000 });
if (files?.length) await admin.storage.from('smoke').remove(files.map((f) => `${uid}/${f.name}`));
await admin.auth.admin.deleteUser(uid); // cascades to smoke_todos rows
process.exit(0);
