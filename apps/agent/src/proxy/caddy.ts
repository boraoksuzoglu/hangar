// Built-in proxy mode: Hangar runs Caddy (compose profile "caddy"), which
// gets and renews certificates by itself. The agent renders one Caddyfile for
// the panel and every project domain, validates it inside the Caddy
// container and reloads; an invalid file never replaces the running config.

import fs from 'node:fs/promises';
import path from 'node:path';
import { run, tail } from '../lib/exec.ts';
import { HANGAR_HOME } from '../supabase/projects.ts';
import {
  NODE_PANEL,
  NODE_PANEL_HOST,
  NODE_RELAY,
  catchAllKey,
  hostToken,
  replaceHost,
  validDomain,
  type Site,
} from './nginx.ts';
import { ASSET_EXTS, headerPlan, staticConfig, type StaticConfig } from '../apps/static-sites.ts';
import {
  checkHostRedirect,
  checkSiteRedirects,
  checkSiteRoutes,
  orderedPaths,
  pathReEscape,
  redirectBase,
  underRoute,
  type PathRedirect,
  type PathRoute,
  siteRevision,
} from './routes.ts';
import { agentConfig } from '../lib/config.ts';
import { copiedCert } from '../failover/certs.ts';

const DIR = path.join(HANGAR_HOME, 'proxy/caddy');
const CONTAINER = agentConfig().caddyContainer;
const CORE_PORT = agentConfig().corePort;

const statuses: Record<string, { state: string; message: string; at: string; rev?: string }> = {};
// The domains of the configuration Caddy last loaded from this agent; null
// while unknown (none loaded since the agent started, or a reload under way
// or failed, which leaves Caddy on an older one).
let loaded: Set<string> | null = null;

// RE2 inside backtick-quoted Caddyfile tokens (no escapes there); the paths'
// character set has no backticks, quotes, braces or backslashes.
const reEscape = (s: string) => s.replace(/[^A-Za-z0-9/_-]/g, (c) => `\\${c}`);

// A static site: files straight from disk. Request rules are matched on the
// original request URI (before any rewrite); local redirect targets are made
// absolute so a path like //other.host cannot become an open redirect.
function staticBlock(domain: string, st: StaticConfig): string {
  if (st.stopped) return `${domain} {\n\t# Stopped in Hangar.\n\trespond 503\n}\n`;
  const base = `https://${domain}`;
  const abs = (to: string) => (to.startsWith('/') ? base + to : to);
  const matchers: string[] = [`\t@hangar_asset path_regexp hangar_asset \`(?i)\\.(${ASSET_EXTS})$\``];
  const route: string[] = ['\t\theader X-Content-Type-Options "nosniff"'];
  headerPlan(st.headers).forEach((h, i) => {
    if (h.fallback) route.push(`\t\theader ${h.name} "${h.fallback}"`);
    if (h.assets) route.push(`\t\theader @hangar_asset ${h.name} "${h.assets}"`);
    h.rules.forEach((r, j) => {
      const m = `hangar_h${i}_${j}`;
      matchers.push(`\t@${m} path "${r.path}${r.prefix ? '*' : ''}"`);
      route.push(`\t\theader @${m} ${h.name} "${r.value}"`);
    });
  });
  const rewrites: string[] = [];
  st.redirects.forEach((r, i) => {
    const m = `hangar_r${i}`;
    if (r.status === 200) {
      matchers.push(`\t@${m} {\n\t\tpath "${r.from}${r.splat ? '*' : ''}"\n\t\tnot file\n\t}`);
      rewrites.push(`\t\trewrite @${m} "${r.to}"`);
      return;
    }
    const q = r.to.includes('?');
    matchers.push(
      `\t@${m} vars_regexp ${m} {http.request.orig_uri} \`^${reEscape(r.from)}${r.splat ? '([^?]*)' : '()'}(\\?.*)?$\``,
    );
    const to = abs(r.splat ? r.to.replaceAll(':splat', `{re.${m}.1}`) : r.to) + (q ? '' : `{re.${m}.2}`);
    route.push(`\t\tredir @${m} "${to}" ${r.status}`);
  });
  // Markdown files as text (docs for AI tools, page.md): the image's MIME
  // table may not know .md. Only existing files; a miss stays the 404 page.
  matchers.push(`\t@hangar_md {\n\t\tpath *.md\n\t\tfile\n\t}`);
  route.push('\t\theader @hangar_md Content-Type "text/markdown; charset=utf-8"');
  if (st.cleanUrls) {
    matchers.push(
      `\t@hangar_index vars_regexp hangar_index {http.request.orig_uri} \`^([^?]*/)index\\.html(\\?.*)?$\``,
    );
    matchers.push(`\t@hangar_html vars_regexp hangar_html {http.request.orig_uri} \`^([^?]*)\\.html(\\?.*)?$\``);
    route.push(`\t\tredir @hangar_index "${base}{re.hangar_index.1}{re.hangar_index.2}" 301`);
    route.push(`\t\tredir @hangar_html "${base}{re.hangar_html.1}{re.hangar_html.2}" 301`);
  }
  const files = ['{path}', ...(st.cleanUrls ? ['{path}.html'] : []), '{path}/', ...(st.spa ? ['/index.html'] : [])];
  matchers.push(`\t@hangar_page {\n\t\tnot path_regexp \`(?i)\\.(${ASSET_EXTS})$\`\n\t\tfile ${files.join(' ')}\n\t}`);
  return `${domain} {
\troot * ${st.root}
\tencode gzip zstd
${matchers.join('\n')}
\troute {
${route.join('\n')}
${rewrites.join('\n')}${rewrites.length ? '\n' : ''}\t\trewrite @hangar_page {file_match.relative}
\t\tfile_server
\t}
${
  st.has404
    ? `\thandle_errors 404 {
\t\troot * ${st.root}
\t\trewrite * /404.html
\t\tfile_server
\t}
`
    : ''
}}
`;
}

// The visitor's address for the project or app behind: set here, so one the
// visitor sends itself never gets through (Auth's limits per visitor use it).
const REAL_IP = 'header_up X-Real-IP {client_ip}';

export function renderCaddyfile(sites: Site[]): string {
  for (const s of sites) {
    checkSiteRoutes(s.domain, s.routes, s.timeout);
    checkSiteRedirects(s.domain, s.redirects, s.routes);
  }
  const email = agentConfig().caddyEmail;
  const local = agentConfig().caddyLocalCerts;
  // e.g. "private_ranges" or CIDRs of a CDN in front (Cloudflare), so
  // {client_ip} is the visitor's address.
  const trusted = agentConfig().caddyTrustedProxies;
  if (email && !/^[^\s{}]+@[^\s{}]+$/.test(email)) throw new Error('invalid HANGAR_CADDY_EMAIL');
  if (trusted && !/^[A-Za-z0-9_.:/ ]+$/.test(trusted)) throw new Error('invalid HANGAR_CADDY_TRUSTED_PROXIES');
  const ca = catchAllOf(sites);

  const global = [
    email && `\temail ${email}`,
    local && '\tlocal_certs',
    trusted &&
      `\tservers {\n\t\ttrusted_proxies static ${trusted}\n\t\tclient_ip_headers CF-Connecting-IP X-Forwarded-For\n\t}`,
    // The catch-all app: a TLS handshake for an unknown name gets its main domain's certificate.
    ca && `\tfallback_sni ${ca.domain}`,
  ].filter(Boolean);
  const out = ['# Managed by Hangar. Do not edit: changes are overwritten.', `{\n${global.join('\n')}\n}`, ''];
  const core = `127.0.0.1:${CORE_PORT}`;

  for (const s of sites) {
    if (!validDomain(s.domain)) throw new Error(`invalid domain: ${s.domain}`);
    const from = out.length;
    siteBlock(s);
    // Instead of a certificate of its own: the address points elsewhere, a request would fail.
    if (s.tls)
      out[from] = out[from].replace(
        `${s.domain} {\n`,
        (head) => `${head}\ttls /etc/caddy/certs-in/${s.tls}.crt /etc/caddy/certs-in/${s.tls}.key\n`,
      );
  }
  if (ca) out.push(catchAllBlock(ca, renderCaddyfile));
  return out.join('\n');

  function siteBlock(s: Site) {
    if (s.kind === 'panel') {
      out.push(`${s.domain} {
\treverse_proxy ${s.port ? `127.0.0.1:${Number(s.port)}` : core} {
\t\t${REAL_IP}
\t}
}
`);
      return;
    }
    if (s.kind === 'redirect' && s.to) {
      // To any URL. Inside a route so the path redirects (an earlier route) go first:
      // a bare redir would run before every route in Caddy's directive order.
      checkHostRedirect(s.domain, s.to);
      const to = s.to.keepPath ? `${redirectBase(s.to.url)}{uri}` : s.to.url;
      out.push(withRoutes(`${s.domain} {\n\troute {\n\t\tredir "${to}" ${s.to.status}\n\t}\n}\n`, s));
      return;
    }
    if (s.kind === 'redirect') {
      if (!s.target || !validDomain(s.target)) throw new Error(`redirect site ${s.domain} needs a target domain`);
      const redir = `redir https://${s.target}{uri} 301`;
      out.push(
        s.redirects?.length
          ? withRoutes(`${s.domain} {\n\troute {\n\t\t${redir}\n\t}\n}\n`, s)
          : `${s.domain} {\n\t${redir}\n}\n`,
      );
      return;
    }
    if (s.kind === 'routes') {
      // A path-only host: the route block (before respond in Caddy's order) or a 404.
      out.push(withRoutes(`${s.domain} {\n\t# A path-only host: nothing here but its paths.\n\trespond 404\n}\n`, s));
      return;
    }
    if (s.kind === 'static') {
      if (!s.static) throw new Error(`static site ${s.domain} is not resolved`);
      out.push(withRoutes(staticBlock(s.domain, s.static), s));
      return;
    }
    if (s.kind === 'app') {
      if (!s.port || !Number.isInteger(s.port)) throw new Error(`app site ${s.domain} needs a port`);
      out.push(withRoutes(`${s.domain} {\n${reverseProxy(s.port, s.timeout)}}\n`, s));
      return;
    }
    if (!s.gwPort || !Number.isInteger(s.gwPort)) throw new Error(`project site ${s.domain} needs gwPort`);
    const gw = `127.0.0.1:${s.gwPort}`;
    out.push(`${s.domain} {
\t# Supabase APIs: straight to the project's gateway.
\t@api path_regexp ^/(auth|rest|realtime|storage|functions|graphql)/v1(/|$)
\thandle @api {
\t\treverse_proxy ${gw} {
\t\t\t${REAL_IP}
\t\t}
\t}

\t# Admin endpoints stay internal.
\t@internal path_regexp ^/(pg|mcp|api/mcp)(/|$)
\thandle @internal {
\t\trespond 404
\t}

\t# Hangar: Studio sign-in; the session check is only for forward_auth.
\thandle /__hangar/studio-auth {
\t\trespond 404
\t}
${
  NODE_PANEL
    ? `\thandle /__hangar/* {
\t\treverse_proxy ${NODE_PANEL} {
\t\t\theader_up Host ${NODE_PANEL_HOST}
\t\t\theader_up X-Hangar-Node ${NODE_RELAY}
\t\t\theader_up X-Hangar-Host {host}
\t\t\theader_up X-Real-IP {client_ip}
\t\t}
\t}

\t# Everything else is Studio, only with a Hangar session for this project.
\thandle {
\t\tforward_auth ${NODE_PANEL} {
\t\t\turi /__hangar/studio-auth
\t\t\theader_up Host ${NODE_PANEL_HOST}
\t\t\theader_up X-Hangar-Node ${NODE_RELAY}
\t\t\theader_up X-Hangar-Host {host}
\t\t\tcopy_headers X-Hangar-Studio-Auth>Authorization
\t\t}
`
    : `\thandle /__hangar/* {
\t\treverse_proxy ${core} {
\t\t\theader_up X-Real-IP {client_ip}
\t\t}
\t}

\t# Everything else is Studio, only with a Hangar session for this project.
\thandle {
\t\tforward_auth ${core} {
\t\t\turi /__hangar/studio-auth
\t\t\tcopy_headers X-Hangar-Studio-Auth>Authorization
\t\t}
`
}\t\treverse_proxy ${gw} {
\t\t\t${REAL_IP}
\t\t}
\t}
}
`);
  }
}

// The app that gets host names no other site serves (at most one per server).
const catchAllOf = (sites: Site[]) => sites.find((s) => s.catchAll && (s.kind === 'app' || s.kind === 'static'));

// The catch-all app's site block for any other host over HTTPS ("https://"),
// handled exactly like its main site. Caddy cannot get a certificate for an
// unknown name: the handshake gets the main domain's (fallback_sni), so this
// suits a TLS-terminating proxy in front (Cloudflare in SSL mode "Full").
function catchAllBlock(site: Site, render: (sites: Site[]) => string) {
  const token = hostToken('catchall');
  const { catchAll: _c, ...plain } = site;
  const all = render([{ ...plain, domain: token }]);
  const at = all.indexOf(`\n${token} {\n`);
  if (at < 0) throw new Error('catch-all: unexpected Caddyfile layout');
  const block = all.slice(at + 1);
  return replaceHost(`https:// {\n${block.slice(`${token} {\n`.length)}`, token, [['https://TOKEN', 'https://{host}']]);
}

async function caddy(args: string[]) {
  return run('docker', ['exec', CONTAINER, 'caddy', ...args], { timeoutMs: 120_000 });
}

export async function syncCaddy(sites: Site[]) {
  // Before anything is added to the sites below.
  const revisions = Object.fromEntries(sites.map((s) => [s.domain, siteRevision(s)]));
  for (const s of sites)
    if (s.kind === 'static') {
      s.static = await staticConfig(s);
      const paths = [...(s.routes ?? []), ...(s.redirects ?? [])];
      if (paths.length) s.static.redirects = s.static.redirects.filter((r) => !underRoute(r.from, paths));
    }
  for (const s of sites) s.tls = (await copiedCert(s.domain)) ?? undefined;
  await fs.mkdir(DIR, { recursive: true });
  const next = path.join(DIR, 'Caddyfile.next');
  const at = new Date().toISOString();
  const validate = async (text: string) => {
    await fs.writeFile(next, text);
    // Caddy may still be starting (Hangar's containers come up together).
    let v = await caddy(['validate', '--config', '/etc/caddy/Caddyfile.next', '--adapter', 'caddyfile']);
    for (let i = 0; i < 30 && v.code !== 0 && /No such container|is not running|is restarting/i.test(v.stderr); i++) {
      await new Promise((r) => setTimeout(r, 2000));
      v = await caddy(['validate', '--config', '/etc/caddy/Caddyfile.next', '--adapter', 'caddyfile']);
    }
    return v;
  };
  let v = await validate(renderCaddyfile(sites));
  // The catch-all never takes the other sites down: without it, once more.
  const ca = catchAllOf(sites);
  let caError = '';
  if (v.code !== 0 && ca) {
    caError = `Caddyfile invalid with the catch-all: ${tail(v.stderr, 3)}`;
    v = await validate(renderCaddyfile(sites.map(({ catchAll: _c, ...s }) => s)));
  }
  if (v.code !== 0) {
    for (const s of sites)
      statuses[s.domain] = { state: 'error', message: `Caddyfile invalid: ${tail(v.stderr, 3)}`, at };
    throw new Error(`Caddyfile invalid: ${tail(v.stderr, 6)}`);
  }
  await fs.rename(next, path.join(DIR, 'Caddyfile'));
  loaded = null;
  // `caddy reload` returns once Caddy runs the new configuration (its admin API loads it synchronously).
  const r = await caddy(['reload', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile']);
  if (r.code === 0) loaded = new Set(sites.map((s) => s.domain));
  const key = ca ? catchAllKey(ca.slug) : '';
  for (const k of Object.keys(statuses)) if (!sites.some((s) => s.domain === k) && k !== key) delete statuses[k];
  const failed = r.code === 0 ? null : { state: 'error', message: `caddy reload failed: ${tail(r.stderr, 3)}`, at };
  for (const s of sites)
    statuses[s.domain] = failed ?? {
      state: 'ok',
      message: 'served by Caddy (certificate managed automatically)',
      at,
      rev: revisions[s.domain],
    };
  if (ca)
    statuses[key] =
      failed ??
      (caError
        ? { state: 'error', message: caError, at }
        : {
            state: 'ok',
            message: `catch-all: unknown host names get the certificate of ${ca.domain} (fallback_sni)`,
            at,
          });
  if (r.code !== 0) throw new Error(`caddy reload failed: ${tail(r.stderr, 6)}`);
  return { requested: sites.map((s) => s.domain), revisions };
}

export function caddyStatus() {
  return statuses;
}

/**
 * Confirms that Caddy no longer serves `domains`: the configuration it last
 * loaded (a reload returns once it runs) has none of them. Unknown (no
 * reload since the agent started, or the last one failed) throws.
 */
export function caddyWithdrawn(domains: string[]) {
  if (!loaded)
    throw new Error('Caddy: the last configuration was not loaded (no reload since the agent started, or it failed)');
  const still = domains.filter((d) => loaded!.has(d));
  if (still.length) throw new Error(`Caddy: still served: ${still.join(', ')}`);
  return { confirmed: true };
}

// ---------------- app proxying and path routes ----------------

// An app behind reverse_proxy (WebSockets work as they are). With a timeout
// set: the longest wait for the next read/write from/to the app, like
// nginx's proxy_read_timeout. Open streams survive a reload for a while (the
// config is reloaded on every deploy of any app).
function reverseProxy(port: number, timeout?: number, extra: string[] = [], indent = '\t'): string {
  const body = [
    ...extra,
    REAL_IP,
    'stream_close_delay 5m',
    ...(timeout ? ['transport http {', `\tread_timeout ${timeout}s`, `\twrite_timeout ${timeout}s`, '}'] : []),
  ];
  return `${indent}reverse_proxy 127.0.0.1:${port} {\n${body.map((l) => `${indent}\t${l}`).join('\n')}\n${indent}}\n`;
}

// Other apps serving prefixes of this domain, and prefixes that redirect to
// another address: one route block first in the site (route keeps this
// order: longest prefix first), so they win over everything the site itself
// does. The redirects' matchers go on the site (on the raw request URI, as
// sent, like the static sites' rules).
function withRoutes(block: string, site: { routes?: PathRoute[]; redirects?: PathRedirect[] }): string {
  if (!site.routes?.length && !site.redirects?.length) return block;
  const matchers: string[] = [];
  const lines: string[] = [
    `\t# Path routes: other Hangar apps serve these prefixes of this domain${site.redirects?.length ? ' (or they lead to another address)' : ''}.`,
    '\troute {',
  ];
  let n = 0;
  for (const x of orderedPaths(site.routes, site.redirects)) {
    if (x.redirect) {
      const r = x.redirect;
      const bare = pathReEscape(r.prefix.slice(0, -1));
      const m = `hangar_rd${n++}`;
      lines.push(
        `\t\t# ${r.prefix} redirects to another address${r.keepPath ? ' (rest of the path and query kept)' : ''}.`,
      );
      if (r.keepPath) {
        const base = redirectBase(r.url);
        matchers.push(`\t@${m}a vars_regexp ${m}a {http.request.orig_uri} \`^${bare}/([^?]+)(\\?.*)?$\``);
        matchers.push(`\t@${m}b vars_regexp ${m}b {http.request.orig_uri} \`^${bare}/?(\\?.*)?$\``);
        lines.push(`\t\tredir @${m}a "${base}/{re.${m}a.1}{re.${m}a.2}" ${r.status}`);
        lines.push(`\t\tredir @${m}b "${base}{re.${m}b.1}" ${r.status}`);
      } else {
        matchers.push(`\t@${m} vars_regexp ${m} {http.request.orig_uri} \`^${bare}(/|\\?|$)\``);
        lines.push(`\t\tredir @${m} "${r.url}" ${r.status}`);
      }
      continue;
    }
    const r = x.route!;
    const bare = r.prefix.slice(0, -1);
    // As nginx does for a prefix location: /api -> /api/.
    if (r.port !== null) lines.push(`\t\tredir ${bare} ${r.prefix}{?query} 301`);
    lines.push(
      `\t\t# Served by app "${r.slug}"${r.port === null ? ', which is not running' : r.strip ? ` (prefix stripped: ${r.prefix}x -> /x)` : ''}.`,
    );
    lines.push(`\t\t${r.strip ? 'handle_path' : 'handle'} ${r.prefix}* {`);
    if (r.port === null) lines.push('\t\t\trespond 503');
    else
      lines.push(
        reverseProxy(r.port, r.timeout, r.strip ? [`header_up X-Forwarded-Prefix ${bare}`] : [], '\t\t\t').replace(
          /\n$/,
          '',
        ),
      );
    lines.push('\t\t}');
  }
  lines.push('\t}');
  const i = block.indexOf('{\n');
  return `${block.slice(0, i + 2)}${[...matchers, ...lines].join('\n')}\n${block.slice(i + 2)}`;
}
