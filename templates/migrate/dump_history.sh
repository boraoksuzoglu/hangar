#!/usr/bin/env bash
# Hangar: the applied migrations (supabase_migrations), which the other
# scripts leave out. Empty output when the source has none.
set -euo pipefail

if [ "$(psql -qtAc "SELECT to_regclass('supabase_migrations.schema_migrations') IS NOT NULL")" = t ]; then
  pg_dump --quote-all-identifier --no-owner --no-privileges --schema supabase_migrations \
    | sed -E 's/^\\(un)?restrict .*$/-- &/' \
    | sed -E 's/^CREATE SCHEMA "/CREATE SCHEMA IF NOT EXISTS "/' \
    | sed -E 's/^CREATE TABLE "/CREATE TABLE IF NOT EXISTS "/'
  echo "RESET ALL;"
  # Hangar's and the CLI's migration tools write to it as "postgres".
  psql -qtAc "SELECT format('ALTER TABLE supabase_migrations.%I OWNER TO postgres;', tablename) FROM pg_tables WHERE schemaname = 'supabase_migrations'"
  echo "ALTER SCHEMA supabase_migrations OWNER TO postgres;"
fi
