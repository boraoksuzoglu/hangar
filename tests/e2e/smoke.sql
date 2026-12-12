-- Schema for tests/e2e/smoke.mjs, run by scripts/smoke.sh with psql in the
-- project's database container (as supabase_admin).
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
