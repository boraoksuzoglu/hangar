---
name: hangar-build-app
description: Build a web app with a Supabase backend and ship it live on the user's own Hangar server, or change an app already there. Use when the user asks to make, deploy or update an app on Hangar ("make a todo app with Next.js and Supabase and put it on todo.example.com").
---

# Build and ship an app on Hangar

Hangar runs the user's Supabase projects and apps on their own server. You
work only through the Hangar MCP tools: no local Supabase CLI, no GitHub
needed. The source of an "upload app" lives on Hangar; you send files and
Hangar builds and serves them.

## 0. Look around

- `hangar_status`: default domain for new addresses, existing Supabase
  projects, apps and services. Reuse what fits; ask if unsure.
- Names (slugs) are unique across projects, apps and services. For an app
  "todo": app `todo` at `todo.<default domain>`, Supabase project
  `todo-db` at `todo-db.<default domain>` (or what the user asked).
- A custom address: `hangar_check_domain` tells the DNS record to add.

## 1. Backend: Supabase project

- `supabase_create_project` {name, slug, domain?}. It waits up to 50 s;
  if still "creating", poll `supabase_get_project`.
- Schema with `supabase_apply_migration`, one migration per logical change:
  - `enable row level security` on EVERY table, with policies; for user
    data: `using ((select auth.uid()) = user_id)` and the same `with check`.
  - `user_id uuid not null default auth.uid() references auth.users on delete cascade`.
  - New public tables get the usual grants to anon/authenticated/service_role;
    RLS is what protects the rows.
  - Index foreign keys and columns you filter on.
- `supabase_get_advisors` (security) after the schema; fix what it reports.
- File uploads: `supabase_create_bucket` + policies on storage.objects.
- Unsure about a Supabase API? `supabase_search_docs`.

## 2. Auth settings for the app's address

`supabase_update_auth_config`: `site_url` = https://<app address>,
`redirect_urls` = ["https://<app address>/**"]. E-mail confirmation only
works with SMTP: check `supabase_get_auth_config` (smtp.host); without it set
`email_confirmation_required: false` and tell the user, or
`use_shared_smtp: true` if the admin set a shared SMTP.

## 3. The app

- `app_create` without repo_url (an upload app), then send the files with
  `app_write_files` (deploy: true). For Next.js with Supabase Auth use
  @supabase/ssr (cookie sessions, a proxy.ts/middleware refreshing them). Node servers listen on $PORT; static sites need a build script
  (Vite) or an index.html.
- Linking `supabase_project` puts NEXT_PUBLIC_SUPABASE_URL and
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY (also _ANON_KEY, VITE_SUPABASE_*,
  SUPABASE_URL) in the env at build and run time. Server-only secrets:
  `app_update supabase_secret: true` (SUPABASE_SECRET_KEY), never in
  NEXT_PUBLIC_*. Other env: `app_set_env`.
- Key files (an Apple .p8, a Google service-account JSON): `app_secret_files`
  set (mounted read-only at the path you choose; never in the source), then
  deploy. An API on the website's own domain (example.com/api/): a second app
  with `app_routes` on the website's domain (same server).

## 4. Write the code

- `app_list_files` / `app_read_files` to see what is there.
- Next.js (App Router): read data in Server Components with
  `await createClient()` from lib/supabase/server; mutate in Server Actions;
  'use client' only for interactivity. Protect pages with
  `supabase.auth.getClaims()`. Typed queries: `supabase_generate_types` into
  lib/database.types.ts.
- Add dependencies to package.json; `npm install` runs on the server (no
  lock file needed).

## 5. Deploy and check

- `app_write_files` {files: [changed files only], delete?: [...], deploy: true}.
  Never send node_modules, .next, build output or .env files.
- `app_get_deployment` until `live` or `failed`. On failure read
  build_log, fix, send again. A failed build keeps the old version online.
- `hangar_check_url` on the app's URL and important pages: expect 200 and
  your content. It only makes simple requests: if you can, also go through
  the main flow once (sign up, sign in, the core action) in a browser.
- When something fails: `app_logs` (the app's own errors),
  `supabase_get_logs` with service auth / rest / postgres (rejected logins,
  RLS and SQL errors), `supabase_execute_sql` with read_only to look at
  the data.

## 6. Hand over

Tell the user the live URL, what works, and what only they can do (OAuth
client secrets, SMTP, a custom domain's DNS). Ask before anything destructive
(tools with "confirm").

## Changing an existing app later

`app_list` → `app_get` → `app_list_files` / `app_read_files` → edit →
`app_write_files` with deploy → check. Git apps (app_get shows
source.type "git") are changed in their repository instead, then
`app_deploy`.
