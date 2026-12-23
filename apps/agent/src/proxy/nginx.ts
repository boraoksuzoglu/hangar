// BYO nginx mode: render one vhost per domain into
// $HANGAR_HOME/proxy/nginx/rendered and ask the host helper
// (host/nginx/hangar-nginx-sync, run by systemd as root) to get the
// certificate, install the vhost, test and reload nginx.
//
// Rendered files contain placeholders the helper fills in for the local
// nginx: #HANGAR_LISTEN_443# (#HANGAR_LISTEN_443_DEFAULT# for a
// default_server) and #HANGAR_SSL_OPTIONS#.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HANGAR_HOME } from '../supabase/projects.ts';
import { ASSET_EXTS, headerPlan, staticConfig, type Redirect, type StaticConfig } from '../apps/static-sites.ts';
import {
  checkHostRedirect,
  checkSiteRedirects,
  checkSiteRoutes,
  orderedPaths,
  pathReEscape,
  redirectBase,
  underRoute,
  type HostRedirect,
  type PathRedirect,
  type PathRoute,
  siteRevision,
} from './routes.ts';
import { agentConfig } from '../lib/config.ts';
import { DOMAIN_RE } from '../lib/patterns.ts';

const ROOT = path.join(HANGAR_HOME, 'proxy/nginx');
const RENDERED = path.join(ROOT, 'rendered');
const STATUS = path.join(ROOT, 'status');
// Per-project/app request logs for the statistics (stats.ts reads and
// empties them every minute). Only Hangar's own vhosts write here.
export const LOGS = path.join(HANGAR_HOME, 'proxy/logs');
const accessLog = (name: string) => `\n        access_log ${LOGS}/${name}.log combined buffer=16k flush=30s;`;
const CORE_PORT = agentConfig().corePort;

// On a joined server the panel is not on localhost: Studio sign-in and its
// session check go to the panel over HTTPS, with this server's relay key
// (the SHA-256 of its token: good for Studio checks of its own projects only).
export const NODE_PANEL = agentConfig().nodeToken ? agentConfig().panelUrl : '';
export const NODE_RELAY = agentConfig().nodeToken
  ? crypto.createHash('sha256').update(agentConfig().nodeToken).digest('hex')
  : '';
export const NODE_PANEL_HOST = NODE_PANEL.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
const ACME_WEBROOT = agentConfig().nginxAcmeWebroot;
const EXTRA_INCLUDES = agentConfig().nginxExtraIncludes;

function relayToPanel() {
  const head = `
        proxy_ssl_server_name on;
        # The panel's redirects (to itself, e.g. after a sign-in) stay as they are.
        proxy_redirect off;
        proxy_set_header Host ${NODE_PANEL_HOST};
        proxy_set_header X-Hangar-Node ${NODE_RELAY};
        proxy_set_header X-Hangar-Host $host;
        proxy_set_header X-Real-IP $remote_addr;`;
  return `    location ^~ /__hangar/ {
        proxy_pass ${NODE_PANEL};${head}
    }
    location = /__hangar_studio_auth {
        internal;
        proxy_pass ${NODE_PANEL}/__hangar/studio-auth;${head}
        proxy_pass_request_body off;
        proxy_set_header Content-Length "";
        proxy_set_header X-Forwarded-Uri "";
        proxy_set_header X-Original-URI $request_uri;
    }`;
}

export type Site = {
  domain: string;
  // routes: a path-only host: nothing at its root (404), only the path
  // routes other apps serve on it.
  kind: 'panel' | 'project' | 'app' | 'static' | 'redirect' | 'routes';
  gwPort?: number;
  slug?: string;
  port?: number;
  // static: files of deploy <deploy> in $HANGAR_HOME/sites/<slug>/, served by the proxy.
  deploy?: number;
  cleanUrls?: boolean;
  spa?: 'auto' | 'on' | 'off';
  stopped?: boolean;
  // redirect: every request goes to https://<target> (same path and query),
  // or (to) to any URL (proxy/routes.ts).
  target?: string;
  to?: HostRedirect;
  // Filled in by the agent before rendering (static sites).
  static?: StaticConfig;
  // app: seconds without data before the proxy gives up (default 3600 in
  // nginx, none in Caddy).
  timeout?: number;
  // app / static / routes: prefixes of this domain served by other apps (proxy/routes.ts).
  routes?: PathRoute[];
  // app / static / routes / redirect: prefixes of this domain that redirect to any URL.
  redirects?: PathRedirect[];
  // app / static: host names no other site serves on this server go to it
  // (at most one per server; see catchAllFiles).
  catchAll?: boolean;
  // Caddy: a certificate copied from the server this one stands by for
  // (failover/certs.ts), filled in by the agent.
  tls?: string;
};

export const validDomain = (d: string) => DOMAIN_RE.test(d);

const proxyHeadersFor = (timeout = 3600) => `
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $hangar_connection_upgrade;
        proxy_buffering off;
        proxy_request_buffering off;
        # Supabase sessions arrive as several large Set-Cookie headers; the
        # 4-8k default ends in "upstream sent too big header" (502).
        proxy_buffer_size 64k;
        proxy_buffers 8 64k;
        proxy_busy_buffers_size 128k;
        proxy_read_timeout ${timeout}s;
        proxy_send_timeout ${timeout}s;`;
const proxyHeaders = proxyHeadersFor();

function httpServer(domain: string, redirect: boolean, to = '$host') {
  return `server {
    listen 80;
    listen [::]:80;
    server_name ${domain};
    location ^~ /.well-known/acme-challenge/ {
        root ${ACME_WEBROOT};
        default_type text/plain;
    }
    location / {
        ${redirect ? `return 301 https://${to}$request_uri;` : 'return 404;'}
    }
}
`;
}

function httpsHead(domain: string, site?: Site) {
  return `server {
    #HANGAR_LISTEN_443#
    server_name ${domain};
    ssl_certificate     /etc/letsencrypt/live/${domain}/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/${domain}/privkey.pem;
    #HANGAR_SSL_OPTIONS#
${EXTRA_INCLUDES.map((f) => `    include ${f};`).join('\n')}
    client_max_body_size 100m;
    add_header X-Content-Type-Options "nosniff" always;

    # A trailing dot (x.example.com.) is a different origin for browsers.
    if ($http_host ~ "\\.(:[0-9]+)?$") {
        return 301 https://${domain}$request_uri;
    }
${site?.routes?.length || site?.redirects?.length ? pathLocations(site) : ''}`;
}

// ---------------- static sites ----------------

// PCRE: every character that is not plainly literal gets a backslash (the
// paths' character set has no quotes, backslashes or "$", see static-sites.ts).
const reEscape = (s: string) => s.replace(/[^A-Za-z0-9/_-]/g, (c) => `\\${c}`);
// Request paths are matched on $request_uri (raw, as sent): captures from it
// cannot carry decoded CR/LF into a Location header.
const uriPattern = (p: { path: string; prefix: boolean }) =>
  p.prefix ? `~^${reEscape(p.path)}` : `~^${reEscape(p.path)}(\\?|$)`;

function redirectLocation(r: Redirect): string {
  if (r.status === 200) {
    return r.splat
      ? `    location ^~ "${r.from}" {\n        try_files $uri $uri/ "${r.to}";\n    }`
      : `    location = "${r.from}" {\n        try_files $uri "${r.to}";\n    }`;
  }
  const hasQuery = r.to.includes('?');
  const args = hasQuery ? '' : '$is_args$args';
  if (!r.splat) return `    location = "${r.from}" {\n        return ${r.status} "${r.to}${args}";\n    }`;
  const withSplat = r.to.replaceAll(':splat', '$1') + (hasQuery ? '' : '$2');
  const without = r.to.replaceAll(':splat', '') + args;
  return `    location ^~ "${r.from}" {
        if ($request_uri ~ "^${reEscape(r.from)}([^?]*)(\\?.*)?$") {
            return ${r.status} "${withSplat}";
        }
        return ${r.status} "${without}";
    }`;
}

function staticBody(site: Site, st: StaticConfig): { maps: string; body: string } {
  if (st.stopped)
    return {
      maps: '',
      body: `${httpsHead(site.domain, site)}
    # Stopped in Hangar.
    location / {
        return 503;
    }
}
`,
    };
  const id = crypto.createHash('sha256').update(site.domain).digest('hex').slice(0, 12);
  const maps: string[] = [];
  const adds: string[] = [];
  headerPlan(st.headers).forEach((h, i) => {
    const v = `$hangar_${id}_${i}`;
    const lines = [...h.rules].reverse().map((r) => `    "${uriPattern(r)}" "${r.value}";`);
    if (h.assets) lines.push(`    "~*^[^?]*\\.(${ASSET_EXTS})(\\?|$)" "${h.assets}";`);
    lines.push(`    default "${h.fallback}";`);
    maps.push(`# ${h.name}\nmap $request_uri ${v} {\n${lines.join('\n')}\n}\n`);
    adds.push(`    add_header ${h.name} ${v}${h.always ? ' always' : ''};`);
  });
  const fallback = st.spa ? '/index.html' : '=404';
  const tryPage = st.cleanUrls ? `$uri $uri.html $uri/ ${fallback}` : `$uri $uri/ ${fallback}`;
  const body = `${httpsHead(site.domain, site)}
    root ${st.root};
    index index.html;
    disable_symlinks on from=$document_root;${site.slug ? `\n    access_log ${LOGS}/app-${site.slug}.log combined buffer=16k flush=30s;` : ''}

    gzip on;
    gzip_vary on;
    gzip_comp_level 5;
    gzip_min_length 256;
    gzip_types text/css text/plain text/xml text/javascript application/javascript application/json application/xml application/rss+xml application/atom+xml application/manifest+json image/svg+xml font/ttf font/otf application/vnd.ms-fontobject;

    # Headers: defaults, then the site's _headers (see the maps above).
${adds.join('\n')}
${
  st.has404
    ? `
    # A folder without index.html is "not found", not "forbidden".
    error_page 404 /404.html;
    error_page 403 =404 /404.html;
    location = /404.html {
        internal;
    }
`
    : `
    # A folder without index.html is "not found", not "forbidden".
    error_page 403 = @hangar_not_found;
    location @hangar_not_found {
        return 404;
    }
`
}${
    st.redirects.length
      ? `
    # _redirects
${st.redirects.map(redirectLocation).join('\n')}
`
      : ''
  }
    # Assets: the file or a 404, never a page.
    location ~* \\.(${ASSET_EXTS})$ {
        try_files $uri =404;
    }

    # Text files as UTF-8 text, also for AI tools (llms.txt, page.md):
    # nginx's mime.types has no .md, and text/plain carries no charset.
    location ~* \\.md$ {
        types { }
        default_type "text/markdown; charset=utf-8";
        try_files $uri =404;
    }
    location ~* \\.txt$ {
        charset utf-8;
        try_files $uri =404;
    }
${
  st.cleanUrls
    ? `
    # Clean URLs: /about.html -> /about, /docs/index.html -> /docs/
    location ~ \\.html$ {
        if ($request_uri ~ "^([^?]*/)index\\.html(\\?.*)?$") {
            return 301 "$1$2";
        }
        if ($request_uri ~ "^([^?]*)\\.html(\\?.*)?$") {
            return 301 "$1$2";
        }
        try_files $uri =404;
    }
`
    : ''
}
    location / {
        try_files ${tryPage};
    }
}
`;
  return { maps: maps.join('\n'), body };
}

export function renderSite(site: Site): { acme: string; full: string } {
  checkSiteRoutes(site.domain, site.routes, site.timeout);
  checkSiteRedirects(site.domain, site.redirects, site.routes);
  const head = `# Managed by Hangar. Do not edit: changes are overwritten.\n`;
  const acme = head + httpServer(site.domain, false);
  let body: string;
  if (site.kind === 'redirect' && site.to) {
    // To any URL: port 80 goes to HTTPS first (like every site), then here.
    checkHostRedirect(site.domain, site.to);
    const to = site.to;
    body = `${httpsHead(site.domain, site)}
    # Redirect to another address${to.keepPath ? ' (path and query kept)' : ''}.
    location / {
        return ${to.status} "${to.keepPath ? `${redirectBase(to.url)}$request_uri` : to.url}";
    }
}
`;
    return { acme, full: head + httpServer(site.domain, true) + body };
  }
  if (site.kind === 'redirect') {
    if (!site.target || !validDomain(site.target))
      throw new Error(`redirect site ${site.domain} needs a target domain`);
    body = `${httpsHead(site.domain, site)}
    location / {
        return 301 https://${site.target}$request_uri;
    }
}
`;
    return { acme, full: head + httpServer(site.domain, true, site.target) + body };
  }
  if (site.kind === 'routes') {
    body = `${httpsHead(site.domain, site)}
    # A path-only host: nothing here but the paths above.
    location / {
        return 404;
    }
}
`;
    return { acme, full: head + httpServer(site.domain, true) + body };
  }
  if (site.kind === 'static') {
    if (!site.static) throw new Error(`static site ${site.domain} is not resolved`);
    const st = staticBody(site, site.static);
    return { acme, full: head + (st.maps ? `${st.maps}\n` : '') + httpServer(site.domain, true) + st.body };
  }
  if (site.kind === 'panel' || site.kind === 'app') {
    const upstream = site.kind === 'panel' ? (site.port ?? CORE_PORT) : site.port;
    if (!upstream || !Number.isInteger(upstream)) throw new Error(`app site ${site.domain} needs a port`);
    body = `${httpsHead(site.domain, site.kind === 'app' ? site : undefined)}
    location / {
        proxy_pass http://127.0.0.1:${upstream};${site.kind === 'app' ? proxyHeadersFor(site.timeout) : proxyHeaders}${site.kind === 'app' && site.slug ? accessLog(`app-${site.slug}`) : ''}
    }
}
`;
  } else {
    const gw = `http://127.0.0.1:${site.gwPort}`;
    body = `${httpsHead(site.domain)}
    # Supabase APIs: straight to the project's gateway.
    location ~ ^/(auth|rest|realtime|storage|functions|graphql)/v1(/|$) {
        proxy_pass ${gw};${proxyHeaders}${site.slug ? accessLog(`project-${site.slug}`) : ''}
    }

    # Admin endpoints stay internal (the MCP and panel use them on localhost).
    location ~ ^/(pg|mcp|api/mcp)(/|$) {
        return 404;
    }

    # Hangar: Studio sign-in and session check. The check itself is only for
    # nginx's auth_request below, not for browsers.
    location = /__hangar/studio-auth {
        return 404;
    }
${
  NODE_PANEL
    ? relayToPanel()
    : `    location ^~ /__hangar/ {
        proxy_pass http://127.0.0.1:${CORE_PORT};${proxyHeaders}
    }
    location = /__hangar_studio_auth {
        internal;
        proxy_pass http://127.0.0.1:${CORE_PORT}/__hangar/studio-auth;
        proxy_pass_request_body off;
        proxy_set_header Content-Length "";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Uri "";
        proxy_set_header X-Original-URI $request_uri;
    }`
}
    location @hangar_studio_login {
        return 302 /__hangar/studio-login;
    }

    # Everything else is Studio, only with a Hangar session for this project.
    location / {
        auth_request /__hangar_studio_auth;
        auth_request_set $hangar_studio_auth $upstream_http_x_hangar_studio_auth;
        error_page 401 403 = @hangar_studio_login;
        proxy_pass ${gw};${proxyHeaders}
        proxy_set_header Authorization $hangar_studio_auth;
    }
}
`;
  }
  return { acme, full: head + httpServer(site.domain, true) + body };
}

export async function syncSites(sites: Site[]) {
  // Before anything is added to the sites below.
  const revisions = Object.fromEntries(sites.map((s) => [s.domain, siteRevision(s)]));
  for (const s of sites) {
    if (!validDomain(s.domain)) throw new Error(`invalid domain: ${s.domain}`);
    if (s.kind === 'project' && (!s.gwPort || !s.slug))
      throw new Error(`project site ${s.domain} needs gwPort and slug`);
    if (s.kind === 'app' && !s.port) throw new Error(`app site ${s.domain} needs a port`);
    if (s.kind === 'redirect' && !s.to && !(s.target && validDomain(s.target)))
      throw new Error(`redirect site ${s.domain} needs a target domain`);
    if (s.kind === 'redirect' && s.to) checkHostRedirect(s.domain, s.to);
    checkSiteRedirects(s.domain, s.redirects, s.routes);
    if (!['panel', 'project', 'app', 'static', 'redirect', 'routes'].includes(s.kind))
      throw new Error(`site ${s.domain}: unknown kind`);
    checkSiteRoutes(s.domain, s.routes, s.timeout);
    if (s.kind === 'static') {
      s.static = await staticConfig(s);
      const paths = [...(s.routes ?? []), ...(s.redirects ?? [])];
      if (paths.length) s.static.redirects = s.static.redirects.filter((r) => !underRoute(r.from, paths));
    }
  }
  await fs.mkdir(RENDERED, { recursive: true });
  await fs.mkdir(STATUS, { recursive: true });
  await fs.mkdir(LOGS, { recursive: true });
  const wanted = new Set(sites.map((s) => s.domain));
  for (const f of await fs.readdir(RENDERED)) {
    if (f === 'extra') continue;
    const domain = f.replace(/\.(acme\.)?conf$/, '');
    if (!wanted.has(domain)) await fs.rm(path.join(RENDERED, f), { force: true });
  }
  // Unchanged files keep their time: the helper skips sites it already
  // installed from them.
  for (const s of sites) {
    const { acme, full } = renderSite(s);
    await writeIfChanged(path.join(RENDERED, `${s.domain}.acme.conf`), acme);
    // The helper reports this line's revision with the site's status once it serves it.
    await writeIfChanged(path.join(RENDERED, `${s.domain}.conf`), `# hangar-rev ${revisions[s.domain]}\n${full}`);
  }
  await writeExtras(nginxExtras(sites));
  // Access logs of sites that are gone (their last minute was collected).
  const logs = new Set(
    sites
      .filter((x) => x.slug && (x.kind === 'project' || x.kind === 'app' || x.kind === 'static'))
      .map((x) => `${x.kind === 'static' ? 'app' : x.kind}-${x.slug}.log`),
  );
  for (const s of sites) for (const r of s.routes ?? []) logs.add(`app-${r.slug}.log`);
  for (const f of await fs.readdir(LOGS).catch(() => [] as string[]))
    if (f.endsWith('.log') && !logs.has(f)) await fs.rm(path.join(LOGS, f), { force: true });
  await fs.writeFile(path.join(ROOT, 'domains.list'), [...wanted].join('\n') + '\n');
  // systemd's path unit watches this file. Its line names this list: the
  // helper reports it with the removals it applied (confirmWithdrawn).
  await triggerHelper();
  return { requested: [...wanted], revisions };
}

/** Starts the host helper (systemd's path unit watches the file). */
export const triggerHelper = () => fs.writeFile(path.join(ROOT, 'trigger'), triggerToken() + '\n');

// A time, always later than the previous one (two lists in the same
// millisecond are not taken for one).
let lastTrigger = 0;
function triggerToken() {
  lastTrigger = Math.max(Date.now(), lastTrigger + 1);
  return new Date(lastTrigger).toISOString();
}

/** How long confirmWithdrawn waits (the helper may be busy with certificates first). */
export const WITHDRAW_WAIT_MS = 5 * 60_000;

/**
 * Waits until nginx no longer serves `domains`: none is in the newest site
 * list, the helper ran from that list (or a newer one) and reported that
 * nginx reloaded without them ($ROOT/applied), and no site file of theirs is
 * left. syncSites only writes the lists and the trigger; the helper removes
 * the files and reloads later (or fails to), so a sync that returned is not
 * a withdrawal. A failed reload, or no confirmation in time, throws: what is
 * to replace those sites must not start.
 */
export async function confirmWithdrawn(domains: string[], timeoutMs = WITHDRAW_WAIT_MS, everyMs = 1000) {
  for (const d of domains) if (!validDomain(d)) throw new Error(`invalid domain: ${d}`);
  const read = (f: string) => fs.readFile(path.join(ROOT, f), 'utf8').catch(() => '');
  const listed = new Set((await read('domains.list')).split('\n').map((l) => l.trim()));
  const still = domains.filter((d) => listed.has(d));
  if (still.length) throw new Error(`nginx: still in this server's site list: ${still.join(', ')}`);
  // The newest list's trigger (a run from a newer one saw these lists too).
  const want = (await read('trigger')).split('\n')[0].trim();
  if (!want) throw new Error('nginx: no site list was sent to this server yet');
  const installed = async () => {
    const left: string[] = [];
    for (const d of domains) {
      const files = [`${d}.conf`, `${d}.acme.conf`].map((f) => path.join(ROOT, 'sites', f));
      for (const f of files)
        if (
          await fs.access(f).then(
            () => true,
            () => false,
          )
        ) {
          left.push(d);
          break;
        }
    }
    return left;
  };
  let last =
    'the host helper (hangar-nginx-sync) did not run from it; check that it is installed and its path unit runs';
  const until = Date.now() + timeoutMs;
  for (;;) {
    const [state, at, token = '', message = ''] = (await read('applied')).trim().split('\t');
    if (token && token >= want) {
      if (state === 'error') throw new Error(`nginx: ${message || 'the reload without the removed sites failed'}`);
      if (state === 'ok') {
        const left = await installed();
        if (!left.length) return { confirmed: true, at };
        last = `the helper reported a reload, but these sites are still installed: ${left.join(', ')}`;
      }
    } else if (token) last = `the host helper last ran from an older site list (${token}, waiting for ${want})`;
    if (Date.now() >= until) break;
    await new Promise((r) => setTimeout(r, everyMs));
  }
  throw new Error(
    `nginx did not confirm within ${Math.round(timeoutMs / 1000)} s that it no longer serves ${domains.join(', ')}: ${last}`,
  );
}

async function writeIfChanged(file: string, text: string) {
  const old = await fs.readFile(file, 'utf8').catch(() => null);
  if (old !== text) await fs.writeFile(file, text);
}

// $RENDERED/extra/<name>.conf (the helper installs it as hangar-x-<name>.conf)
// and extra.json: the status keys each one answers for.
async function writeExtras(extras: Extra[]) {
  const dir = path.join(RENDERED, 'extra');
  await fs.mkdir(dir, { recursive: true });
  const names = new Set(extras.map((x) => `${x.name}.conf`));
  for (const f of await fs.readdir(dir)) if (!names.has(f)) await fs.rm(path.join(dir, f), { force: true });
  for (const x of extras) await writeIfChanged(path.join(dir, `${x.name}.conf`), x.text);
  await writeIfChanged(
    path.join(ROOT, 'extra.json'),
    JSON.stringify(Object.fromEntries(extras.filter((x) => x.keys.length).map((x) => [x.name, x.keys]))),
  );
}

// ---------------- catch-all and default server ----------------

// A file hangar-nginx-sync installs as $SITES/hangar-x-<name>.conf; `keys`
// are the status keys it answers for (@catch-all:<slug>).
export type Extra = { name: string; text: string; keys: string[] };

const DEFAULT_SERVER = agentConfig().nginxDefaultServer;
export const catchAllKey = (slug: string | undefined) => `@catch-all:${slug ?? ''}`;

// A name that stands in for the host while a site is rendered and is then
// replaced. Valid as a domain (renderers check that), never a real one
// (.invalid is reserved).
export const hostToken = (name: string) => `${name}.hangar.invalid`;

/** Replaces the uses of the stand-in host (TOKEN in each pair marks it); any other use is an error. */
export function replaceHost(text: string, token: string, pairs: [string, string][]) {
  let t = text;
  for (const [a, b] of pairs) t = t.replaceAll(a.replaceAll('TOKEN', token), b);
  if (t.includes(token)) throw new Error('catch-all: unexpected use of the host name in the rendered config');
  return t;
}

/**
 * The catch-all app (unknown host names on this server go to it: nginx
 * default_server on 80 and 443 with the app's main-domain certificate, which
 * suits a TLS-terminating proxy in front such as Cloudflare in SSL mode
 * "Full") or, without one, a default_server that refuses unknown names (444
 * on port 80, TLS handshake rejected on 443), so they never open a random
 * Hangar site. hangar-nginx-sync skips a default_server when the host nginx
 * already has its own on that port.
 */
export function nginxExtras(sites: Site[]): Extra[] {
  const ca = sites.find((s) => s.catchAll && (s.kind === 'app' || s.kind === 'static'));
  if (ca) return catchAllFiles(ca);
  return DEFAULT_SERVER ? defaultFiles() : [];
}

// The http (port 80) server renderSite puts before the https one.
const HTTP_BLOCK = /server \{\n {4}listen 80;\n[\s\S]*?\n\}\n/;

function catchAllFiles(site: Site): Extra[] {
  const token = hostToken('catchall');
  const { full } = renderSite({ ...site, domain: token });
  if (!HTTP_BLOCK.test(full)) throw new Error('catch-all: unexpected vhost layout');
  const https = replaceHost(full.replace(HTTP_BLOCK, ''), token, [
    ['server_name TOKEN;', 'server_name _;'],
    ['https://TOKEN$request_uri', 'https://$host$request_uri'],
    ['/etc/letsencrypt/live/TOKEN/', `/etc/letsencrypt/live/${site.domain}/`],
  ]).replace('#HANGAR_LISTEN_443#', '#HANGAR_LISTEN_443_DEFAULT#');
  return [
    {
      name: 'catchall-80',
      keys: [],
      text: `# hangar-default-port: 80
# Managed by Hangar: unknown host names go to the catch-all app (over HTTPS).
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;
    location / {
        return 301 https://$host$request_uri;
    }
}
`,
    },
    {
      name: 'catchall-443',
      keys: [catchAllKey(site.slug)],
      text: `# hangar-cert: ${site.domain}\n# hangar-default-port: 443\n${https}`,
    },
  ];
}

function defaultFiles(): Extra[] {
  return [
    {
      name: 'default-80',
      keys: [],
      text: `# hangar-default-port: 80
# Managed by Hangar: a host name no site serves is refused (no response).
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;
    return 444;
}
`,
    },
    {
      name: 'default-443',
      keys: [],
      text: `# hangar-default-port: 443
# hangar-min-nginx: 1.19.4
# Managed by Hangar: TLS for a host name no site serves is refused.
server {
    #HANGAR_LISTEN_443_DEFAULT#
    server_name _;
    ssl_reject_handshake on;
}
`,
    },
  ];
}

export type SiteState = { state: string; message: string; at: string; rev?: string };

export async function siteStatus(): Promise<Record<string, SiteState>> {
  const out: Record<string, SiteState> = {};
  let files: string[];
  try {
    files = await fs.readdir(STATUS);
  } catch {
    return out;
  }
  for (const f of files) {
    const text = (await fs.readFile(path.join(STATUS, f), 'utf8')).trim();
    // state, time, message[, revision of the site it serves (newer helpers)]
    const [state, at, message = '', rev] = text.split('\t');
    out[f] = { state, at, message, ...(rev && /^[0-9a-f]{16}$/.test(rev) ? { rev } : {}) };
  }
  // Shared files answer for the status keys they serve (the catch-all).
  const extra = JSON.parse(await fs.readFile(path.join(ROOT, 'extra.json'), 'utf8').catch(() => '{}')) as Record<
    string,
    string[]
  >;
  for (const [name, keys] of Object.entries(extra)) {
    const st = out[`hangar-x-${name}`] ?? {
      state: 'pending',
      message: 'waiting for the proxy',
      at: new Date().toISOString(),
    };
    for (const k of keys) out[k] = st;
  }
  return out;
}

// ---------------- path routes ----------------

// Other apps serving prefixes of this domain, and prefixes that redirect
// to another address, before everything else of the site (nginx picks the
// longest prefix). Requests are logged as the serving app's (its statistics
// and alarms); the site's own add_header lines are not inherited (one is set
// here), so a static site's cache headers never land on API responses.
function pathLocations(site: Site): string {
  const out = orderedPaths(site.routes, site.redirects).map((x) =>
    x.route ? routeLocation(x.route) : redirectLocations(x.redirect),
  );
  return `
    # Path routes: other Hangar apps serve these prefixes of this domain${site.redirects?.length ? ' (or they lead to another address)' : ''}.
${out.join('\n')}
`;
}

function routeLocation(r: PathRoute): string {
  const log = `\n        access_log ${LOGS}/app-${r.slug}.log combined buffer=16k flush=30s;`;
  if (r.port === null)
    return `    location ^~ ${r.prefix} {
        # Served by app "${r.slug}", which is not running.${log}
        return 503;
    }`;
  // With a URI on proxy_pass nginx replaces the matched prefix: /api/x -> /x.
  const target = `http://127.0.0.1:${r.port}${r.strip ? '/' : ''}`;
  return `    location ^~ ${r.prefix} {
        # Served by app "${r.slug}"${r.strip ? ` (prefix stripped: ${r.prefix}x -> /x)` : ''}.
        proxy_pass ${target};${proxyHeadersFor(r.timeout)}${r.strip ? `\n        proxy_set_header X-Forwarded-Prefix ${r.prefix.slice(0, -1)};` : ''}
        add_header X-Content-Type-Options "nosniff" always;
        gzip off;${log}
    }`;
}

// /old/ and /old itself. With keepPath the rest is taken from $request_uri
// (raw, as sent: a capture cannot carry a decoded CR/LF into Location).
function redirectLocations(r: PathRedirect): string {
  const bare = r.prefix.slice(0, -1);
  const base = redirectBase(r.url);
  const body = r.keepPath
    ? `        if ($request_uri ~ "^${pathReEscape(bare)}/([^?]+)(\\?.*)?$") {
            return ${r.status} "${base}/$1$2";
        }
        if ($request_uri ~ "^${pathReEscape(bare)}/?(\\?.*)?$") {
            return ${r.status} "${base}$1";
        }
        return ${r.status} "${base}";`
    : `        return ${r.status} "${r.url}";`;
  return `    location ^~ ${r.prefix} {
        # Redirects to another address${r.keepPath ? ' (rest of the path and query kept)' : ''}.
${body}
    }
    location = ${bare} {
${body}
    }`;
}
