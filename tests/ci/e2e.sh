#!/usr/bin/env bash
# Clean-machine end-to-end test: install Hangar the way the README says
# (built-in Caddy, local certificates) and exercise everything for real.
#
#   sudo env "PATH=$PATH" tests/ci/e2e.sh --throwaway-machine
#
# DESTRUCTIVE: it installs Hangar into /opt/hangar, appends to /etc/hosts,
# runs a backup-store container, and its disaster-recovery step takes down
# the projects and the service it created (by name, with their volumes),
# Hangar itself and its volumes, and deletes /opt/hangar. Run it only on a
# machine you throw away afterwards: a GitHub-hosted runner
# (.github/workflows/e2e.yml) or a fresh VM.
#
#   --throwaway-machine     required: confirms this machine is disposable
#   --wipe-existing-hangar  run even though a Hangar install was found here
#                           (its projects, services and data are destroyed)
#
# Needs: a fresh Linux box with Docker + Compose, Node 24, ports 80/443 free,
# ~10 GB disk, ~6 GB RAM and root.
# Uses *.ci.test names (added to /etc/hosts) and RustFS as the backup target.
set -euo pipefail

THROWAWAY=""
WIPE_EXISTING=""
for arg in "$@"; do
  case "$arg" in
    --throwaway-machine) THROWAWAY=1 ;;
    --wipe-existing-hangar) WIPE_EXISTING=1 ;;
    -h | --help) sed -n '2,/^set -euo/{/^#/p;}' "$0"; exit 0 ;;
    *) echo "e2e: unknown argument: $arg (see --help)" >&2; exit 2 ;;
  esac
done
refuse() { echo "e2e: refusing to run: $*" >&2; exit 2; }
[ -n "$THROWAWAY" ] || refuse "this test destroys Hangar data on this machine. Run it only on a disposable machine, with --throwaway-machine."
[ "$(uname -s)" = Linux ] || refuse "Linux only."
[ "$(id -u)" = 0 ] || refuse "run it as root (sudo)."
{ command -v docker >/dev/null && docker info >/dev/null 2>&1; } || refuse "Docker is not available."
command -v node >/dev/null || refuse "node is not on PATH (run it with: sudo env \"PATH=\$PATH\" $0 ...)."
# The disaster-recovery step below wipes every Hangar install Docker can see,
# so stop if there is one, unless the operator explicitly said to destroy it.
found=""
if [ -n "$(ls -A /opt/hangar 2>/dev/null)" ]; then found="$found /opt/hangar"; fi
if docker ps -a --format '{{.Names}}' | grep '^hangar-' >/dev/null; then found="$found containers(hangar-*)"; fi
if docker volume ls -q | grep '^hangar' >/dev/null; then found="$found volumes(hangar*)"; fi
if ls /etc/systemd/system/hangar-nginx-sync.* >/dev/null 2>&1; then found="$found systemd(hangar-nginx-sync)"; fi
if [ -n "$found" ] && [ -z "$WIPE_EXISTING" ]; then
  refuse "an existing Hangar install was found:$found. This test would destroy it. Use a fresh machine, or pass --wipe-existing-hangar if destroying it is intended."
fi
if [ -n "$found" ]; then
  echo "e2e: --wipe-existing-hangar given: the existing install will be destroyed:$found" >&2
  docker rm -f hangar-ci-s3 >/dev/null 2>&1 || true # left over from an earlier run
fi

SRC="$(cd "$(dirname "$0")/../.." && pwd)"
export HANGAR_HOME=/opt/hangar
D=ci.test
PANEL="https://panel.$D"
WORK="$(mktemp -d)"
CA="$WORK/caddy-root.crt"
JAR="$WORK/cookies"
PASS=0
FAIL=0
step() { echo; echo "=== $*"; }
ok() { echo "PASS $*"; PASS=$((PASS + 1)); }
bad() { echo "FAIL $*"; FAIL=$((FAIL + 1)); }
check() { # name, command...
  local name="$1"; shift
  if "$@"; then ok "$name"; else bad "$name"; fi
}
api() { # method path [json]
  curl -sS --cacert "$CA" -b "$JAR" -c "$JAR" -X "$1" "$PANEL/api$2" -H 'content-type: application/json' -H 'x-hangar: 1' ${3:+-d "$3"}
}
cli() { docker exec -i hangar-core-1 node --disable-warning=ExperimentalWarning apps/server/src/cli.ts "$@"; }
wait_running() { # slug
  for _ in $(seq 1 120); do
    st="$(api GET "/projects/$1" | sed -n 's/.*"status":"\([a-z]*\)".*/\1/p' | head -1)"
    [ "$st" = running ] && return 0
    [ "$st" = error ] && { api GET "/projects/$1"; return 1; }
    sleep 5
  done
  return 1
}

dump_logs() {
  echo "---- core"; docker logs --tail 80 hangar-core-1 2>&1 || true
  echo "---- agent"; docker logs --tail 80 hangar-agent-1 2>&1 || true
  echo "---- caddy"; docker logs --tail 40 hangar-caddy-1 2>&1 || true
}
trap 'echo; echo "PASSED $PASS, FAILED $FAIL"; [ $FAIL -eq 0 ] || dump_logs' EXIT

step "hosts, backup target (RustFS, S3-compatible), backup key"
for h in panel demo demo2 restored ciwp ciphp; do grep -q " $h.$D\$" /etc/hosts || echo "127.0.0.1 $h.$D" >> /etc/hosts; done
S3_USER=hangarci
S3_PASS="$(openssl rand -hex 16)"
# RustFS: the S3-compatible store Supabase's own compose uses (MinIO images
# are no longer published on Docker Hub).
docker run -d --name hangar-ci-s3 --restart unless-stopped -p 127.0.0.1:9000:9000 \
  -e RUSTFS_ACCESS_KEY="$S3_USER" -e RUSTFS_SECRET_KEY="$S3_PASS" rustfs/rustfs:1.0.6 >/dev/null
for _ in $(seq 1 60); do curl -fs http://127.0.0.1:9000/health >/dev/null && break; sleep 1; done
docker run --rm --network host --entrypoint sh -e RCLONE_CONFIG_S_TYPE=s3 -e RCLONE_CONFIG_S_PROVIDER=Other \
  -e RCLONE_CONFIG_S_ENDPOINT=http://127.0.0.1:9000 -e RCLONE_CONFIG_S_REGION=us-east-1 \
  -e RCLONE_CONFIG_S_ACCESS_KEY_ID="$S3_USER" -e RCLONE_CONFIG_S_SECRET_ACCESS_KEY="$S3_PASS" \
  rclone/rclone:1.69 -c "rclone mkdir s:hangar-ci" 2>/dev/null
mkdir -p "$HANGAR_HOME/config"
umask 077
cat > "$HANGAR_HOME/config/backup.env" <<EOF
BACKUP_S3_ENDPOINT=http://127.0.0.1:9000
BACKUP_S3_REGION=us-east-1
BACKUP_S3_BUCKET=hangar-ci
BACKUP_S3_ACCESS_KEY_ID=$S3_USER
BACKUP_S3_SECRET_ACCESS_KEY=$S3_PASS
EOF
umask 022
KEY="$WORK/backup.agekey"
RECIPIENT="$(node "$SRC/tools/age-keygen.mjs" "$KEY" | sed -n 's/^public key: //p')"

step "install (README: ./install.sh, caddy mode)"
ss -ltnp '( sport = :80 or sport = :443 )' # now and then a runner has something here: who?
HANGAR_PANEL_URL="$PANEL" HANGAR_PROXY_MODE=caddy HANGAR_CADDY_LOCAL_CERTS=true HANGAR_DOMAIN_SUFFIX="$D" \
  HANGAR_BACKUP_AGE_RECIPIENT="$RECIPIENT" HANGAR_YES=1 HANGAR_QUIET=1 "$SRC/install.sh"
for _ in $(seq 1 60); do docker cp hangar-caddy-1:/data/caddy/pki/authorities/local/root.crt "$CA" 2>/dev/null && break; sleep 2; done
for _ in $(seq 1 60); do curl -fsS --cacert "$CA" -o /dev/null "$PANEL/" && break; sleep 2; done
check "panel over HTTPS" curl -fsS --cacert "$CA" -o /dev/null "$PANEL/"

step "first admin via the one-time setup link"
TOKEN="$(sed 's/.*#token=//' "$HANGAR_HOME/data/setup-url.txt")"
ADMIN_PW="$(openssl rand -hex 16)"
check "setup" bash -c "curl -fsS --cacert '$CA' -c '$JAR' -X POST '$PANEL/api/setup' -H 'content-type: application/json' -H 'x-hangar: 1' \
  -d '{\"token\":\"$TOKEN\",\"email\":\"admin@$D\",\"password\":\"$ADMIN_PW\"}' >/dev/null"
check "setup link removed" test ! -f "$HANGAR_HOME/data/setup-url.txt"
check "API needs a session" bash -c "[ \"\$(curl -s --cacert '$CA' -o /dev/null -w '%{http_code}' '$PANEL/api/projects')\" = 401 ]"

step "admins must set up 2-step login first (TOTP)"
blocked_until_2fa() { # 403 with the error code until TOTP is set up
  local out
  out="$(curl -sS --cacert "$CA" -b "$JAR" -c "$JAR" -H 'x-hangar: 1' -w '\n%{http_code}' "$PANEL/api/projects")"
  [ "$(tail -n 1 <<<"$out")" = 403 ] && grep -q '"code":"TWO_FACTOR_SETUP_REQUIRED"' <<<"$out"
}
check "blocked until 2FA" blocked_until_2fa
TOTP_SECRET="$(api POST /me/2fa/totp/start '{}' | sed -n 's/.*"secret":"\([A-Z2-7]*\)".*/\1/p')"
totp_code() {
  node -e '
const s = process.argv[1], A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
let bits = 0, val = 0; const bytes = [];
for (const ch of s) { val = (val << 5) | A.indexOf(ch); bits += 5; if (bits >= 8) { bytes.push((val >>> (bits - 8)) & 255); bits -= 8; } }
const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
const h = require("crypto").createHmac("sha1", Buffer.from(bytes)).update(msg).digest(), o = h[h.length - 1] & 15;
console.log(String((h.readUInt32BE(o) & 0x7fffffff) % 1000000).padStart(6, "0"));' "$TOTP_SECRET"
}
TOTP_CODE="$(totp_code)"
totp_enrolled() { grep -q recoveryCodes <<<"$(api POST /me/2fa/totp/confirm "{\"code\":\"$TOTP_CODE\"}")"; }
check "TOTP enrolled" totp_enrolled

step "create two projects from the API"
# demo also runs Realtime (off by default), which the supabase-js test uses.
api POST /projects '{"name":"Demo","slug":"demo","components":{"realtime":true}}' >/dev/null
api POST /projects '{"name":"Demo 2","slug":"demo2"}' >/dev/null
check "demo running" wait_running demo
check "demo2 running" wait_running demo2
has_realtime() { grep -q '"realtime":true' <<<"$(api GET /projects/demo)"; }
check "demo has Realtime" has_realtime
# Wait until Caddy serves the new project domains (any HTTP answer).
for h in demo demo2; do
  for _ in $(seq 1 30); do
    [ "$(curl -s --cacert "$CA" -o /dev/null -w '%{http_code}' "https://$h.$D/auth/v1/health" || true)" != 000 ] && break
    sleep 2
  done
done

step "supabase-js through https://demo.$D"
check "smoke" env HANGAR_E2E_CA="$CA" "$SRC/scripts/smoke.sh" demo "https://demo.$D"

step "Auth limits per visitor"
# Wrong codes, each request claiming another address: the proxy overwrites it.
limited() {
  local key codes
  key="$(sed -n 's/^ANON_KEY=//p' "$HANGAR_HOME/projects/demo/.env")"
  codes="$(for i in $(seq 1 45); do
    curl -s --cacert "$CA" -o /dev/null -w '%{http_code}\n' -H "apikey: $key" -H "X-Real-IP: 203.0.113.$i" \
      -H 'content-type: application/json' -d '{"type":"email","email":"nobody@example.com","token":"000000"}' \
      "https://demo.$D/auth/v1/verify"
  done | sort | uniq -c)"
  echo "$codes"
  grep -q ' 403$' <<<"$codes" && grep -q ' 429$' <<<"$codes"
}
check "guessing e-mail codes ends in 429" limited

step "Studio gate"
code="$(curl -s --cacert "$CA" -o /dev/null -w '%{http_code} %{redirect_url}' "https://demo.$D/project/default")"
check "Studio without session -> sign-in redirect ($code)" bash -c "[[ '$code' == 302*__hangar/studio-login ]]"
check "/pg closed" bash -c "[ \"\$(curl -s --cacert '$CA' -o /dev/null -w '%{http_code}' 'https://demo.$D/pg/query')\" = 404 ]"
TICKET_URL="$(api POST /projects/demo/studio | sed -n 's/.*"url":"\([^"]*\)".*/\1/p')"
SJAR="$WORK/studio-cookies"
final="$(curl -s --cacert "$CA" -c "$SJAR" -b "$SJAR" -L -o "$WORK/studio.html" -w '%{http_code} %{url_effective}' "$TICKET_URL")"
check "Studio opens with a ticket ($final)" bash -c "[[ '$final' == '200 https://demo.$D/project/default'* ]] && grep -qi '<html' '$WORK/studio.html'"
check "Studio API with session" bash -c "[ \"\$(curl -s --cacert '$CA' -b '$SJAR' -o /dev/null -w '%{http_code}' 'https://demo.$D/api/platform/projects/default')\" = 200 ]"
check "Studio cookie is useless on another project" bash -c "[ \"\$(curl -s --cacert '$CA' -b '$SJAR' -o /dev/null -w '%{http_code}' 'https://demo2.$D/project/default')\" = 302 ]"

step "MCP: one connection, two projects"
cli token create admin ci-all /data/.ci-all >/dev/null
cli token create admin ci-ro /data/.ci-ro --project demo --read-only >/dev/null
check "mcp" docker run --rm --network host -v "$SRC/tests/e2e/mcp.mjs:/t/mcp.mjs:ro" -v "$CA:/ca.crt:ro" \
  -v "$HANGAR_HOME/data/.ci-all:/t/all:ro" -v "$HANGAR_HOME/data/.ci-ro:/t/ro:ro" -e NODE_EXTRA_CA_CERTS=/ca.crt \
  -e MCP_URL="$PANEL/mcp" -e MCP_TOKEN_FILE=/t/all -e MCP_RO_TOKEN_FILE=/t/ro -e PROJECTS=demo,demo2 --user 0 node:24-alpine node /t/mcp.mjs

step "keeping logs: the nightly clean-up, run once"
# Sees Hangar's containers and no others; nothing here is a day old, so no line goes.
events() { docker exec hangar-demo-db-1 psql -U supabase_admin -d postgres -XqtAc "select count(*) from auth.audit_log_entries where payload->>'ci' = '$1'"; }
logs_clean() {
  local out=""
  api PATCH /projects/demo/settings '{"HANGAR_AUTH_LOG_DAYS":2}' >/dev/null
  docker exec hangar-demo-db-1 psql -U supabase_admin -d postgres -XqtAc "insert into auth.audit_log_entries (id, payload, created_at) values (gen_random_uuid(), '{\"ci\":\"old\"}', now() - interval '3 days'), (gen_random_uuid(), '{\"ci\":\"new\"}', now() - interval '1 day')"
  docker run -d --name ci-not-hangar --log-driver json-file node:24-alpine sleep 600 >/dev/null
  api PUT /system/log-retention '{"days":1}'
  for _ in $(seq 1 30); do
    out="$(api GET /system | sed -n 's/.*"logs":\({[^}]*}\).*/\1/p')"
    # Not the result of the nightly run, which had no limit yet.
    grep -q '"containers":[1-9]' <<<"$out" && break
    sleep 2
  done
  echo "$out"
  docker rm -f ci-not-hangar >/dev/null
  grep -q '"containers":[1-9]' <<<"$out" && grep -q '"problems":\[\]' <<<"$out" && grep -q '"lines":0,' <<<"$out"
}
check "log clean-up runs on the real log files" logs_clean
check "Auth events older than the project's limit are deleted, newer ones stay" test "$(events old)/$(events new)" = 0/1

step "backup -> restore into a new project"
umask 077
printf 'E2E_EMAIL=restore@%s\nE2E_PASSWORD=%s\n' "$D" "$(openssl rand -hex 16)" > "$WORK/cred.env"
umask 022
cp "$SRC/tests/e2e/restore-check.mjs" "$HANGAR_HOME/.cache/e2e/"
rc() { # slug url mode
  if [ "$3" = seed ]; then # the schema, with psql (postgres-meta behind /pg/ runs only on demand)
    docker exec -i "hangar-$1-db-1" psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q \
      < "$SRC/tests/e2e/restore-seed.sql" || return 1
    sleep 1 # PostgREST reloads its schema cache
  fi
  docker run --rm --network host -v "$HANGAR_HOME/.cache/e2e:/e2e:ro" -w /e2e -v "$CA:/ca.crt:ro" -e NODE_EXTRA_CA_CERTS=/ca.crt \
    --env-file "$HANGAR_HOME/projects/$1/.env" --env-file "$WORK/cred.env" -e SUPABASE_URL="$2" \
    node:24-alpine node restore-check.mjs "$3"
}
check "seed demo2" rc demo2 "https://demo2.$D" seed
# Account linking, a provider and a customized e-mail reach Auth, and come back with the backup.
api PATCH /projects/demo2/settings '{"ENABLE_MANUAL_LINKING":true,"GOOGLE_ENABLED":true,"GOOGLE_CLIENT_ID":"web, ios"}' >/dev/null
api PUT /projects/demo2/mail-templates '{"templates":{"recovery":{"subject":"Reset for $5","body":"<b>{{ .Token }}</b>"}}}' >/dev/null
auth_settings() { # slug
  local env
  env="$(docker exec "hangar-$1-auth-1" env)"
  grep -qx 'GOTRUE_SECURITY_MANUAL_LINKING_ENABLED=true' <<<"$env" &&
    grep -qx 'GOTRUE_EXTERNAL_GOOGLE_ENABLED=true' <<<"$env" &&
    grep -qx 'GOTRUE_EXTERNAL_GOOGLE_CLIENT_ID=web,ios' <<<"$env" &&
    grep -qx 'GOTRUE_MAILER_SUBJECTS_RECOVERY=Reset for $5' <<<"$env" &&
    [ "$(docker exec "hangar-$1-auth-1" sh -c 'wget -qO- "$GOTRUE_MAILER_TEMPLATES_RECOVERY"')" = '<b>{{ .Token }}</b>' ]
}
check "account linking, Google and an e-mail template reach Auth" auth_settings demo2
out="$(cli backup run admin demo2 || true)"; echo "$out"
SOURCE="$(echo "$out" | awk '{print $4}')"
check "backup ok" bash -c "[[ '$out' == *': ok '* ]]"
check "restore (keep keys)" bash -c "docker exec -i hangar-core-1 node --disable-warning=ExperimentalWarning apps/server/src/cli.ts backup restore admin '$SOURCE' Restored restored --keep-keys < '$KEY' | tee /dev/stderr | grep -q ': running'"
sleep 3
check "restored data + same user" rc restored "https://restored.$D" verify
check "restored Auth settings and e-mail template" auth_settings restored
check "delete with final backup" bash -c "docker exec hangar-core-1 node --disable-warning=ExperimentalWarning apps/server/src/cli.ts project delete admin restored | grep -q deleted"

step "a move's strict restore acceptance (Auth user, Storage file, Vault secret, table with RLS)"
# What move.ts asks of the target's agent, on this one server: the project
# stops (the move's write freeze), a backup is taken, and it is restored into
# a new project with {keepKeys, receipt, strict}. Strict acceptance needs
# every counted row, the project's policies, triggers and grants, and Vault's
# secrets decrypting on the copy (a new database with a new Vault key).
cp "$SRC/tests/e2e/strict-restore.mjs" "$HANGAR_HOME/.cache/e2e/"
sr() { docker exec -i hangar-agent-1 node "$HANGAR_HOME/.cache/e2e/strict-restore.mjs" "$@"; }
pgq() { docker exec -i "hangar-$1-db-1" psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -tAc "$2"; }
check "vault secret on demo2" bash -c "docker exec hangar-demo2-db-1 psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -tAc \"select vault.create_secret('e2e vault value', 'e2e_secret')\" >/dev/null"
sr call POST /projects/demo2/actions/stop >/dev/null
STRICT_SRC="$(sr call POST /projects/demo2/backup | sed -n 's/.*"prefix":"\([^"]*\)".*/\1/p' || true)"
check "strict: backup of the stopped project ($STRICT_SRC)" test -n "$STRICT_SRC"
out="$(sr restore "$STRICT_SRC" strictcopy < "$KEY" 2>&1 || true)"; echo "$out"
check "strict: restore accepted" grep -q '"strict":true' <<<"$out"
check "strict: every counted row back" grep -q 'row counts match the backup' <<<"$out"
check "strict: Vault secrets decrypt" grep -q 'Vault secrets decrypt' <<<"$out"
if [ -d "$HANGAR_HOME/projects/strictcopy" ]; then
  check "strict copy: the Vault secret reads back" test "$(pgq strictcopy "select decrypted_secret from vault.decrypted_secrets where name = 'e2e_secret'")" = 'e2e vault value'
  check "strict copy: the Auth user" test "$(pgq strictcopy "select count(*) from auth.users where email = 'restore@$D'")" = 1
  check "strict copy: 3 rows" test "$(pgq strictcopy 'select count(*) from public.notes')" = 3
  check "strict copy: RLS on and both policies" test "$(pgq strictcopy "select (select relrowsecurity from pg_class where oid = 'public.notes'::regclass)::text || ' ' || count(*) from pg_policies where (schemaname, tablename, policyname) in (('public', 'notes', 'own'), ('storage', 'objects', 'own_files'))")" = 'true 2'
  check "strict copy: the Storage file" bash -c "find '$HANGAR_HOME/projects/strictcopy/volumes/storage' -path '*hello.txt*' -type f | grep -q ."
  sr call DELETE /projects/strictcopy '{"confirm":"strictcopy"}' >/dev/null
fi
# The same backup, with one row of public.notes lost on the way: a
# best-effort restore lets up to 5 rows go, a move's lets none.
BAD_SRC="$(sr tamper "$STRICT_SRC" < "$KEY" || true)"
out="$(sr restore "$BAD_SRC" strictbad < "$KEY" 2>&1 || true)"; echo "$out"
check "strict: one missing row is refused" grep -qE '^REFUSED .*(missing rows|row counts do not match).*public.notes: 4 in the backup, 3 restored' <<<"$out"
check "strict: the refused copy is gone" test ! -e "$HANGAR_HOME/projects/strictbad"
sr call POST /projects/demo2/actions/start >/dev/null
for _ in $(seq 1 60); do
  case "$(curl -s --cacert "$CA" -o /dev/null -w '%{http_code}' "https://demo2.$D/auth/v1/health" || true)" in 000 | 502 | 503) sleep 2 ;; *) break ;; esac
done
check "demo2 back after the freeze: same user and data" rc demo2 "https://demo2.$D" verify

step "clone: Vault's secrets decrypt on the copy"
# A clone is a new database with a new Vault key: it must carry the source's.
api POST /projects/demo2/clone '{"name":"Demo2 copy","slug":"democlone"}' >/dev/null
check "clone running" wait_running democlone
check "clone: the report says the key was copied" grep -q "Vault's key copied" <<<"$(api GET /projects/democlone)"
check "clone: the Vault secret reads back" test "$(pgq democlone "select decrypted_secret from vault.decrypted_secrets where name = 'e2e_secret'")" = 'e2e vault value'
cli project delete admin democlone --no-backup >/dev/null

step "one-click services: Postgres + Redis, backup, wipe, restore"
check "create postgres" bash -c "docker exec hangar-core-1 node --disable-warning=ExperimentalWarning apps/server/src/cli.ts service create admin postgres cidb | tee /dev/stderr | grep -q ': running'"
check "create redis" bash -c "docker exec hangar-core-1 node --disable-warning=ExperimentalWarning apps/server/src/cli.ts service create admin redis cicache | tee /dev/stderr | grep -q ': running'"
check "only on 127.0.0.1" bash -c "docker port hangar-svc-cidb 5432 | grep -q '^127.0.0.1:'"
docker exec hangar-svc-cidb psql -U app -d app -qc "create table t(v text); insert into t values ('ci ok');"
docker exec hangar-svc-cicache redis-cli set k 'ci ok' >/dev/null
out="$(cli service backup admin cidb || true)"; echo "$out"; SRC_DB="$(echo "$out" | awk '{print $3}')"
check "backup postgres" bash -c "[[ '$out' == 'backup: ok '* ]]"
out="$(cli service backup admin cicache || true)"; echo "$out"; SRC_CACHE="$(echo "$out" | awk '{print $3}')"
check "backup redis" bash -c "[[ '$out' == 'backup: ok '* ]]"
docker exec hangar-svc-cidb psql -U app -d app -qc "drop table t;"
docker exec hangar-svc-cicache redis-cli flushall >/dev/null
check "restore postgres" bash -c "docker exec -i hangar-core-1 node --disable-warning=ExperimentalWarning apps/server/src/cli.ts service restore admin cidb '$SRC_DB' < '$KEY' | grep -q ': running'"
check "restore redis" bash -c "docker exec -i hangar-core-1 node --disable-warning=ExperimentalWarning apps/server/src/cli.ts service restore admin cicache '$SRC_CACHE' < '$KEY' | grep -q ': running'"
check "postgres data back" bash -c "[ \"\$(docker exec hangar-svc-cidb psql -U app -d app -tAc 'select v from t')\" = 'ci ok' ]"
check "redis data back" bash -c "[ \"\$(docker exec hangar-svc-cicache redis-cli get k)\" = 'ci ok' ]"

step "PHP app: built without a Dockerfile, a command before going live, a failed one"
mkdir -p "$WORK/php/uploads"
cat > "$WORK/php/index.php" <<'PHP'
<?php
$u = parse_url(getenv('DATABASE_URL'));
$db = new PDO("pgsql:host={$u['host']};port={$u['port']};dbname=" . ltrim($u['path'], '/'), $u['user'], urldecode($u['pass']));
echo $_SERVER['HTTPS'] ?? 'http', ' ', $db->query('select v from php_release')->fetchColumn(), ' ', posix_getuid() ? 'user' : 'root';
PHP
cat > "$WORK/php/release.php" <<'PHP'
<?php
$u = parse_url(getenv('DATABASE_URL'));
$db = new PDO("pgsql:host={$u['host']};port={$u['port']};dbname=" . ltrim($u['path'], '/'), $u['user'], urldecode($u['pass']));
$db->exec("create table if not exists php_release(v text); delete from php_release; insert into php_release values ('released')");
PHP
echo '<?php echo "ran";' > "$WORK/php/uploads/x.php"
echo 'SECRET=1' > "$WORK/php/.hidden"
php_status() { api GET /apps/ciphp | node -e 'let s=""; process.stdin.on("data", (d) => (s += d)).on("end", () => { const d = JSON.parse(s).deployments[0]; console.log(d ? d.status : "none"); })'; }
php_deploy() { # uploads the source and waits for the deploy to end; prints how it ended
  tar czf - -C "$WORK/php" . | curl -sS --cacert "$CA" -b "$JAR" -c "$JAR" -H 'x-hangar: 1' -T - "$PANEL/api/apps/ciphp/source/archive?deploy=1" >&2
  for _ in $(seq 1 180); do
    st="$(php_status)"
    case "$st" in live | failed | error) break ;; esac
    sleep 5
  done
  if [ "$st" != live ]; then # why, for whoever reads this
    n="$(api GET /apps/ciphp | node -e 'let s=""; process.stdin.on("data", (d) => (s += d)).on("end", () => console.log(JSON.parse(s).deployments[0]?.id ?? 0))')"
    api GET "/apps/ciphp/deployments/$n/log" | tail -c 1500 >&2
  fi
  echo "$st"
}
phpget() { curl -s --cacert "$CA" -w ' %{http_code}' "https://ciphp.$D$1" || true; }
api POST /apps "{\"name\":\"CI PHP\",\"slug\":\"ciphp\",\"domain\":\"ciphp.$D\",\"services\":[\"cidb\"],\"releaseCommand\":\"php release.php\"}" >/dev/null
check "php: deployed" test "$(php_deploy)" = live
for _ in $(seq 1 30); do [ "$(phpget /)" = 'on released user 200' ] && break; sleep 2; done
check "php: https, the database and the command before going live" test "$(phpget /)" = 'on released user 200'
check "php: scripts among the uploads never run" test "$(phpget /uploads/x.php)" = ' 404'
check "php: hidden files are not served" test "$(phpget /.hidden)" = ' 404'
api PATCH /apps/ciphp '{"releaseCommand":"exit 3"}' >/dev/null
check "php: a failed command fails the deploy" test "$(php_deploy)" != live
check "php: the old version still answers" test "$(phpget /)" = 'on released user 200'

step "Persistent folders: kept by a deploy, backup, damage, restore"
api PATCH /apps/ciphp '{"releaseCommand":"php release.php","folders":["/app/uploads"]}' >/dev/null
check "folders: deployed" test "$(php_deploy)" = live
phpin() { docker exec "$(docker ps -q --filter label=hangar.app=ciphp | head -n 1)" "$@"; }
check "folders: the app can write to it" phpin sh -c 'echo "ci photo" > /app/uploads/ci.txt'
check "folders: deployed again" test "$(php_deploy)" = live
check "folders: the file is still there" test "$(phpin cat /app/uploads/ci.txt)" = 'ci photo'
out="$(cli app backup admin ciphp || true)"; echo "$out"; SRC_APP="$(echo "$out" | awk '{print $3}')"
check "folders: backup" bash -c "[[ '$out' == 'backup: ok '* ]]"
phpin sh -c 'echo broken > /app/uploads/ci.txt; echo x > /app/uploads/later.txt'
check "folders: restore" bash -c "docker exec -i hangar-core-1 node --disable-warning=ExperimentalWarning apps/server/src/cli.ts app restore admin ciphp '$SRC_APP' < '$KEY' | grep -q 'restored /app/uploads'"
check "folders: the file is back" test "$(phpin cat /app/uploads/ci.txt)" = 'ci photo'
check "folders: what came after the backup is gone" bash -c "! docker exec \$(docker ps -q --filter label=hangar.app=ciphp | head -n 1) test -e /app/uploads/later.txt"

step "backup verification and restore drill (newest backups opened in throwaway containers)"
check "nightly backup of everything" cli backup nightly admin
docker exec -i hangar-core-1 node --disable-warning=ExperimentalWarning apps/server/src/cli.ts backup verify admin < "$KEY" | tee "$WORK/verify.txt" || true
check "verify: a project" grep -q 'verify project:demo2: ok' "$WORK/verify.txt"
check "verify: every backup opens" bash -c "! grep -q ': FAILED' '$WORK/verify.txt'"
check "verify: Redis" grep -q 'verify service:cicache: ok' "$WORK/verify.txt"
check "verify: persistent folders of an app" grep -q 'verify app:ciphp: ok /app/uploads=ok' "$WORK/verify.txt"
drill_view() { api GET /restore-drill | node -e 'let s=""; process.stdin.on("data", (d) => (s += d)).on("end", () => { const v = JSON.parse(s); console.log(v.running ? "running" : "ended"); for (const i of v.last?.items ?? []) for (const c of i.checks) console.log(i.key, c.level, c.name, c.detail); })'; }
# The drill asks for a code that is at most 10 minutes old.
reauth() { grep -q '"ok":true' <<<"$(api POST /me/reauth "{\"method\":\"totp\",\"code\":\"$(totp_code)\"}")"; }
check "drill: signed in again with a code" reauth
node -e 'console.log(JSON.stringify({ identity: require("node:fs").readFileSync(process.argv[1], "utf8") }))' "$KEY" |
  curl -sS --cacert "$CA" -b "$JAR" -c "$JAR" -X POST "$PANEL/api/restore-drill/run" -H 'content-type: application/json' -H 'x-hangar: 1' -d @- -o /dev/null -w 'drill: %{http_code}\n'
for _ in $(seq 1 120); do drill_view > "$WORK/drill.txt"; grep -q '^running' "$WORK/drill.txt" || break; sleep 5; done
cat "$WORK/drill.txt"
check "drill: a project's database" grep -q '^project:demo2 ok database' "$WORK/drill.txt"
check "drill: persistent folders of an app" grep -q '^app:ciphp ok /app/uploads [1-9]' "$WORK/drill.txt"
check "drill: nothing left behind" bash -c "[ -z \"\$(docker ps -aq --filter label=hangar.drill)\$(docker volume ls -q --filter label=hangar.drill)\" ]"
cli app delete admin ciphp
check "folders: deleted with the app" test -z "$(docker volume ls -q --filter label=hangar.appfolder=ciphp)"
for s in cidb cicache; do cli service delete admin $s --no-backup; done

step "WordPress: installed by Hangar, backup while it runs, damage, restore"
check "create wordpress" bash -c "docker exec hangar-core-1 node --disable-warning=ExperimentalWarning apps/server/src/cli.ts service create admin wordpress ciwp ciwp.$D | tee /dev/stderr | grep -q ': running'"
wpdb() { docker exec hangar_svc_ciwp-db-1 bash -c 'MYSQL_PWD=$MARIADB_ROOT_PASSWORD mariadb -uroot -N wordpress -e "$1"' x "$1"; }
wpcode() { curl -s --cacert "$CA" -o /dev/null -w '%{http_code}' "https://ciwp.$D$1" || true; }
for _ in $(seq 1 30); do [ "$(wpcode /)" = 200 ] && break; sleep 2; done
check "wordpress: the site answers" test "$(wpcode /)" = 200
check "wordpress: the web installer is blocked" test "$(wpcode /wp-admin/install.php)" = 403
check "wordpress: the admin exists" test "$(wpdb 'select user_login from wp_users')" = admin
docker exec -u www-data hangar-svc-ciwp sh -c 'mkdir -p wp-content/uploads && echo "ci photo" > wp-content/uploads/ci.txt'
wpdb "update wp_options set option_value = 'CI site' where option_name = 'blogname'"
out="$(cli service backup admin ciwp || true)"; echo "$out"; SRC_WP="$(echo "$out" | awk '{print $3}')"
check "backup wordpress" bash -c "[[ '$out' == 'backup: ok '* ]]"
wpdb "drop table wp_posts; update wp_options set option_value = 'broken' where option_name = 'blogname'"
docker exec -u www-data hangar-svc-ciwp rm wp-content/uploads/ci.txt
docker exec -u www-data hangar-svc-ciwp sh -c 'mkdir -p wp-content/mu-plugins && echo "<?php broken(" > wp-content/mu-plugins/broken.php'
check "wordpress: the site is broken before the restore" test "$(wpcode /)" = 500
check "restore wordpress" bash -c "docker exec -i hangar-core-1 node --disable-warning=ExperimentalWarning apps/server/src/cli.ts service restore admin ciwp '$SRC_WP' < '$KEY' | grep -q ': running'"
check "wordpress: database back" test "$(wpdb "select option_value from wp_options where option_name = 'blogname'; select count(*) > 0 from wp_posts" | tr '\n' ' ')" = 'CI site 1 '
check "wordpress: the site answers again" test "$(wpcode /)" = 200
check "wordpress: files back" test "$(docker exec hangar-svc-ciwp cat wp-content/uploads/ci.txt)" = 'ci photo'
cli service delete admin ciwp --no-backup
check "wordpress: its images went with it" bash -c "! docker image inspect wordpress:7-php8.4-apache mariadb:11.8 >/dev/null 2>&1"

rm -f "$HANGAR_HOME/data/.ci-all" "$HANGAR_HOME/data/.ci-ro"

step "point-in-time recovery: back to a moment between two inserts"
check "pitr on" bash -c "docker exec hangar-core-1 node --disable-warning=ExperimentalWarning apps/server/src/cli.ts pitr enable admin demo2 | grep -q enabled.:true"
pg2() { docker exec -i hangar-demo2-db-1 psql -U supabase_admin -d postgres -tAc "$1"; }
pg2 "create table public.pitr_t (v int);" >/dev/null
pg2 "insert into public.pitr_t values (1);" >/dev/null
sleep 3
T_MID="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
sleep 3
# Separate calls: the commit must land before the WAL switch.
pg2 "insert into public.pitr_t values (2);" >/dev/null
pg2 "select pg_switch_wal();" >/dev/null
# The agent ships archived WAL every minute.
for _ in $(seq 1 30); do
  st="$(cli pitr status admin demo2)"
  grep -q '"pending":0' <<<"$st" && [ "$(ls "$HANGAR_HOME/projects/demo2/volumes/db/data/hangar_wal" 2>/dev/null | wc -l)" = 0 ] && grep -q lastShippedAt <<<"$st" && break
  sleep 10
done
sleep 70
check "pitr restore to $T_MID" bash -c "docker exec -i hangar-core-1 node --disable-warning=ExperimentalWarning apps/server/src/cli.ts pitr restore admin demo2 '$T_MID' 'Demo2 once' demo2-once < '$KEY' | tee /dev/stderr | grep -q ': running'"
check "pitr: only the first row" bash -c "[ \"\$(docker exec hangar-demo2-once-db-1 psql -U supabase_admin -d postgres -tAc 'select count(*) from public.pitr_t where v = 1')\" = 1 ] && [ \"\$(docker exec hangar-demo2-once-db-1 psql -U supabase_admin -d postgres -tAc 'select count(*) from public.pitr_t')\" = 1 ]"
check "pitr: the Vault secret reads back" test "$(pgq demo2-once "select decrypted_secret from vault.decrypted_secrets where name = 'e2e_secret'")" = 'e2e vault value'
check "pitr: Auth settings and e-mail template on the copy" auth_settings demo2-once
check "pitr: live project untouched" bash -c "[ \"\$(docker exec hangar-demo2-db-1 psql -U supabase_admin -d postgres -tAc 'select count(*) from public.pitr_t')\" = 2 ]"
cli project delete admin demo2-once --no-backup >/dev/null
cli pitr disable admin demo2 >/dev/null

step "disaster recovery: back up everything, wipe the server, ./hangar restore-all"
check "dr: service with data" bash -c "docker exec hangar-core-1 node --disable-warning=ExperimentalWarning apps/server/src/cli.ts service create admin postgres drdb | grep -q ': running'"
docker exec hangar-svc-drdb psql -U app -d app -qc "create table t(v text); insert into t values ('dr ok');"
cli backup nightly admin
# Wipe what this test made, by name: its projects and service with their
# data, Hangar itself (compose project "hangar") and $HANGAR_HOME. Nothing is
# chosen by a name prefix, and a step that fails stops the test.
DR_PROJECTS=(demo demo2)
DR_SERVICES=(drdb)
DR_COMPOSE=(hangar)
for p in "${DR_PROJECTS[@]}"; do DR_COMPOSE+=("hangar-$p"); done
for s in "${DR_SERVICES[@]}"; do DR_COMPOSE+=("hangar_svc_$s"); done
registry_is_ours() { # the registry holds exactly what the wipe below removes
  local st; st="$(cli status)" || return 1
  echo "$st"
  for p in "${DR_PROJECTS[@]}"; do grep -qE "^supabase +$p " <<<"$st" || return 1; done
  for s in "${DR_SERVICES[@]}"; do grep -qE "^service:[a-z0-9-]+ +$s " <<<"$st" || return 1; done
  [ "$(tail -n +2 <<<"$st" | grep -c .)" = $(( ${#DR_PROJECTS[@]} + ${#DR_SERVICES[@]} )) ]
}
check "dr: registry lists only the test's projects and service" registry_is_ours
for p in "${DR_PROJECTS[@]}"; do (cd "$HANGAR_HOME/projects/$p" && docker compose --profile '*' down -v --remove-orphans >/dev/null); done
for s in "${DR_SERVICES[@]}"; do (cd "$HANGAR_HOME/services/$s" && docker compose down -v --remove-orphans >/dev/null); done
"$SRC/hangar" down >/dev/null
for c in "${DR_COMPOSE[@]}"; do
  docker volume ls -q --filter "label=com.docker.compose.project=$c" | xargs -r docker volume rm >/dev/null
done
# The test's own tools (supabase-js for the data check) live under $HANGAR_HOME.
cp -a "$HANGAR_HOME/.cache/e2e" "$WORK/e2e-tools"
rm -rf "$HANGAR_HOME"
wiped() { # no container or volume of the test's compose projects is left
  local c
  for c in "${DR_COMPOSE[@]}"; do
    [ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$c")" ] || return 1
    [ -z "$(docker volume ls -q --filter "label=com.docker.compose.project=$c")" ] || return 1
  done
}
check "dr: server is empty" wiped
HANGAR_PANEL_URL="$PANEL" HANGAR_PROXY_MODE=caddy HANGAR_CADDY_LOCAL_CERTS=true HANGAR_DOMAIN_SUFFIX="$D" \
  HANGAR_YES=1 HANGAR_QUIET=1 "$SRC/install.sh"
for _ in $(seq 1 60); do docker cp hangar-caddy-1:/data/caddy/pki/authorities/local/root.crt "$CA" 2>/dev/null && break; sleep 2; done
umask 077
printf 'BACKUP_S3_ENDPOINT=http://127.0.0.1:9000\nBACKUP_S3_REGION=us-east-1\nBACKUP_S3_BUCKET=hangar-ci\nBACKUP_S3_ACCESS_KEY_ID=%s\nBACKUP_S3_SECRET_ACCESS_KEY=%s\n' "$S3_USER" "$S3_PASS" > "$WORK/target.env"
umask 022
# Its exit status counts on its own: any project, service or app that did
# not come back makes it fail, whatever the summary line says.
dr_rc=0
HANGAR_YES=1 HANGAR_RESTORE_TARGET="$WORK/target.env" HANGAR_RESTORE_KEY="$KEY" "$SRC/hangar" restore-all 2>&1 | tee "$WORK/dr.log" || dr_rc=$?
check "dr: restore-all exited 0 (got $dr_rc)" test "$dr_rc" = 0
check "dr: summary: projects 2/2" grep -q 'done: projects 2/2,' "$WORK/dr.log"
check "dr: summary: services 1/1" grep -q 'done: .*, services 1/1[, ]' "$WORK/dr.log"
check "dr: summary: apps 0/0 (the test makes none)" grep -q 'done: .*, apps 0/0 ' "$WORK/dr.log"
check "dr: no restore line reports a failure" bash -c "! grep -E '^\[restore-all\] .*(FAILED|NO BACKUP|could not be restored)' '$WORK/dr.log'"
check "dr: key file not left on the server" test ! -f "$HANGAR_HOME/restore/identity"
for _ in $(seq 1 30); do
  [ "$(curl -s --cacert "$CA" -o /dev/null -w '%{http_code}' "https://demo2.$D/auth/v1/health" || true)" != 000 ] && break
  sleep 2
done
check "dr: Auth settings and e-mail template are back" auth_settings demo2
mkdir -p "$HANGAR_HOME/.cache" && cp -a "$WORK/e2e-tools" "$HANGAR_HOME/.cache/e2e"
check "dr: demo2 data and its user (same keys)" rc demo2 "https://demo2.$D" verify
check "dr: service data back" bash -c "[ \"\$(docker exec hangar-svc-drdb psql -U app -d app -tAc 'select v from t')\" = 'dr ok' ]"
check "dr: old admin account (asks for its 2FA)" bash -c "curl -sS --cacert '$CA' -X POST '$PANEL/api/login' -H 'content-type: application/json' -H 'x-hangar: 1' \
  -d '{\"email\":\"admin@$D\",\"password\":\"$ADMIN_PW\"}' | grep -q needs2fa"
check "dr: new backups still go to the same bucket" bash -c "docker exec hangar-core-1 node --disable-warning=ExperimentalWarning apps/server/src/cli.ts backup run admin demo2 | grep -q ': ok '"
[ "$FAIL" -eq 0 ]
