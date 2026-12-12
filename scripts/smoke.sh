#!/bin/sh
# Run tests/e2e/smoke.mjs against one project, on the Docker host.
# Keys are passed from the project's .env into the test container; they are
# never printed.
#   scripts/smoke.sh <slug> [url]     (url defaults to the local gateway)
set -eu
HANGAR_HOME="${HANGAR_HOME:-/opt/hangar}"
SRC="$(cd "$(dirname "$0")/.." && pwd)"
slug="${1:?slug}"
env="$HANGAR_HOME/projects/$slug/.env"
port="$(grep '^HANGAR_GW_PORT=' "$env" | cut -d= -f2)"
url="${2:-http://127.0.0.1:$port}"
cache="$HANGAR_HOME/.cache/e2e"
mkdir -p "$cache"
cp "$SRC/tests/e2e/package.json" "$SRC/tests/e2e/smoke.mjs" "$cache/"
# The test's schema, with psql in the project's database container (the
# gateway's /pg/ needs postgres-meta, which Hangar runs only on demand).
docker exec -i "hangar-$slug-db-1" psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q \
  < "$SRC/tests/e2e/smoke.sql"
sleep 1 # PostgREST reloads its schema cache
docker run --rm --network host -v "$cache:/e2e" -w /e2e "${HANGAR_NODE_IMAGE:-node:24-alpine}" \
  sh -c 'npm install --silent --no-audit --no-fund >/dev/null 2>&1 || npm install --no-audit --no-fund' 
# HANGAR_E2E_CA: extra CA certificate to trust (e.g. Caddy's local CA in CI).
ca_args=""
if [ -n "${HANGAR_E2E_CA:-}" ]; then ca_args="-v $HANGAR_E2E_CA:/ca.crt:ro -e NODE_EXTRA_CA_CERTS=/ca.crt"; fi
# shellcheck disable=SC2086
docker run --rm --network host -v "$cache:/e2e:ro" -w /e2e $ca_args \
  --env-file "$env" -e SUPABASE_URL="$url" -e SUPABASE_ADMIN_URL="http://127.0.0.1:$port" \
  "${HANGAR_NODE_IMAGE:-node:24-alpine}" node smoke.mjs
