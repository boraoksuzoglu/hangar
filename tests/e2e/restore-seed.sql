-- Schema for `restore-check.mjs seed`, run by tests/ci/e2e.sh with psql in
-- the project's database container (as supabase_admin).
create table if not exists public.notes (id bigserial primary key, user_id uuid not null default auth.uid(), body text not null);
alter table public.notes enable row level security;
drop policy if exists own on public.notes;
create policy own on public.notes for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
insert into storage.buckets (id, name) values ('files', 'files') on conflict do nothing;
drop policy if exists own_files on storage.objects;
create policy own_files on storage.objects for all to authenticated
  using (bucket_id = 'files' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'files' and (storage.foldername(name))[1] = auth.uid()::text);
notify pgrst, 'reload schema';
