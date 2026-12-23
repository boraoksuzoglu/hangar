import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderSite, type Site } from '../../src/proxy/nginx.ts';
import { renderCaddyfile } from '../../src/proxy/caddy.ts';
import {
  checkHostRedirect,
  checkSiteRedirects,
  checkSiteRoutes,
  underRoute,
  validRedirectUrl,
  type PathRedirect,
  type PathRoute,
} from '../../src/proxy/routes.ts';
import type { StaticConfig } from '../../src/apps/static-sites.ts';

const api: PathRoute = { prefix: '/api/', strip: true, port: 54210, timeout: 120, slug: 'api-app' };
const io: PathRoute = { prefix: '/socket.io/', strip: false, port: 54210, timeout: 86400, slug: 'api-app' };
const st = (extra: Partial<StaticConfig> = {}): StaticConfig => ({
  root: '/opt/hangar/sites/web/7',
  cleanUrls: true,
  spa: false,
  has404: false,
  redirects: [],
  headers: [],
  stopped: false,
  ...extra,
});

/** The location block that starts with `head`, up to its closing brace. */
function block(text: string, head: string) {
  const i = text.indexOf(head);
  assert.ok(i >= 0, `missing ${head}`);
  return text.slice(i, text.indexOf('\n    }', i) + 6);
}

test('nginx: path routes on a static site, before everything else', () => {
  const { full } = renderSite({
    domain: 'example.com',
    kind: 'static',
    slug: 'web',
    deploy: 7,
    static: st(),
    routes: [io, api],
  });
  const a = block(full, 'location ^~ /api/ {');
  // Prefix stripped: a URI on proxy_pass replaces the matched prefix.
  assert.match(a, /proxy_pass http:\/\/127\.0\.0\.1:54210\/;/);
  assert.match(a, /proxy_set_header X-Forwarded-Prefix \/api;/);
  assert.match(a, /proxy_read_timeout 120s;\n\s+proxy_send_timeout 120s;/);
  // WebSockets and the same forwarded headers as app sites.
  assert.match(a, /proxy_set_header Upgrade \$http_upgrade;/);
  assert.match(a, /proxy_set_header Connection \$hangar_connection_upgrade;/);
  assert.match(a, /proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;/);
  assert.match(a, /proxy_set_header X-Forwarded-Proto https;/);
  // Logged as the serving app's requests; the site's cache headers are not inherited.
  assert.match(a, /access_log \/opt\/hangar\/proxy\/logs\/app-api-app\.log combined/);
  assert.match(a, /add_header X-Content-Type-Options "nosniff" always;/);
  const s = block(full, 'location ^~ /socket.io/ {');
  assert.match(s, /proxy_pass http:\/\/127\.0\.0\.1:54210;/, 'not stripped: no URI on proxy_pass');
  assert.doesNotMatch(s, /X-Forwarded-Prefix/);
  assert.match(s, /proxy_read_timeout 86400s;/);
  // Before the site's own locations; the site keeps its own access log.
  const routesAt = full.indexOf('location ^~ /socket.io/');
  assert.ok(routesAt < full.indexOf('root /opt/hangar/sites/web/7'));
  assert.ok(full.indexOf('location ^~ /socket.io/') < full.indexOf('location ^~ /api/'), 'longest first');
  assert.match(full, /\n {4}access_log \/opt\/hangar\/proxy\/logs\/app-web\.log combined/);
});

test('nginx: path routes on an app site; app proxy timeout; stopped route app -> 503', () => {
  const { full } = renderSite({
    domain: 'example.com',
    kind: 'app',
    port: 54100,
    slug: 'web',
    timeout: 900,
    routes: [{ ...api, port: null }],
  });
  const a = block(full, 'location ^~ /api/ {');
  assert.match(a, /return 503;/);
  assert.doesNotMatch(a, /proxy_pass/);
  const root = block(full, 'location / {\n        proxy_pass');
  assert.match(root, /proxy_pass http:\/\/127\.0\.0\.1:54100;/);
  assert.match(root, /proxy_read_timeout 900s;/);
  assert.ok(full.indexOf('location ^~ /api/') < full.indexOf('location / {\n        proxy_pass'));
  // Default: an hour, as before.
  assert.match(
    renderSite({ domain: 'b.example.com', kind: 'app', port: 54100, slug: 'b' }).full,
    /proxy_read_timeout 3600s;/,
  );
  // A stopped static site still passes its routes through.
  const stopped = renderSite({
    domain: 'example.com',
    kind: 'static',
    slug: 'web',
    deploy: 7,
    static: st({ stopped: true }),
    routes: [api],
  }).full;
  assert.ok(stopped.indexOf('location ^~ /api/') < stopped.indexOf('return 503;\n    }\n}'));
});

test('Caddy: path routes first in the site, handle_path / handle, timeouts', () => {
  const f = renderCaddyfile([
    { domain: 'example.com', kind: 'static', slug: 'web', deploy: 7, static: st(), routes: [api, io] },
    { domain: 'app.example.com', kind: 'app', port: 54100, slug: 'app', timeout: 600, routes: [{ ...io, port: null }] },
    { domain: 'plain.example.com', kind: 'app', port: 54102, slug: 'plain' },
  ]);
  const site = f.slice(f.indexOf('example.com {'), f.indexOf('app.example.com {'));
  assert.ok(site.indexOf('route {') < site.indexOf('root * /opt/hangar/sites/web/7'), 'routes before the site');
  assert.ok(site.indexOf('handle /socket.io/*') < site.indexOf('handle_path /api/*'), 'longest first');
  assert.match(site, /redir \/api \/api\/\{\?query\} 301/);
  assert.match(
    site,
    /handle_path \/api\/\* \{\n\t\t\treverse_proxy 127\.0\.0\.1:54210 \{\n\t\t\t\theader_up X-Forwarded-Prefix \/api\n\t\t\t\theader_up X-Real-IP \{client_ip\}\n\t\t\t\tstream_close_delay 5m\n\t\t\t\ttransport http \{\n\t\t\t\t\tread_timeout 120s\n\t\t\t\t\twrite_timeout 120s\n\t\t\t\t\}\n\t\t\t\}\n\t\t\}/,
  );
  assert.match(
    site,
    /handle \/socket\.io\/\* \{\n\t\t\treverse_proxy 127\.0\.0\.1:54210 \{\n\t\t\t\theader_up X-Real-IP \{client_ip\}\n\t\t\t\tstream_close_delay 5m\n\t\t\t\ttransport http \{\n\t\t\t\t\tread_timeout 86400s/,
  );
  const app = f.slice(f.indexOf('app.example.com {'), f.indexOf('plain.example.com {'));
  assert.match(app, /handle \/socket\.io\/\* \{\n\t\t\trespond 503\n\t\t\}/);
  assert.doesNotMatch(app, /redir/);
  assert.ok(app.indexOf('route {') < app.indexOf('reverse_proxy 127.0.0.1:54100'));
  assert.match(
    app,
    /reverse_proxy 127\.0\.0\.1:54100 \{\n\t\theader_up X-Real-IP \{client_ip\}\n\t\tstream_close_delay 5m\n\t\ttransport http \{\n\t\t\tread_timeout 600s\n\t\t\twrite_timeout 600s/,
  );
  // No timeout set: none in Caddy (long-lived connections stay open).
  assert.match(
    f,
    /plain\.example\.com \{\n\treverse_proxy 127\.0\.0\.1:54102 \{\n\t\theader_up X-Real-IP \{client_ip\}\n\t\tstream_close_delay 5m\n\t\}\n\}/,
  );
  let depth = 0;
  for (const c of f.replace(/#[^\n]*/g, '')) depth += c === '{' ? 1 : c === '}' ? -1 : 0;
  assert.equal(depth, 0, 'balanced braces');
});

test('path routes: prefixes, ports and timeouts are checked before they reach a config', () => {
  const bad = [
    '/',
    'api/',
    '/api',
    '/a b/',
    '/a;b/',
    '/a{b}/',
    '/$host/',
    '/a/../',
    '/./',
    '/a*/',
    '/a"/',
    "/a'/",
    '/a\n/',
    '/a\\b/',
    '/a(b)/',
    '/a|b/',
    '/a^/',
    '/a//',
    '/' + 'x'.repeat(100) + '/',
  ];
  for (const prefix of bad) {
    assert.throws(() => checkSiteRoutes('example.com', [{ ...api, prefix }], undefined), Error, JSON.stringify(prefix));
    assert.throws(() =>
      renderSite({ domain: 'example.com', kind: 'app', port: 1, slug: 'web', routes: [{ ...api, prefix }] }),
    );
    assert.throws(() =>
      renderCaddyfile([
        { domain: 'example.com', kind: 'app', port: 1, slug: 'web', routes: [{ ...api, prefix }] } as Site,
      ]),
    );
  }
  for (const prefix of ['/api/', '/socket.io/', '/v1/hooks/', '/a-b_c~d.e/'])
    checkSiteRoutes('example.com', [{ ...api, prefix }], undefined);
  assert.throws(() => checkSiteRoutes('example.com', [api, api], undefined), /duplicate/);
  assert.throws(() => checkSiteRoutes('example.com', [{ ...api, port: 70000 }], undefined));
  assert.throws(() => checkSiteRoutes('example.com', [{ ...api, timeout: 9 }], undefined));
  assert.throws(() => checkSiteRoutes('example.com', [{ ...api, timeout: 86401 }], undefined));
  assert.throws(() => checkSiteRoutes('example.com', [{ ...api, slug: 'x;y' }], undefined));
  assert.throws(() => checkSiteRoutes('example.com', [{ ...api, strip: 'yes' as unknown as boolean }], undefined));
  assert.throws(() => checkSiteRoutes('example.com', undefined, 5));
  assert.throws(() => renderSite({ domain: 'example.com', kind: 'app', port: 1, slug: 'web', timeout: 1e9 }));
});

test("path routes: a static site's own redirects under a route prefix give way", () => {
  assert.ok(underRoute('/api/', [api]));
  assert.ok(underRoute('/api/old', [api]));
  assert.ok(underRoute('/api', [api]));
  assert.ok(!underRoute('/apix', [api]));
  assert.ok(!underRoute('/', [api]));
});

test('nginx: a path-only host (no owner): root 404, routes proxied with WebSocket headers', () => {
  const { acme, full } = renderSite({ domain: 'patio.example.com', kind: 'routes', routes: [api, io] });
  assert.match(acme, /acme-challenge/);
  // HTTP -> HTTPS, a certificate like any other domain.
  assert.match(full, /return 301 https:\/\/\$host\$request_uri;/);
  assert.match(full, /ssl_certificate \s*\/etc\/letsencrypt\/live\/patio\.example\.com\/fullchain\.pem;/);
  const a = block(full, 'location ^~ /api/ {');
  assert.match(a, /proxy_pass http:\/\/127\.0\.0\.1:54210\/;/, 'prefix stripped');
  assert.match(a, /proxy_set_header Upgrade \$http_upgrade;/);
  assert.match(a, /proxy_set_header Connection \$hangar_connection_upgrade;/);
  assert.match(a, /proxy_read_timeout 120s;/);
  const s = block(full, 'location ^~ /socket.io/ {');
  assert.match(s, /proxy_pass http:\/\/127\.0\.0\.1:54210;/, 'not stripped');
  assert.match(s, /proxy_set_header Upgrade \$http_upgrade;/);
  // Everything else: 404, nothing proxied, no site of its own (only the route apps log).
  const root = block(full, 'location / {\n        return 404;');
  assert.doesNotMatch(root, /proxy_pass/);
  assert.ok(full.indexOf('location ^~ /api/') < full.indexOf('location / {\n        return 404;'));
  assert.equal((full.match(/access_log/g) ?? []).length, 2);
  // No routes left (e.g. their app moved away): still a valid 404 host.
  assert.match(
    renderSite({ domain: 'patio.example.com', kind: 'routes', routes: [] }).full,
    /location \/ \{\n\s+return 404;/,
  );
  // A stopped route app: 503 on its prefix.
  assert.match(
    block(
      renderSite({ domain: 'patio.example.com', kind: 'routes', routes: [{ ...api, port: null }] }).full,
      'location ^~ /api/ {',
    ),
    /return 503;/,
  );
  assert.throws(() =>
    renderSite({ domain: 'patio.example.com', kind: 'routes', routes: [{ ...api, prefix: '/a b/' }] }),
  );
});

test('Caddy: a path-only host (no owner): routes first, then 404', () => {
  const f = renderCaddyfile([
    { domain: 'patio.example.com', kind: 'routes', routes: [api, io] },
    { domain: 'empty.example.com', kind: 'routes', routes: [] },
  ]);
  const site = f.slice(f.indexOf('patio.example.com {'), f.indexOf('empty.example.com {'));
  assert.ok(site.indexOf('route {') < site.indexOf('respond 404'), 'routes before the 404');
  assert.match(
    site,
    /handle_path \/api\/\* \{\n\t\t\treverse_proxy 127\.0\.0\.1:54210 \{\n\t\t\t\theader_up X-Forwarded-Prefix \/api/,
  );
  assert.match(site, /handle \/socket\.io\/\* \{\n\t\t\treverse_proxy 127\.0\.0\.1:54210 \{/);
  assert.match(site, /redir \/api \/api\/\{\?query\} 301/);
  assert.doesNotMatch(site, /file_server|root \*/);
  assert.match(f, /empty\.example\.com \{\n\t# A path-only host: nothing here but its paths\.\n\trespond 404\n\}/);
  let depth = 0;
  for (const c of f.replace(/#[^\n]*/g, '')) depth += c === '{' ? 1 : c === '}' ? -1 : 0;
  assert.equal(depth, 0, 'balanced braces');
});

// ---------------- redirects to any URL ----------------

const old: PathRedirect = { prefix: '/eski-sayfa/', url: 'https://google.com', status: 301, keepPath: true };
/** The HTTPS server of a vhost (after the port-80 one). */
const https = (full: string) => full.slice(full.indexOf('#HANGAR_LISTEN_443#'));
const promo: PathRedirect = {
  prefix: '/promo/',
  url: 'https://shop.example.org/kampanya?utm=1',
  status: 302,
  keepPath: false,
};

test('nginx: a whole host redirects to any URL (301/302, path kept or not)', () => {
  const keep = renderSite({
    domain: 'old.example.com',
    kind: 'redirect',
    to: { url: 'https://new.example.org/', status: 301, keepPath: true },
  });
  // Port 80 goes to HTTPS first; the certificate as usual.
  assert.match(keep.acme, /acme-challenge/);
  assert.match(keep.full, /return 301 https:\/\/\$host\$request_uri;/);
  assert.match(keep.full, /ssl_certificate \s*\/etc\/letsencrypt\/live\/old\.example\.com\/fullchain\.pem;/);
  assert.match(block(https(keep.full), 'location / {'), /return 301 "https:\/\/new\.example\.org\$request_uri";/);
  const exact = renderSite({
    domain: 'old.example.com',
    kind: 'redirect',
    to: { url: 'https://new.example.org/landing?x=1', status: 302, keepPath: false },
  });
  assert.match(block(https(exact.full), 'location / {'), /return 302 "https:\/\/new\.example\.org\/landing\?x=1";/);
  assert.doesNotMatch(block(https(exact.full), 'location / {'), /request_uri/);
  // The old kind (to a main domain) is unchanged.
  assert.match(
    renderSite({ domain: 'www.example.com', kind: 'redirect', target: 'example.com' }).full,
    /return 301 https:\/\/example\.com\$request_uri;/,
  );
});

test('nginx: path redirects on an app site, a path-only host and a redirecting host', () => {
  const { full } = renderSite({
    domain: 'example.com',
    kind: 'static',
    slug: 'web',
    deploy: 7,
    static: st(),
    routes: [api],
    redirects: [old, promo],
  });
  const k = block(full, 'location ^~ /eski-sayfa/ {');
  // The rest of the path and the query from the raw request URI.
  assert.ok(
    k.includes(
      'if ($request_uri ~ "^/eski-sayfa/([^?]+)(\\?.*)?$") {\n            return 301 "https://google.com/$1$2";',
    ),
    k,
  );
  assert.ok(
    k.includes('if ($request_uri ~ "^/eski-sayfa/?(\\?.*)?$") {\n            return 301 "https://google.com$1";'),
    k,
  );
  assert.match(k, /return 301 "https:\/\/google\.com";\n {4}\}/);
  assert.match(block(full, 'location = /eski-sayfa {'), /return 301 "https:\/\/google\.com\/\$1\$2";/);
  // Not kept: always the URL as written.
  assert.match(
    block(full, 'location ^~ /promo/ {'),
    /^location \^~ \/promo\/ \{\n\s+# Redirects to another address\.\n\s+return 302 "https:\/\/shop\.example\.org\/kampanya\?utm=1";\n\s+\}$/,
  );
  assert.match(block(full, 'location = /promo {'), /return 302 "https:\/\/shop\.example\.org\/kampanya\?utm=1";/);
  // Before the site itself; routes and redirects longest first.
  assert.ok(full.indexOf('location ^~ /eski-sayfa/') < full.indexOf('location ^~ /promo/'));
  assert.ok(full.indexOf('location ^~ /promo/') < full.indexOf('location ^~ /api/'));
  assert.ok(full.indexOf('location ^~ /api/') < full.indexOf('root /opt/hangar/sites/web/7'));
  // On a path-only host and on a redirecting host.
  const ph = renderSite({ domain: 'go.example.com', kind: 'routes', routes: [], redirects: [old] }).full;
  assert.ok(
    ph.indexOf('location ^~ /eski-sayfa/') > 0 &&
      ph.indexOf('location ^~ /eski-sayfa/') < ph.indexOf('location / {\n        return 404;'),
  );
  const rh = https(
    renderSite({
      domain: 'old.example.com',
      kind: 'redirect',
      to: { url: 'https://new.example.org', status: 301, keepPath: true },
      redirects: [promo],
    }).full,
  );
  assert.ok(rh.indexOf('location ^~ /promo/') > 0 && rh.indexOf('location ^~ /promo/') < rh.indexOf('location / {'));
  const lh = https(
    renderSite({ domain: 'www.example.com', kind: 'redirect', target: 'example.com', redirects: [promo] }).full,
  );
  assert.ok(
    lh.indexOf('location ^~ /promo/') > 0 &&
      lh.indexOf('location ^~ /promo/') < lh.indexOf('location / {\n        return 301 https://example.com'),
  );
});

test('Caddy: whole-host and path redirects to any URL', () => {
  const f = renderCaddyfile([
    {
      domain: 'old.example.com',
      kind: 'redirect',
      to: { url: 'https://new.example.org/', status: 301, keepPath: true },
      redirects: [promo],
    },
    {
      domain: 'tmp.example.com',
      kind: 'redirect',
      to: { url: 'https://new.example.org/x?y=1', status: 302, keepPath: false },
    },
    { domain: 'example.com', kind: 'app', port: 54100, slug: 'web', routes: [api], redirects: [old] },
    { domain: 'www.example.com', kind: 'redirect', target: 'example.com' },
  ]);
  const o = f.slice(f.indexOf('old.example.com {'), f.indexOf('tmp.example.com {'));
  assert.match(o, /redir "https:\/\/new\.example\.org\{uri\}" 301/);
  // The path redirects' route comes first (a bare redir would run before every route).
  assert.ok(o.indexOf('redir @hangar_rd0') < o.indexOf('redir "https://new.example.org{uri}"'));
  assert.ok(o.includes('@hangar_rd0 vars_regexp hangar_rd0 {http.request.orig_uri} `^/promo(/|\\?|$)`'), o);
  assert.match(o, /redir @hangar_rd0 "https:\/\/shop\.example\.org\/kampanya\?utm=1" 302/);
  assert.match(f, /tmp\.example\.com \{\n\troute \{\n\t\tredir "https:\/\/new\.example\.org\/x\?y=1" 302\n\t\}\n\}/);
  const app = f.slice(f.indexOf('\nexample.com {'), f.indexOf('www.example.com {'));
  assert.ok(
    app.includes('@hangar_rd0a vars_regexp hangar_rd0a {http.request.orig_uri} `^/eski-sayfa/([^?]+)(\\?.*)?$`'),
    app,
  );
  assert.ok(
    app.includes('@hangar_rd0b vars_regexp hangar_rd0b {http.request.orig_uri} `^/eski-sayfa/?(\\?.*)?$`'),
    app,
  );
  assert.match(app, /redir @hangar_rd0a "https:\/\/google\.com\/\{re\.hangar_rd0a\.1\}\{re\.hangar_rd0a\.2\}" 301/);
  assert.match(app, /redir @hangar_rd0b "https:\/\/google\.com\{re\.hangar_rd0b\.1\}" 301/);
  assert.ok(app.indexOf('redir @hangar_rd0a') < app.indexOf('handle_path /api/*'), 'longest first');
  assert.ok(app.indexOf('route {') < app.indexOf('reverse_proxy 127.0.0.1:54100 {\n\t\theader_up'));
  // The old kind stays as it was.
  assert.match(f, /www\.example\.com \{\n\tredir https:\/\/example\.com\{uri\} 301\n\}/);
  let depth = 0;
  for (const c of f.replace(/#[^\n]*/g, '').replace(/`[^`]*`/g, '')) depth += c === '{' ? 1 : c === '}' ? -1 : 0;
  assert.equal(depth, 0, 'balanced braces');
});

test('redirects: URLs, prefixes and statuses are checked before they reach a config (injection attempts)', () => {
  const bad = [
    'https://x.example.org/"; return 200 "pwned',
    'https://x.example.org/\nreturn 200 x;',
    'https://x.example.org/a\r\nSet-Cookie: a=1',
    'https://x.example.org/$host',
    'https://x.example.org/{uri}',
    'https://x.example.org/}\nimport /etc/passwd',
    'https://x.example.org/a;b',
    'https://x.example.org/a b',
    "https://x.example.org/'",
    'https://x.example.org/`x`',
    'https://x.example.org/a\\b',
    'https://x.example.org/#x',
    'https://x.example.org/<script>',
    'javascript:alert(1)',
    '//x.example.org',
    'ftp://x.example.org',
    'https://X.example.org',
    'https://localhost',
    'https://x.example.org/ü',
    `https://x.example.org/${'a'.repeat(2000)}`,
    '',
  ];
  for (const url of bad) {
    assert.ok(!validRedirectUrl(url), JSON.stringify(url));
    assert.throws(
      () => renderSite({ domain: 'old.example.com', kind: 'redirect', to: { url, status: 301, keepPath: false } }),
      Error,
      JSON.stringify(url),
    );
    assert.throws(
      () => renderSite({ domain: 'example.com', kind: 'app', port: 1, slug: 'web', redirects: [{ ...promo, url }] }),
      Error,
      JSON.stringify(url),
    );
    assert.throws(
      () =>
        renderCaddyfile([{ domain: 'old.example.com', kind: 'redirect', to: { url, status: 301, keepPath: false } }]),
      Error,
      JSON.stringify(url),
    );
    assert.throws(
      () =>
        renderCaddyfile([{ domain: 'example.com', kind: 'app', port: 1, slug: 'web', redirects: [{ ...promo, url }] }]),
      Error,
      JSON.stringify(url),
    );
  }
  for (const url of [
    'https://google.com',
    'http://x.example.org:8080/a/b-c_d~e.f?x=1&y=%20z',
    'https://203.0.113.7/',
    'https://x.example.org/a(b)!*,+=:@',
  ])
    assert.ok(validRedirectUrl(url), url);
  // keepPath appends a path: no query in the URL then.
  assert.ok(!validRedirectUrl('https://x.example.org/?a=1', true));
  assert.throws(() =>
    checkHostRedirect('old.example.com', { url: 'https://x.example.org/?a=1', status: 301, keepPath: true }),
  );
  // Status and keepPath are exact.
  assert.throws(() =>
    checkHostRedirect('old.example.com', { url: 'https://x.example.org', status: 307, keepPath: false }),
  );
  assert.throws(() =>
    checkHostRedirect('old.example.com', { url: 'https://x.example.org', status: 301, keepPath: 'yes' }),
  );
  assert.throws(() => renderSite({ domain: 'old.example.com', kind: 'redirect' }));
  // Prefixes like routes'; a prefix is a route or a redirect, not both.
  for (const prefix of ['/', '/a b/', '/a;b/', '/$x/', '/a"/', '/a{b}/', '/../'])
    assert.throws(
      () => checkSiteRedirects('example.com', [{ ...promo, prefix }], undefined),
      Error,
      JSON.stringify(prefix),
    );
  assert.throws(() => checkSiteRedirects('example.com', [promo, promo], undefined), /duplicate/);
  assert.throws(() => checkSiteRedirects('example.com', [{ ...promo, prefix: '/api/' }], [api]), /duplicate/);
  assert.throws(() => checkSiteRedirects('example.com', 'x', undefined));
  checkSiteRedirects('example.com', [old, promo], [api]);
});
