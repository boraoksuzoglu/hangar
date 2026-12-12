// Exact row counts of the user's tables and of every table in Supabase's
// Auth, Storage and Vault schemas (pg-restore-check.ts DATA_SCHEMAS).
export const COUNT_SQL = `select coalesce(json_object_agg(t, n), '{}')::text from (
  select table_schema || '.' || table_name as t,
    (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text::bigint as n
  from information_schema.tables
  where table_type = 'BASE TABLE'
    and (table_schema in ('auth', 'storage', 'vault')
      or table_schema not in ('auth', 'storage', 'information_schema', 'pg_catalog', 'pg_toast', 'extensions', 'graphql', 'graphql_public', 'realtime', 'supabase_functions', 'supabase_migrations', 'vault', 'pgsodium', 'pgsodium_masks', 'net', 'cron', '_realtime', '_analytics', '_supavisor', 'pgbouncer', 'pgtle', 'repack')
        and table_schema not like 'pg_%')
) x`;

/**
 * Row counts read back from a backup (counts.json.age, or an older backup's
 * plain manifest): an object of table -> count, or null when it is anything
 * else (the bucket is not trusted).
 */
export function parseCounts(v: unknown): Record<string, number> | null {
  let o = v;
  if (typeof o === 'string') {
    try {
      o = JSON.parse(o);
    } catch {
      return null;
    }
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(o)) {
    if (k.length > 300 || typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null;
    out[k] = n;
  }
  return out;
}
