import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  headerPlan,
  parseHeaders,
  parseRedirects,
  readSiteMeta,
  sanitizeTree,
  type StaticConfig,
} from '../../src/apps/static-sites.ts';
import { renderSite } from '../../src/proxy/nginx.ts';
import { renderCaddyfile } from '../../src/proxy/caddy.ts';

// ---------------- a small nginx / Caddyfile tokenizer ----------------
// Neither nginx nor Caddy is installed here: these check what matters for
// safety and syntax (balanced blocks, every statement ends, no stray
// variables or placeholders) the way the real parsers split tokens.

type Tok = { t: string; quoted: boolean };
function nginxTokens(text: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) i++;
    else if (c === '#') while (i < text.length && text[i] !== '\n') i++;
    else if (c === ';' || c === '{' || c === '}') {
      out.push({ t: c, quoted: false });
      i++;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      let v = '';
      while (j < text.length && text[j] !== c) {
        if (text[j] === '\\') v += text[j++];
        v += text[j++];
      }
      assert.ok(j < text.length, `unterminated quote at ${i}`);
      out.push({ t: v, quoted: true });
      i = j + 1;
    } else {
      let v = '';
      while (i < text.length && !/[\s;{}]/.test(text[i])) v += text[i++];
      out.push({ t: v, quoted: false });
    }
  }
  return out;
}

/** Statements as token lists; asserts that blocks balance and statements end. */
function nginxStatements(text: string): string[][] {
  const toks = nginxTokens(text);
  const out: string[][] = [];
  let cur: string[] = [];
  let depth = 0;
  for (const k of toks) {
    if (!k.quoted && k.t === ';') {
      assert.ok(cur.length, 'empty statement');
      out.push(cur);
      cur = [];
    } else if (!k.quoted && k.t === '{') {
      out.push([...cur, '{']);
      cur = [];
      depth++;
    } else if (!k.quoted && k.t === '}') {
      assert.equal(cur.length, 0, `statement without ";" before "}": ${cur.join(' ')}`);
      depth--;
      assert.ok(depth >= 0, 'unbalanced "}"');
    } else cur.push(k.t);
  }
  assert.equal(depth, 0, 'unbalanced "{"');
  assert.equal(cur.length, 0, `trailing statement: ${cur.join(' ')}`);
  return out;
}

const NGINX_DIRECTIVES = new Set([
  'map',
  'server',
  'listen',
  'server_name',
  'location',
  'root',
  'default_type',
  'return',
  'ssl_certificate',
  'ssl_certificate_key',
  'client_max_body_size',
  'add_header',
  'if',
  'index',
  'disable_symlinks',
  'access_log',
  'gzip',
  'gzip_vary',
  'gzip_comp_level',
  'gzip_min_length',
  'gzip_types',
  'error_page',
  'internal',
  'try_files',
  'types',
  'charset',
  'default',
  '#HANGAR_LISTEN_443#',
]);
const NGINX_VARS =
  /\$(uri|request_uri|is_args|args|host|document_root|http_host|[12]|hangar_[0-9a-f]{12}_\d+)(?![A-Za-z0-9_])/g;

function checkNginx(text: string) {
  const st = nginxStatements(text);
  let inMap = 0;
  for (const s of st) {
    if (s[0] === 'map') inMap++;
    // Inside a map the statements are "key value": skip the directive check there.
    if (!['map'].includes(s[0]) && !s[0].startsWith('~') && !NGINX_DIRECTIVES.has(s[0]) && !s[0].startsWith('/'))
      assert.fail(`unexpected directive "${s[0]}"`);
    for (const t of s) {
      const stray = t.replace(NGINX_VARS, '').match(/\$[A-Za-z0-9_]+/);
      // Regex anchors ("...$" or "$)") are not variables.
      if (stray && !/\$(\)|$)/.test(t)) assert.fail(`unexpected variable ${stray[0]} in ${t}`);
    }
  }
  assert.ok(inMap >= 2);
  return st;
}

function caddyTokens(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) i++;
    else if (c === '#' && (i === 0 || /\s/.test(text[i - 1]))) while (i < text.length && text[i] !== '\n') i++;
    else if (c === '"' || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += c === '"' && text[j] === '\\' ? 2 : 1;
      assert.ok(j < text.length, `unterminated quote at ${i}`);
      out.push(text.slice(i, j + 1));
      i = j + 1;
    } else {
      let v = '';
      while (i < text.length && !/\s/.test(text[i])) v += text[i++];
      out.push(v);
    }
  }
  return out;
}

function checkCaddy(text: string) {
  let depth = 0;
  for (const t of caddyTokens(text)) {
    if (t === '{') depth++;
    else if (t === '}') depth--;
    assert.ok(depth >= 0, 'unbalanced "}"');
    if (t.startsWith('`')) continue; // regexes: no placeholders there
    // Placeholders: only the ones Hangar writes.
    const inner = t.startsWith('"') ? t.slice(1, -1) : t;
    if (inner === '{' || inner === '}') continue;
    for (const m of inner.match(/\{[^}]*\}?/g) ?? [])
      assert.match(
        m,
        /^\{(path|uri|file_match\.relative|http\.request\.orig_uri|re\.hangar_[a-z0-9_]+\.[12])\}$/,
        `unexpected placeholder ${m} in ${t}`,
      );
  }
  assert.equal(depth, 0, 'unbalanced "{"');
}

// ---------------- the sites to move (nginx config they use today) ----------------

function cfg(redirects = '', headers = '', extra: Partial<StaticConfig> = {}): StaticConfig {
  return {
    root: '/opt/hangar/sites/landing/12',
    cleanUrls: true,
    spa: false,
    has404: false,
    redirects: parseRedirects(redirects).redirects,
    headers: parseHeaders(headers).headers,
    stopped: false,
    ...extra,
  };
}

const HERO = '/assets/hero-frames/*\n  Cache-Control: public, max-age=31536000, immutable\n';

test('_redirects: exact, splat, statuses, SPA rule, comments', () => {
  const r = parseRedirects(
    [
      '# comment',
      '/privacy /privacy-policy',
      '/old   /new 302  # inline comment',
      '/blog/* /news/:splat 301!',
      '/go https://example.org/x?y=1 307',
      '/app/* /app/index.html 200',
      '/* /index.html 200',
      '',
    ].join('\n'),
  );
  assert.deepEqual(r.warnings, []);
  assert.equal(r.spa, true);
  assert.deepEqual(r.redirects, [
    { from: '/privacy', splat: false, to: '/privacy-policy', status: 301 },
    { from: '/old', splat: false, to: '/new', status: 302 },
    { from: '/blog/', splat: true, to: '/news/:splat', status: 301 },
    { from: '/go', splat: false, to: 'https://example.org/x?y=1', status: 307 },
    { from: '/app/', splat: true, to: '/app/index.html', status: 200 },
  ]);
});

test('_redirects: unsupported and hostile lines are skipped with a warning', () => {
  const bad = [
    '/a /b; return 200 x',
    '/a;return /b',
    '/a /b";',
    '/a /b 301 extra',
    '/a"b /c',
    '/a {} /c',
    '/a /b{uri}',
    '/a /$host',
    '/a/../etc /b',
    '/a\\b /c',
    '/a /b`c',
    '/users/:id /u/:id',
    '/x/*/y /z',
    '/a /b 404',
    '/a javascript:alert(1)',
    '/a //evil.com',
    '/a https://ex ample.com',
    '/a https://evil.com/$1',
    '/* https://new.example.com/:splat 301',
    '/q /r/:splat',
    '/r /x?y 200',
    '/s https://example.com 200',
    'nope',
  ];
  const r = parseRedirects(bad.join('\n'));
  assert.equal(r.redirects.length, 0, JSON.stringify(r.redirects));
  assert.equal(r.warnings.length, bad.length);
  // Duplicates and loops.
  const d = parseRedirects('/a /b\n/a /c\n/x /x');
  assert.equal(d.redirects.length, 1);
  assert.equal(d.warnings.length, 2);
  // Limits.
  const many = parseRedirects(Array.from({ length: 600 }, (_, i) => `/p${i} /q${i}`).join('\n'));
  assert.equal(many.redirects.length, 500);
  assert.match(many.warnings.at(-1)!, /more than 500/);
});

test('_headers: rules, joins, managed names and hostile values', () => {
  const h = parseHeaders(
    [
      '/*',
      '  X-Frame-Options: DENY',
      "  Content-Security-Policy: default-src 'self'; img-src * data:",
      '/assets/*',
      '  Cache-Control: public, max-age=31536000, immutable',
      '/doc.pdf',
      '  X-Robots-Tag: noindex',
      '  X-Robots-Tag: nofollow',
      '  Content-Type: text/plain',
      '  Bad Name: x',
      '  X-A: has "quote"',
      '  X-B: brace {path}',
      '  X-C: $host',
      '  X-D: back\\slash',
      '  X-E: ' + 'x'.repeat(3000),
      '  X-F:',
      '/a b',
      '  X-G: skipped',
      '/x/*/y',
      '  X-H: skipped',
    ].join('\n'),
  );
  assert.deepEqual(h.headers, [
    {
      path: '/',
      prefix: true,
      headers: [
        ['X-Frame-Options', 'DENY'],
        ['Content-Security-Policy', "default-src 'self'; img-src * data:"],
      ],
    },
    { path: '/assets/', prefix: true, headers: [['Cache-Control', 'public, max-age=31536000, immutable']] },
    { path: '/doc.pdf', prefix: false, headers: [['X-Robots-Tag', 'noindex, nofollow']] },
  ]);
  assert.equal(h.warnings.length, 12, h.warnings.join('\n'));
});

test('header plan: defaults first, site rules override (later wins)', () => {
  const p = headerPlan(parseHeaders(HERO + '/*\n  X-Frame-Options: DENY\n').headers);
  assert.deepEqual(
    p.map((x) => x.name),
    ['X-Frame-Options', 'Cache-Control'],
  );
  assert.equal(p[0].fallback, 'SAMEORIGIN');
  assert.deepEqual(p[0].rules, [{ path: '/', prefix: true, value: 'DENY' }]);
  assert.equal(p[1].assets, 'public, max-age=3600');
  assert.equal(p[1].fallback, 'no-cache, must-revalidate');
});

test('nginx: static site reproduces the current nginx sites', () => {
  const { acme, full } = renderSite({
    domain: 'example.com',
    kind: 'static',
    slug: 'landing',
    static: cfg('/privacy /privacy-policy\n', HERO),
  });
  assert.doesNotMatch(acme, /443|root \/opt/);
  checkNginx(full);
  // http -> https
  assert.match(full, /listen 80;[\s\S]*return 301 https:\/\/\$host\$request_uri;/);
  // Files from disk, symlinks never followed, access log for the statistics.
  assert.match(full, /root \/opt\/hangar\/sites\/landing\/12;/);
  assert.match(full, /disable_symlinks on from=\$document_root;/);
  assert.match(full, /access_log \S+\/app-landing\.log combined/);
  assert.match(full, /gzip on;/);
  // Clean URLs: /index.html -> /, /x.html -> /x (from the raw request URI), pages via try_files.
  assert.match(
    full,
    /location ~ \\\.html\$ \{\n\s+if \(\$request_uri ~ "\^\(\[\^\?\]\*\/\)index\\\.html\(\\\?\.\*\)\?\$"\) \{\n\s+return 301 "\$1\$2";/,
  );
  assert.match(full, /if \(\$request_uri ~ "\^\(\[\^\?\]\*\)\\\.html\(\\\?\.\*\)\?\$"\) \{\n\s+return 301 "\$1\$2";/);
  assert.match(full, /location \/ \{\n\s+try_files \$uri \$uri\.html \$uri\/ =404;/);
  // Assets: a file or a 404.
  assert.match(
    full,
    /location ~\* \\\.\(css\|js\|png\|jpg\|jpeg\|gif\|ico\|svg\|webp\|avif\|woff\|woff2\|ttf\|eot\|map\)\$ \{\n\s+try_files \$uri =404;/,
  );
  // Text files: .md as Markdown (mime.types has no .md), .txt as UTF-8; a file or a 404.
  assert.match(
    full,
    /location ~\* \\\.md\$ \{\n\s+types \{ \}\n\s+default_type "text\/markdown; charset=utf-8";\n\s+try_files \$uri =404;/,
  );
  assert.match(full, /location ~\* \\\.txt\$ \{\n\s+charset utf-8;\n\s+try_files \$uri =404;/);
  // Headers: security everywhere (always), cache by type, hero frames immutable.
  assert.match(full, /add_header X-Content-Type-Options "nosniff" always;/);
  assert.match(full, /add_header X-Frame-Options \$hangar_[0-9a-f]{12}_0 always;/);
  assert.match(full, /add_header Cache-Control \$hangar_[0-9a-f]{12}_1;/);
  assert.match(full, /map \$request_uri \$hangar_[0-9a-f]{12}_0 \{\n\s+default "SAMEORIGIN";\n\}/);
  assert.match(
    full,
    /map \$request_uri \$hangar_[0-9a-f]{12}_1 \{\n\s+"~\^\/assets\/hero-frames\/" "public, max-age=31536000, immutable";\n\s+"~\*\^\[\^\?\]\*\\\.\(css\|js\|png[^"]*\)\(\\\?\|\$\)" "public, max-age=3600";\n\s+default "no-cache, must-revalidate";\n\}/,
  );
  // add_header only at server level, so every location inherits them.
  const locs = [...full.matchAll(/\n {4}location [^\n]*\{\n([\s\S]*?)\n {4}\}/g)].map((m) => m[1]);
  assert.ok(locs.length >= 4);
  for (const l of locs) assert.doesNotMatch(l, /add_header/);
  // The explicit redirect keeps the query string.
  assert.match(full, /location = "\/privacy" \{\n\s+return 301 "\/privacy-policy\$is_args\$args";/);
  // No 404 page: only a folder without index.html maps 403 to a plain 404.
  assert.doesNotMatch(full, /error_page 404/);
  assert.match(full, /error_page 403 = @hangar_not_found;\n\s+location @hangar_not_found \{\n\s+return 404;/);
});

test('nginx: SPA, 404 page, splat and rewrite rules, clean URLs off, stopped', () => {
  const spa = renderSite({
    domain: 'app.example.com',
    kind: 'static',
    slug: 'web',
    static: cfg('/blog/* /news/:splat 308\n/docs/* /docs/index.html 200\n/r /x?y=1 302\n', '', {
      spa: true,
      has404: true,
    }),
  }).full;
  checkNginx(spa);
  assert.match(spa, /try_files \$uri \$uri\.html \$uri\/ \/index\.html;/);
  assert.match(
    spa,
    /error_page 404 \/404\.html;\n\s+error_page 403 =404 \/404\.html;\n\s+location = \/404\.html \{\n\s+internal;/,
  );
  assert.match(
    spa,
    /location \^~ "\/blog\/" \{\n\s+if \(\$request_uri ~ "\^\/blog\/\(\[\^\?\]\*\)\(\\\?\.\*\)\?\$"\) \{\n\s+return 308 "\/news\/\$1\$2";\n\s+\}\n\s+return 308 "\/news\/\$is_args\$args";/,
  );
  assert.match(spa, /location \^~ "\/docs\/" \{\n\s+try_files \$uri \$uri\/ "\/docs\/index\.html";/);
  assert.match(spa, /location = "\/r" \{\n\s+return 302 "\/x\?y=1";/);
  const plain = renderSite({
    domain: 'b.example.com',
    kind: 'static',
    slug: 'b',
    static: cfg('', '', { cleanUrls: false }),
  }).full;
  checkNginx(plain);
  assert.doesNotMatch(plain, /\\\.html\$/);
  assert.match(plain, /try_files \$uri \$uri\/ =404;/);
  const stopped = renderSite({
    domain: 'b.example.com',
    kind: 'static',
    slug: 'b',
    static: cfg('', '', { stopped: true }),
  }).full;
  assert.match(stopped, /location \/ \{\n\s+return 503;/);
  assert.doesNotMatch(stopped, /root \/opt/);
  // Unresolved static sites are refused.
  assert.throws(() => renderSite({ domain: 'b.example.com', kind: 'static', slug: 'b' }));
});

test('nginx: redirect domains', () => {
  const { full } = renderSite({ domain: 'www.example.com', kind: 'redirect', target: 'example.com' });
  assert.match(full, /listen 80;[\s\S]*return 301 https:\/\/example\.com\$request_uri;/);
  assert.match(
    full,
    /server_name www\.example\.com;\n\s+ssl_certificate\s+\/etc\/letsencrypt\/live\/www\.example\.com\/fullchain\.pem;[\s\S]*location \/ \{\n\s+return 301 https:\/\/example\.com\$request_uri;/,
  );
  assert.throws(() => renderSite({ domain: 'www.example.com', kind: 'redirect', target: 'evil.com;' }));
  assert.throws(() => renderSite({ domain: 'www.example.com', kind: 'redirect' }));
});

test('nginx + Caddy: hostile rule files cannot change the config', () => {
  const evil = [
    '/a /b; } server { listen 81; }',
    '/a /b"; include /etc/passwd; "',
    '/a /b$host',
    '/a /b\n} location /x { return 200 pwned; #',
    '/c /d{http.request.header.Cookie}',
    "/e /f'",
    '/g` /h',
  ].join('\n');
  const evilHeaders = [
    '/*',
    '  X-A: a"; add_header X-B "b',
    '  X-C: ${host}',
    '  X-D: }',
    '  X-E: x\r\n  Set-Cookie: a=b',
    '/x"; }',
    '  X-F: f',
  ].join('\n');
  const st = cfg(evil, evilHeaders);
  // Only the harmless first half of the line break attempt is left.
  assert.deepEqual(st.redirects, [{ from: '/a', splat: false, to: '/b', status: 301 }]);
  // Only the CRLF split survives as its own (harmless) header line.
  assert.deepEqual(st.headers, [
    {
      path: '/',
      prefix: true,
      headers: [
        ['X-E', 'x'],
        ['Set-Cookie', 'a=b'],
      ],
    },
  ]);
  const clean = cfg('/a /b\n', '/*\n  X-E: x\n  Set-Cookie: a=b\n');
  const strip = (t: string) => t.replace(/hangar_[0-9a-f]{12}/g, 'h');
  assert.equal(
    strip(renderSite({ domain: 'example.com', kind: 'static', slug: 'x', static: st }).full),
    strip(renderSite({ domain: 'example.com', kind: 'static', slug: 'x', static: clean }).full),
  );
  assert.equal(
    renderCaddyfile([{ domain: 'example.com', kind: 'static', slug: 'x', static: st }]),
    renderCaddyfile([{ domain: 'example.com', kind: 'static', slug: 'x', static: clean }]),
  );
});

test('Caddy: static site with rules, SPA and 404; redirect domain; stopped', () => {
  const f = renderCaddyfile([
    {
      domain: 'example.com',
      kind: 'static',
      slug: 'landing',
      static: cfg(
        '/privacy /privacy-policy\n/blog/* /news/:splat\n/docs/* /docs/index.html 200\n/out https://example.org/x 307\n',
        HERO,
        { has404: true },
      ),
    },
    { domain: 'www.example.com', kind: 'redirect', target: 'example.com' },
    { domain: 'spa.example.com', kind: 'static', slug: 'spa', static: cfg('', '', { spa: true, cleanUrls: false }) },
    { domain: 'off.example.com', kind: 'static', slug: 'off', static: cfg('', '', { stopped: true }) },
  ]);
  checkCaddy(f);
  assert.match(f, /^example\.com \{\n\troot \* \/opt\/hangar\/sites\/landing\/12\n\tencode gzip zstd/m);
  assert.match(
    f,
    /\troute \{\n\t\theader X-Content-Type-Options "nosniff"\n\t\theader X-Frame-Options "SAMEORIGIN"\n\t\theader Cache-Control "no-cache, must-revalidate"\n\t\theader @hangar_asset Cache-Control "public, max-age=3600"\n\t\theader @hangar_h1_0 Cache-Control "public, max-age=31536000, immutable"/,
  );
  assert.match(f, /@hangar_h1_0 path "\/assets\/hero-frames\/\*"/);
  // Redirects match the original request URI and keep the query; local targets are absolute.
  assert.match(f, /@hangar_r0 vars_regexp hangar_r0 \{http\.request\.orig_uri\} `\^\/privacy\(\)\(\\\?\.\*\)\?\$`/);
  assert.match(f, /redir @hangar_r0 "https:\/\/example\.com\/privacy-policy\{re\.hangar_r0\.2\}" 301/);
  assert.match(
    f,
    /@hangar_r1 vars_regexp hangar_r1 \{http\.request\.orig_uri\} `\^\/blog\/\(\[\^\?\]\*\)\(\\\?\.\*\)\?\$`/,
  );
  assert.match(f, /redir @hangar_r1 "https:\/\/example\.com\/news\/\{re\.hangar_r1\.1\}\{re\.hangar_r1\.2\}" 301/);
  assert.match(f, /redir @hangar_r3 "https:\/\/example\.org\/x\{re\.hangar_r3\.2\}" 307/);
  assert.match(f, /@hangar_r2 \{\n\t\tpath "\/docs\/\*"\n\t\tnot file\n\t\}/);
  assert.match(f, /rewrite @hangar_r2 "\/docs\/index\.html"/);
  // Clean URLs and pages.
  assert.match(f, /redir @hangar_index "https:\/\/example\.com\{re\.hangar_index\.1\}\{re\.hangar_index\.2\}" 301/);
  assert.match(f, /redir @hangar_html "https:\/\/example\.com\{re\.hangar_html\.1\}\{re\.hangar_html\.2\}" 301/);
  assert.match(
    f,
    /@hangar_page \{\n\t\tnot path_regexp `\(\?i\)\\\.\(css\|js[^`]*\)\$`\n\t\tfile \{path\} \{path\}\.html \{path\}\/\n\t\}/,
  );
  assert.match(
    f,
    /handle_errors 404 \{\n\t\troot \* \/opt\/hangar\/sites\/landing\/12\n\t\trewrite \* \/404\.html\n\t\tfile_server/,
  );
  // Markdown files as text, only when the file exists (a miss is the 404 page).
  assert.match(f, /@hangar_md \{\n\t\tpath \*\.md\n\t\tfile\n\t\}/);
  assert.match(f, /header @hangar_md Content-Type "text\/markdown; charset=utf-8"/);
  // Rules come before the clean-URL redirects, which come before rewrites.
  const order = [
    'redir @hangar_r0',
    'redir @hangar_index',
    'rewrite @hangar_r2',
    'rewrite @hangar_page',
    'file_server',
  ].map((x) => f.indexOf(x));
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
  );
  assert.match(f, /^www\.example\.com \{\n\tredir https:\/\/example\.com\{uri\} 301\n\}/m);
  assert.match(f, /file \{path\} \{path\}\/ \/index\.html/);
  assert.match(f, /^off\.example\.com \{\n\t# Stopped in Hangar\.\n\trespond 503\n\}/m);
  assert.throws(() => renderCaddyfile([{ domain: 'www.example.com', kind: 'redirect', target: 'x{uri}' }]));
});

test('build output: rules read, rule files / dotfiles / symlinks removed, modes fixed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-site-'));
  const w = (f: string, c: string, mode = 0o600) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c, { mode });
  };
  w('index.html', '<h1>hi</h1>');
  w('about.html', 'about');
  w('404.html', 'nope');
  w('_redirects', '/privacy /privacy-policy\n/bad;line /x\n');
  w('_headers', HERO);
  w('.env', 'SECRET=1');
  w('.git/config', 'x');
  w('.well-known/security.txt', 'Contact: x');
  w('assets/hero-frames/1.webp', 'img');
  w('sub/.hidden', 'x');
  fs.symlinkSync('/etc/passwd', path.join(dir, 'passwd'));
  fs.symlinkSync('/etc', path.join(dir, 'assets', 'etc'));
  const meta = await readSiteMeta(dir, 'html');
  assert.equal(meta.has404, true);
  assert.equal(meta.spa, false);
  assert.equal(meta.redirects, 1);
  assert.equal(meta.headers, 1);
  assert.equal(meta.warnings.length, 1);
  assert.equal((await readSiteMeta(dir, 'vite')).spa, false, 'a 404 page means real pages');
  const files = await sanitizeTree(dir);
  const list = (d: string): string[] =>
    fs
      .readdirSync(d, { withFileTypes: true })
      .flatMap((e) => (e.isDirectory() ? list(path.join(d, e.name)).map((x) => `${e.name}/${x}`) : [e.name]));
  assert.deepEqual(list(dir).sort(), [
    '.well-known/security.txt',
    '404.html',
    'about.html',
    'assets/hero-frames/1.webp',
    'index.html',
  ]);
  assert.equal(files, 5);
  assert.equal(fs.statSync(path.join(dir, 'index.html')).mode & 0o777, 0o644);
  assert.equal(fs.statSync(path.join(dir, 'assets')).mode & 0o777, 0o755);
  // A Vite build without a 404 page is a single-page app.
  const spa = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-site-'));
  fs.writeFileSync(path.join(spa, 'index.html'), 'x');
  assert.equal((await readSiteMeta(spa, 'vite')).spa, true);
  assert.equal((await readSiteMeta(spa, 'html')).spa, false);
});
