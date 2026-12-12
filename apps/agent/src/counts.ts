// Exact row counts of the user's tables, Auth users and Storage objects.
export const COUNT_SQL = `select coalesce(json_object_agg(t, n), '{}')::text from (
  select table_schema || '.' || table_name as t,
    (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text::bigint as n
  from information_schema.tables
  where table_type = 'BASE TABLE'
    and (table_schema in ('auth', 'storage') and table_name in ('users', 'identities', 'objects', 'buckets')
      or table_schema not in ('auth', 'storage', 'information_schema', 'pg_catalog', 'pg_toast', 'extensions', 'graphql', 'graphql_public', 'realtime', 'supabase_functions', 'supabase_migrations', 'vault', 'pgsodium', 'pgsodium_masks', 'net', 'cron', '_realtime', '_analytics', '_supavisor', 'pgbouncer', 'pgtle', 'repack')
        and table_schema not like 'pg_%')
) x`;
