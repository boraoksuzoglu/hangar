-- Hangar: what the dump scripts next to this file leave out, as SQL for the
-- target. Run on the source with psql -qtA; the output is extras.sql. Every
-- statement is safe to run on a target that has the object already.
-- A part that cannot be read here (no permission) is left out; inventory.sql
-- shows it as missing on the target.
SET search_path = '';
SET default_transaction_read_only = on;

-- Policies the user added to Supabase's own tables (Storage, Realtime, Auth).
SELECT format(
  'DO $hangar$ BEGIN IF pg_catalog.to_regclass(%L) IS NOT NULL AND NOT EXISTS (SELECT FROM pg_catalog.pg_policies WHERE schemaname = %L AND tablename = %L AND policyname = %L) THEN EXECUTE %L; END IF; END $hangar$;',
  format('%I.%I', n.nspname, c.relname), n.nspname, c.relname, p.polname,
  format('CREATE POLICY %I ON %I.%I AS %s FOR %s TO %s%s%s',
    p.polname, n.nspname, c.relname,
    CASE WHEN p.polpermissive THEN 'PERMISSIVE' ELSE 'RESTRICTIVE' END,
    CASE p.polcmd WHEN 'r' THEN 'SELECT' WHEN 'a' THEN 'INSERT' WHEN 'w' THEN 'UPDATE' WHEN 'd' THEN 'DELETE' ELSE 'ALL' END,
    (SELECT pg_catalog.string_agg(CASE WHEN r.oid = 0 THEN 'PUBLIC' ELSE pg_catalog.quote_ident(a.rolname) END, ', ')
       FROM pg_catalog.unnest(p.polroles) AS r(oid) LEFT JOIN pg_catalog.pg_roles a ON a.oid = r.oid),
    COALESCE(' USING (' || pg_catalog.pg_get_expr(p.polqual, p.polrelid) || ')', ''),
    COALESCE(' WITH CHECK (' || pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) || ')', '')))
FROM pg_catalog.pg_policy p
JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname IN ('auth', 'storage', 'realtime')
ORDER BY n.nspname, c.relname, p.polname;

-- Triggers on Supabase's own tables that run a function of the user
-- (such as "on_auth_user_created"); Supabase's own ones are there already.
SELECT format(
  'DO $hangar$ BEGIN IF pg_catalog.to_regclass(%1$L) IS NOT NULL AND NOT EXISTS (SELECT FROM pg_catalog.pg_trigger WHERE tgrelid = pg_catalog.to_regclass(%1$L) AND tgname = %2$L) THEN EXECUTE %3$L; %4$sEND IF; END $hangar$;',
  format('%I.%I', n.nspname, c.relname), t.tgname, pg_catalog.pg_get_triggerdef(t.oid),
  CASE t.tgenabled
    WHEN 'D' THEN format('EXECUTE %L; ', format('ALTER TABLE %I.%I DISABLE TRIGGER %I', n.nspname, c.relname, t.tgname))
    WHEN 'A' THEN format('EXECUTE %L; ', format('ALTER TABLE %I.%I ENABLE ALWAYS TRIGGER %I', n.nspname, c.relname, t.tgname))
    ELSE '' END)
FROM pg_catalog.pg_trigger t
JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_proc f ON f.oid = t.tgfoid
JOIN pg_catalog.pg_namespace fn ON fn.oid = f.pronamespace
WHERE NOT t.tgisinternal
  AND n.nspname IN ('auth', 'storage', 'realtime')
  AND fn.nspname NOT IN ('auth', 'storage', 'realtime', 'extensions', 'pg_catalog')
ORDER BY 1;

-- Scheduled jobs, switched off: the source is still running them.
SELECT pg_catalog.to_regclass('cron.job') IS NOT NULL AS has_cron, pg_catalog.to_regclass('vault.decrypted_secrets') IS NOT NULL AS has_vault \gset
\if :has_cron
SELECT format(
  'SELECT cron.schedule_in_database(%L, %L, %L, pg_catalog.current_database(), CASE WHEN (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) THEN %L END, false) WHERE NOT EXISTS (SELECT FROM cron.job WHERE jobname = %L);',
  COALESCE(jobname, 'imported-job-' || jobid), schedule, command, username, COALESCE(jobname, 'imported-job-' || jobid))
FROM cron.job
WHERE database = pg_catalog.current_database()
ORDER BY jobid;
\endif

-- Vault: the values, encrypted again with the target's own key.
\if :has_vault
SELECT format(
  'SELECT vault.create_secret(%L, %L, %L) WHERE NOT EXISTS (SELECT FROM vault.secrets WHERE name = %L);',
  decrypted_secret, name, COALESCE(description, ''), name)
FROM vault.decrypted_secrets
WHERE decrypted_secret IS NOT NULL
ORDER BY created_at;
\endif

-- Event triggers that run a function of the user: made as "postgres", since
-- one of a superuser may not run another role's function.
SELECT 'SET ROLE postgres;';
SELECT format(
  'DO $hangar$ BEGIN IF NOT EXISTS (SELECT FROM pg_catalog.pg_event_trigger WHERE evtname = %L) THEN EXECUTE %L; %sEND IF; END $hangar$;',
  e.evtname,
  format('CREATE EVENT TRIGGER %I ON %s%s EXECUTE FUNCTION %I.%I()', e.evtname, e.evtevent,
    COALESCE(' WHEN TAG IN (' || (SELECT pg_catalog.string_agg(pg_catalog.quote_literal(x), ', ') FROM pg_catalog.unnest(e.evttags) x) || ')', ''),
    fn.nspname, f.proname),
  CASE WHEN e.evtenabled = 'D' THEN format('EXECUTE %L; ', format('ALTER EVENT TRIGGER %I DISABLE', e.evtname)) ELSE '' END)
FROM pg_catalog.pg_event_trigger e
JOIN pg_catalog.pg_proc f ON f.oid = e.evtfoid
JOIN pg_catalog.pg_namespace fn ON fn.oid = f.pronamespace
WHERE fn.nspname NOT IN ('auth', 'storage', 'realtime', 'extensions', 'graphql', 'graphql_public', 'pgsodium', 'vault', 'cron', 'net', 'supabase_functions', 'pg_catalog')
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_event_trigger'::pg_catalog.regclass AND d.objid = e.oid AND d.deptype = 'e')
ORDER BY 1;

SELECT 'RESET ROLE;';
