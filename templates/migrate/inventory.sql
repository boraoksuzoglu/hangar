-- Hangar: the names of what extras.sql carries, and what still mentions the
-- old address, as one JSON object. Taken on the source and on the target
-- after the load: what is missing there is reported. Never any values.
\set ON_ERROR_STOP 1
SET search_path = '';
SET default_transaction_read_only = on;
SELECT pg_catalog.to_regclass('cron.job') IS NOT NULL AS has_cron, pg_catalog.to_regclass('vault.secrets') IS NOT NULL AS has_vault, pg_catalog.to_regclass('supabase_migrations.schema_migrations') IS NOT NULL AS has_history \gset
\if :has_cron
SELECT COALESCE(pg_catalog.json_agg(COALESCE(jobname, 'imported-job-' || jobid) ORDER BY jobid), '[]') AS jobs,
  COALESCE(pg_catalog.json_agg('scheduled job ' || COALESCE(jobname, 'imported-job-' || jobid)) FILTER (WHERE :'address' <> '' AND pg_catalog.strpos(command, :'address') > 0), '[]') AS old_jobs
FROM cron.job WHERE database = pg_catalog.current_database() \gset
\else
\set jobs []
\set old_jobs []
\endif
\if :has_vault
SELECT COALESCE(pg_catalog.json_agg(COALESCE(name, '(no name)') ORDER BY name), '[]') AS secrets FROM vault.secrets \gset
\else
\set secrets []
\endif
\if :has_history
SELECT COALESCE(pg_catalog.json_agg(version ORDER BY version), '[]') AS history FROM supabase_migrations.schema_migrations \gset
\else
\set history []
\endif
SELECT pg_catalog.json_build_object(
  'policies', (SELECT COALESCE(pg_catalog.json_agg(format('%s.%s: %s', schemaname, tablename, policyname) ORDER BY 1), '[]')
    FROM pg_catalog.pg_policies WHERE schemaname IN ('auth', 'storage', 'realtime')),
  'triggers', (SELECT COALESCE(pg_catalog.json_agg(format('%s.%s: %s', n.nspname, c.relname, t.tgname)), '[]')
    FROM pg_catalog.pg_trigger t
    JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_proc f ON f.oid = t.tgfoid JOIN pg_catalog.pg_namespace fn ON fn.oid = f.pronamespace
    WHERE NOT t.tgisinternal AND n.nspname IN ('auth', 'storage', 'realtime')
      AND fn.nspname NOT IN ('auth', 'storage', 'realtime', 'extensions', 'pg_catalog')),
  'eventTriggers', (SELECT COALESCE(pg_catalog.json_agg(e.evtname), '[]')
    FROM pg_catalog.pg_event_trigger e
    JOIN pg_catalog.pg_proc f ON f.oid = e.evtfoid JOIN pg_catalog.pg_namespace fn ON fn.oid = f.pronamespace
    WHERE fn.nspname NOT IN ('auth', 'storage', 'realtime', 'extensions', 'graphql', 'graphql_public', 'pgsodium', 'vault', 'cron', 'net', 'supabase_functions', 'pg_catalog')
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_event_trigger'::pg_catalog.regclass AND d.objid = e.oid AND d.deptype = 'e')),
  'jobs', :'jobs'::json,
  'secrets', :'secrets'::json,
  'history', :'history'::json,
  'oldJobs', :'old_jobs'::json,
  'oldCode', (SELECT COALESCE(pg_catalog.json_agg(x ORDER BY x), '[]') FROM (
    SELECT format('function %s.%s', n.nspname, p.proname) AS x
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname !~ '^pg_' AND n.nspname !~ :'internal' AND :'address' <> '' AND pg_catalog.strpos(p.prosrc, :'address') > 0
    UNION
    SELECT format('trigger %s on %s.%s', t.tgname, n.nspname, c.relname)
    FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT t.tgisinternal AND :'address' <> '' AND pg_catalog.strpos(pg_catalog.encode(t.tgargs, 'escape'), :'address') > 0
  ) o)
);
