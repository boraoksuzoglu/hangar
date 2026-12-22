#!/bin/sh
# Hangar installer. Short on purpose: read it before running it.
#
#   sudo ./install.sh
#
# What it does:
#   1. checks Docker and Docker Compose,
#   2. asks for the panel address and the proxy mode,
#   3. writes $HANGAR_HOME/hangar.env (mode 600) with freshly generated
#      secrets (generated here, never printed),
#   4. proxy: 'caddy' (clean server: Hangar runs Caddy on 80/443 and gets
#      certificates itself) or 'nginx' (nginx already on the server: installs
#      one include file, /etc/nginx/conf.d/hangar.conf, and a small
#      systemd-triggered helper that issues certificates and writes Hangar's
#      own vhosts; existing sites are not touched),
#   5. builds and starts Hangar, then shows the one-time setup link
#      (the first admin chooses their own password there); the last line,
#      "hangar-install: done panel=… public=… proxy=… admin=…", sums it up.
#
# Non-interactive: set the answers as environment variables. The panel
# address has no default and is required (example.com and other
# documentation names are refused); e.g. with your own domain:
#   HANGAR_PANEL_URL=https://hangar.your-domain HANGAR_PROXY_MODE=nginx \
#   HANGAR_YES=1 sudo -E ./install.sh
set -eu

HANGAR_HOME="${HANGAR_HOME:-/opt/hangar}"
SRC="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="$HANGAR_HOME/hangar.env"

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
# A host file from host/nginx with @HANGAR_HOME@ replaced (mode 644).
render_host_file() {
  sed "s|@HANGAR_HOME@|$HANGAR_HOME|g" "$1" > "$2.tmp" && chmod 644 "$2.tmp" && mv "$2.tmp" "$2"
}
# The panel address must be https: logins, session cookies and the join
# command (curl … | sudo sh) would otherwise travel unencrypted. Plain http
# only for this machine, or with HANGAR_ALLOW_INSECURE_PANEL=1. It is the
# bare origin (scheme, host, optional port) the core reads with new URL():
# the panel is served from the root of its own host name.
check_panel_url() {
  printf '%s\n' "$1" | grep -Eqx 'https?://(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*)(:[0-9]{1,5})?/?' ||
    die "panel address must look like https://hangar.your-domain (scheme and host name only, no path), got '$1'"
  if placeholder_host "$(panel_url_host "$1")"; then
    die "panel address '$1' is a documentation placeholder; use the real domain whose DNS record points at this server"
  fi
  case "$1" in
    https://?*) ;;
    http://localhost | http://localhost[:/]* | http://127.0.0.1 | http://127.0.0.1[:/]* | "http://[::1]" | "http://[::1]"[:/]*) ;;
    http://?*) [ "${HANGAR_ALLOW_INSECURE_PANEL:-}" = 1 ] || die "panel address must start with https:// (plain http only for localhost/127.0.0.1/[::1], or set HANGAR_ALLOW_INSECURE_PANEL=1 to allow it anyway)" ;;
    *) die "panel address must start with https://" ;;
  esac
}
# The host name of a panel address, lower case, without port.
panel_url_host() {
  h="${1#*://}"; h="${h%%/*}"
  case "$h" in
    \[*) h="${h%%]*}]" ;;
    *) h="${h%%:*}" ;;
  esac
  printf '%s' "$h" | tr 'A-Z' 'a-z'
}
# Names reserved for documentation and examples (RFC 2606/6761): the setup
# link and every login would point at a host that is not this server.
placeholder_host() {
  case "${1%.}" in
    example | *.example | example.com | *.example.com | example.net | *.example.net | example.org | *.example.org | invalid | *.invalid) return 0 ;;
  esac
  return 1
}
# A localhost port Hangar may bind (above 1024, like HANGAR_PORT_RANGE).
valid_port() {
  case "$1" in '' | *[!0-9]*) return 1 ;; esac
  [ "${#1}" -le 5 ] && [ "$1" -gt 1024 ] && [ "$1" -le 65535 ]
}
# The answers are checked before anything is written: hangar.env is kept on
# the next run, so a bad value saved once would stay.
check_settings() {
  lo="${HANGAR_PORT_RANGE%%-*}"; hi="${HANGAR_PORT_RANGE#*-}"
  case "$HANGAR_PORT_RANGE" in *-*) ;; *) lo="" ;; esac
  { valid_port "$lo" && valid_port "$hi" && [ "$hi" -gt "$lo" ]; } ||
    die "port range must look like 54100-54999 (above 1024, FROM below TO), got '$HANGAR_PORT_RANGE'"
  valid_port "$HANGAR_CORE_PORT" || die "panel port must be a number from 1025 to 65535, got '$HANGAR_CORE_PORT'"
  if [ "$HANGAR_CORE_PORT" -ge "$lo" ] && [ "$HANGAR_CORE_PORT" -le "$hi" ]; then
    die "panel port $HANGAR_CORE_PORT is inside the port range $HANGAR_PORT_RANGE"
  fi
  if [ -n "$HANGAR_DOMAIN_SUFFIX" ] &&
    ! printf '%s\n' "$HANGAR_DOMAIN_SUFFIX" | grep -Eqx '([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}'; then
    die "domain suffix must be a domain (e.g. apps.example.com), got '$HANGAR_DOMAIN_SUFFIX'"
  fi
}
ask() { # var prompt default
  eval "cur=\${$1:-}"
  if [ -n "$cur" ]; then return; fi
  if [ -n "${HANGAR_YES:-}" ] || [ ! -t 0 ]; then eval "$1=\$3"; return; fi
  printf '%s [%s]: ' "$2" "$3"
  # shellcheck disable=SC2034 # read by the eval below
  read -r ans
  eval "$1=\${ans:-\$3}"
}

# ---------- 1. checks ----------
[ "$(id -u)" = 0 ] || die "run as root (sudo ./install.sh)"
[ "$(uname -s)" = Linux ] || die "Hangar runs on Linux"
# The installation path goes into systemd units and the nginx include
# (render_host_file): absolute, and no characters those files would misread.
case "$HANGAR_HOME" in
  /*) ;;
  *) die "HANGAR_HOME must be an absolute path, got '$HANGAR_HOME'" ;;
esac
case "$HANGAR_HOME" in
  *[!A-Za-z0-9._/-]* | */../* | */.. | */./* | */.) die "HANGAR_HOME may only contain letters, digits, '.', '_', '-' and '/', got '$HANGAR_HOME'" ;;
esac
command -v docker >/dev/null || die "Docker is not installed: https://docs.docker.com/engine/install/"
docker info >/dev/null 2>&1 || die "Docker daemon is not running"
# The command's own status (not a pipeline's): a missing plugin must not pass as an empty version.
cv="$(docker compose version --short 2>/dev/null)" || die "Docker Compose v2 plugin is missing"
cv="${cv#v}"
case "$cv" in
  [0-9]*.[0-9]*) ;;
  *) die "Docker Compose v2 plugin is missing (no version from 'docker compose version')" ;;
esac
case "$cv" in
  1.*|2.[0-9].*|2.1[0-9].*|2.2[0-3].*) die "Docker Compose $cv is too old (need 2.24+)" ;;
esac
command -v openssl >/dev/null || die "openssl is required"
command -v curl >/dev/null || die "curl is required"
# A joined server gets its source from the panel; the main one is a clone.
if [ "${HANGAR_ROLE:-main}" != node ]; then
  command -v git >/dev/null || die "git is required: Hangar updates itself from its Git checkout (install it, e.g. apt install git)"
fi
# This folder is Hangar's checkout: updates from the panel pull into it, and
# outside $HANGAR_HOME it is mounted into the agent (a ':' breaks the mount).
case "$SRC" in
  *:*) die "the Hangar folder '$SRC' contains ':'; clone it to $HANGAR_HOME/src instead" ;;
esac
say "Docker $(docker version --format '{{.Server.Version}}'), Compose $cv, $(uname -m)"

# ---------- 2. questions ----------
# HANGAR_ROLE=node: a server joining an existing Hangar (the panel's join
# command sets it, with HANGAR_PANEL_URL and HANGAR_NODE_TOKEN). It runs only
# the agent, which connects out to that panel.
ROLE="${HANGAR_ROLE:-main}"
if [ "$ROLE" = node ]; then
  [ -n "${HANGAR_PANEL_URL:-}" ] && [ -n "${HANGAR_NODE_TOKEN:-}" ] || die "joining needs HANGAR_PANEL_URL and HANGAR_NODE_TOKEN (use the command from the panel)"
  check_panel_url "$HANGAR_PANEL_URL"
fi
if [ -f "$ENV_FILE" ]; then
  say "$ENV_FILE exists: keeping its settings and secrets."
  if [ "$ROLE" != node ]; then
    kept="$(grep '^HANGAR_PANEL_URL=' "$ENV_FILE" | cut -d= -f2-)"
    if [ -z "$kept" ] || placeholder_host "$(panel_url_host "$kept")"; then
      say "warning: HANGAR_PANEL_URL in $ENV_FILE is '${kept:-empty}', not this server's real address."
      say "         Set it to the panel's https:// address in $ENV_FILE, then run: sudo $SRC/hangar up"
    fi
  fi
  if [ "$ROLE" = node ]; then
    grep -q '^HANGAR_ROLE=node' "$ENV_FILE" || die "$ENV_FILE belongs to a main Hangar"
    # Joining again (new token): replace the token, keep the rest.
    tmp="$ENV_FILE.tmp"
    { grep -v '^HANGAR_NODE_TOKEN=' "$ENV_FILE"; echo "HANGAR_NODE_TOKEN=$HANGAR_NODE_TOKEN"; } > "$tmp"
    chmod 600 "$tmp" && mv "$tmp" "$ENV_FILE"
  fi
else
  # Required, no default: a guessed address would be saved and kept.
  if [ -z "${HANGAR_PANEL_URL:-}" ]; then
    if [ -n "${HANGAR_YES:-}" ] || [ ! -t 0 ]; then
      die "set HANGAR_PANEL_URL to the panel's address (e.g. HANGAR_PANEL_URL=https://hangar.your-domain); it has no default"
    fi
    while [ -z "${HANGAR_PANEL_URL:-}" ]; do
      printf 'Panel address, a domain whose DNS points here (https://...): '
      read -r HANGAR_PANEL_URL || die "no panel address given"
    done
  fi
  check_panel_url "$HANGAR_PANEL_URL"
  HANGAR_PANEL_URL="${HANGAR_PANEL_URL%/}"
  def_mode=caddy
  command -v nginx >/dev/null 2>&1 && def_mode=nginx
  ask HANGAR_PROXY_MODE "Proxy: 'caddy' (Hangar's own, ports 80/443), 'nginx' (the nginx already on this server) or 'none'" "$def_mode"
  case "$HANGAR_PROXY_MODE" in nginx|caddy|none) ;; *) die "unknown proxy mode" ;; esac
  ask HANGAR_PORT_RANGE "Localhost port range for project gateways" "54100-54999"
  ask HANGAR_CORE_PORT "Localhost port for the panel" "54000"
  ask HANGAR_DOMAIN_SUFFIX "Suggested project domain suffix (empty = none)" ""
  if [ "$HANGAR_PROXY_MODE" = nginx ]; then
    ask HANGAR_NGINX_ACME_WEBROOT "certbot webroot" "/var/www/letsencrypt"
    def_inc=""
    [ -f /etc/nginx/snippets/cloudflare-realip.conf ] && def_inc="/etc/nginx/snippets/cloudflare-realip.conf"
    ask HANGAR_NGINX_EXTRA_INCLUDES "Extra nginx includes for every vhost (comma separated)" "$def_inc"
    ask HANGAR_CERTBOT_EMAIL "E-mail for Let's Encrypt (empty = none)" ""
  fi
  if [ "$HANGAR_PROXY_MODE" = caddy ]; then
    ask HANGAR_CADDY_EMAIL "E-mail for Let's Encrypt (empty = none)" ""
    ask HANGAR_CADDY_TRUSTED_PROXIES "CDN in front (e.g. Cloudflare IP ranges, space separated; empty = none)" ""
  fi
  check_settings
fi

# ---------- 3. hangar.env ----------
umask 077
mkdir -p "$HANGAR_HOME/projects" "$HANGAR_HOME/data" "$HANGAR_HOME/config" "$HANGAR_HOME/bin"
chmod 700 "$HANGAR_HOME/projects" "$HANGAR_HOME/config"
# The core runs as uid 1000 inside its container.
chown 1000:1000 "$HANGAR_HOME/data"
chmod 700 "$HANGAR_HOME/data"
if [ ! -f "$ENV_FILE" ]; then
  tmp="$ENV_FILE.tmp"
  {
    echo "# Hangar settings. Secrets below were generated on this machine."
    echo "HANGAR_HOME=$HANGAR_HOME"
    echo "HANGAR_PANEL_URL=$HANGAR_PANEL_URL"
    echo "HANGAR_PROXY_MODE=$HANGAR_PROXY_MODE"
    echo "HANGAR_CORE_PORT=$HANGAR_CORE_PORT"
    echo "HANGAR_PORT_RANGE=$HANGAR_PORT_RANGE"
    echo "HANGAR_DOMAIN_SUFFIX=$HANGAR_DOMAIN_SUFFIX"
    echo "HANGAR_STUDIO_IDLE_MINUTES=20"
    echo "HANGAR_NGINX_ACME_WEBROOT=${HANGAR_NGINX_ACME_WEBROOT:-/var/www/letsencrypt}"
    echo "HANGAR_NGINX_EXTRA_INCLUDES=${HANGAR_NGINX_EXTRA_INCLUDES:-}"
    echo "HANGAR_CERTBOT_EMAIL=${HANGAR_CERTBOT_EMAIL:-}"
    echo "HANGAR_CADDY_EMAIL=${HANGAR_CADDY_EMAIL:-}"
    echo "HANGAR_CADDY_TRUSTED_PROXIES='${HANGAR_CADDY_TRUSTED_PROXIES:-}'"
    echo "HANGAR_CADDY_LOCAL_CERTS=${HANGAR_CADDY_LOCAL_CERTS:-false}"
    echo "HANGAR_BACKUP_AGE_RECIPIENT=${HANGAR_BACKUP_AGE_RECIPIENT:-}"
    echo "HANGAR_AGENT_TOKEN=$(openssl rand -hex 32)"
    [ "${HANGAR_ALLOW_INSECURE_PANEL:-}" = 1 ] && echo "HANGAR_ALLOW_INSECURE_PANEL=1"
    if [ "$ROLE" = node ]; then
      echo "HANGAR_ROLE=node"
      echo "HANGAR_NODE_TOKEN=$HANGAR_NODE_TOKEN"
    fi
  } > "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
  say "wrote $ENV_FILE (600)"
fi
umask 022
# Static sites are served from here by the proxy (nginx workers run as
# www-data): this tree is world-readable, $HANGAR_HOME only traversable.
mkdir -p "$HANGAR_HOME/sites"
chmod 755 "$HANGAR_HOME/sites"
chmod o+x "$HANGAR_HOME"

mode="$(grep '^HANGAR_PROXY_MODE=' "$ENV_FILE" | cut -d= -f2)"

# ---------- 4. BYO nginx ----------
if [ "$mode" = nginx ]; then
  command -v nginx >/dev/null || die "nginx mode needs nginx on this server"
  command -v certbot >/dev/null || die "nginx mode needs certbot (apt install certbot)"
  command -v systemctl >/dev/null || die "nginx mode needs systemd"
  webroot="$(grep '^HANGAR_NGINX_ACME_WEBROOT=' "$ENV_FILE" | cut -d= -f2)"
  mkdir -p "$webroot" "$HANGAR_HOME/proxy/nginx/sites" "$HANGAR_HOME/proxy/nginx/rendered" "$HANGAR_HOME/proxy/nginx/status"
  touch "$HANGAR_HOME/proxy/nginx/trigger" "$HANGAR_HOME/proxy/nginx/domains.list"
  install -m 755 "$SRC/host/nginx/hangar-nginx-sync" "$HANGAR_HOME/bin/hangar-nginx-sync"
  # The units and the include are templates: they point at this $HANGAR_HOME.
  render_host_file "$SRC/host/nginx/hangar-nginx-sync.service" /etc/systemd/system/hangar-nginx-sync.service
  render_host_file "$SRC/host/nginx/hangar-nginx-sync.path" /etc/systemd/system/hangar-nginx-sync.path
  conf=/etc/nginx/conf.d/hangar.conf
  render_host_file "$SRC/host/nginx/hangar.conf" "$conf.new"
  if ! cmp -s "$conf.new" "$conf" 2>/dev/null; then
    # Keep the include that is there now until the new one passes nginx -t
    # and the reload: on failure it is put back as it was (or, on a first
    # install, the new one is removed). conf.d loads only *.conf files.
    had_conf=""
    if [ -f "$conf" ]; then
      cp -p "$conf" "$conf.prev" || die "could not copy $conf to $conf.prev; nothing changed"
      had_conf=1
    fi
    mv "$conf.new" "$conf"
    if nginx -t >/dev/null 2>&1 && systemctl reload nginx; then
      rm -f "$conf.prev"
      if [ -n "$had_conf" ]; then say "nginx: updated $conf"; else say "nginx: added $conf"; fi
    else
      if [ -n "$had_conf" ]; then mv "$conf.prev" "$conf"; else rm -f "$conf"; fi
      nginx -t || true
      if [ -n "$had_conf" ]; then
        die "nginx -t or the reload failed with Hangar's new include; the previous $conf is back, nginx unchanged"
      fi
      die "nginx -t or the reload failed with Hangar's include; removed it again, nginx unchanged"
    fi
  fi
  rm -f "$conf.new"
  systemctl daemon-reload
  systemctl enable --now hangar-nginx-sync.path >/dev/null
fi

# ---------- 4b. built-in Caddy ----------
if [ "$mode" = caddy ]; then
  for port in 80 443; do
    if ss -ltnH "sport = :$port" 2>/dev/null | grep -q .; then
      if ! docker ps --format '{{.Names}}' | grep -qx hangar-caddy-1; then
        by="$(ss -ltnpH "sport = :$port" 2>/dev/null | sed -n 's/.*users:(("\([^"]*\)".*/\1/p' | head -n 1)"
        die "port $port is in use${by:+ by $by}; caddy mode needs 80 and 443 (use nginx mode if a web server already runs here)"
      fi
    fi
  done
  mkdir -p "$HANGAR_HOME/proxy/caddy"
  [ -f "$HANGAR_HOME/proxy/caddy/Caddyfile" ] || printf '# Managed by Hangar.\n{\n}\n' > "$HANGAR_HOME/proxy/caddy/Caddyfile"
fi

# ---------- 5. start ----------
"$SRC/hangar" up || die "Hangar did not start; see: sudo $SRC/hangar logs agent (and core)"
say ""
if [ "$ROLE" = node ]; then
  say "This server is joined to $(grep '^HANGAR_PANEL_URL=' "$ENV_FILE" | cut -d= -f2-) (panel: Settings -> Servers)."
  exit 0
fi
panel="$(grep '^HANGAR_PANEL_URL=' "$ENV_FILE" | cut -d= -f2-)"
say "Panel: $panel"
# './hangar up' above checked the core on this machine (127.0.0.1). Whether
# the public address works too (DNS, firewall, certificate) is a separate
# question: ask it the way a browser would, and say which one failed.
public=""
case "$panel" in
  http://localhost* | http://127.0.0.1* | "http://[::1]"*) public=ok ;;
  *)
    for _ in 1 2 3 4; do
      if curl -fsS -o /dev/null --max-time 5 "$panel/api/state" 2>/dev/null; then public=ok; break; fi
      sleep 3
    done
    if [ -z "$public" ] && curl -kfsS -o /dev/null --max-time 5 "$panel/api/state" 2>/dev/null; then public=untrusted; fi
    ;;
esac
case "$public" in
  ok) say "Ready: the core answers locally and the panel answers at $panel." ;;
  untrusted) say "The core is running. $panel answers, but its certificate is not trusted yet (still being issued, or local certificates)." ;;
  *) say "The core is running locally, but $panel does not answer from this server yet." ;;
esac
if [ "$mode" != none ]; then
  [ "$public" = ok ] || say "Point the panel's DNS record at this server; the certificate is requested automatically."
else
  port="$(grep '^HANGAR_CORE_PORT=' "$ENV_FILE" | cut -d= -f2)"
  say "Proxy mode 'none': the panel listens on 127.0.0.1:${port:-54000}. Point your reverse proxy at it"
  say "and set HANGAR_TRUSTED_PROXIES in $ENV_FILE to its address (then: sudo $SRC/hangar up)."
  say "Each project and app shows its own local address (127.0.0.1:<port>) on its page in the panel."
fi
# Updates from the panel pull into this checkout.
if [ ! -d "$SRC/.git" ]; then
  say "Note: $SRC is not a Git checkout, so updating from the panel will not work."
  say "Install from a clone instead: git clone https://github.com/boraoksuzoglu/hangar.git $HANGAR_HOME/src"
elif [ "$SRC" != "$HANGAR_HOME/src" ]; then
  say "Hangar's folder is $SRC: updates from the panel pull into it, so keep it there."
fi
if [ -t 1 ] && [ -z "${HANGAR_QUIET:-}" ]; then
  "$SRC/hangar" setup-link
else
  say "Show the one-time admin setup link with: sudo $SRC/hangar setup-link"
fi
# The outcome in one line for scripts and AI agents (docs: install-with-ai);
# no secrets. public: ok, untrusted (certificate) or unreachable. admin:
# pending (the setup link is waiting) or exists.
admin=exists
[ -f "$HANGAR_HOME/data/setup-url.txt" ] && admin=pending
say "hangar-install: done panel=$panel public=${public:-unreachable} proxy=$mode admin=$admin"
