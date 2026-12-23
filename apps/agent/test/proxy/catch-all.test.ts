import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-catchall-'));
process.env.HANGAR_HOME = home;
const N = await import('../../src/proxy/nginx.ts');
const { renderCaddyfile } = await import('../../src/proxy/caddy.ts');
type Site = import('../../src/proxy/nginx.ts').Site;

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const app = (extra: Partial<Site> = {}): Site => ({
  domain: 'menu.example.com',
  kind: 'app',
  port: 54123,
  slug: 'menu',
  ...extra,
});

test('nginx without a catch-all: a default server that refuses unknown names', () => {
  const x = N.nginxExtras([app()]);
  assert.deepEqual(
    x.map((e) => e.name),
    ['default-80', 'default-443'],
  );
  assert.match(x[0].text, /^# hangar-default-port: 80$/m);
  assert.match(x[0].text, /listen 80 default_server;[\s\S]*return 444;/);
  assert.match(x[1].text, /^# hangar-default-port: 443$/m);
  assert.match(x[1].text, /^# hangar-min-nginx: 1\.19\.4$/m);
  assert.match(x[1].text, /#HANGAR_LISTEN_443_DEFAULT#/);
  assert.match(x[1].text, /ssl_reject_handshake on;/);
  assert.ok(x.every((e) => e.keys.length === 0));
});

test('nginx catch-all: default_server on 80 and 443 with the app (main-domain certificate)', () => {
  const x = N.nginxExtras([
    app({ catchAll: true }),
    app({ domain: 'other.example.com', slug: 'other', port: 54200, catchAll: true }),
  ]);
  assert.deepEqual(
    x.map((e) => e.name),
    ['catchall-80', 'catchall-443'],
    'one catch-all, no refusing default',
  );
  const [p80, p443] = x;
  assert.match(p80.text, /^# hangar-default-port: 80$/m);
  assert.match(p80.text, /listen 80 default_server;\n\s+listen \[::\]:80 default_server;/);
  assert.match(p80.text, /return 301 https:\/\/\$host\$request_uri;/);
  assert.match(p443.text, /^# hangar-cert: menu\.example\.com$/m);
  assert.match(p443.text, /^# hangar-default-port: 443$/m);
  assert.match(p443.text, /#HANGAR_LISTEN_443_DEFAULT#/);
  assert.doesNotMatch(p443.text, /#HANGAR_LISTEN_443#/);
  assert.match(p443.text, /server_name _;/);
  assert.match(p443.text, /ssl_certificate \s*\/etc\/letsencrypt\/live\/menu\.example\.com\/fullchain\.pem;/);
  assert.match(p443.text, /proxy_pass http:\/\/127\.0\.0\.1:54123;/);
  assert.match(p443.text, /proxy_set_header Upgrade \$http_upgrade;/);
  assert.match(p443.text, /access_log \S+\/app-menu\.log/);
  assert.doesNotMatch(p443.text, /listen 80;/, 'only the https block');
  assert.doesNotMatch(p443.text, /hangar\.invalid/);
  assert.deepEqual(p443.keys, ['@catch-all:menu']);
});

test('nginx catch-all for a static site: its files, redirects stay on the asked host', () => {
  const site: Site = {
    domain: 'site.example.com',
    kind: 'static',
    slug: 'site',
    deploy: 7,
    catchAll: true,
    static: {
      root: '/opt/hangar/sites/site/7',
      cleanUrls: true,
      spa: false,
      has404: false,
      redirects: [],
      headers: [],
      stopped: false,
    },
  };
  const t = N.nginxExtras([site])[1].text;
  assert.match(t, /root \/opt\/hangar\/sites\/site\/7;/);
  assert.match(t, /access_log \S+\/app-site\.log/);
  assert.doesNotMatch(t, /hangar\.invalid/);
  assert.doesNotMatch(t, /https:\/\/site\.example\.com/);
});

test('the main site renders the same with or without the catch-all', () => {
  assert.equal(N.renderSite(app({ catchAll: true })).full, N.renderSite(app()).full);
});

test('fields of an older core (customer domains) are ignored', () => {
  const old = { ...app(), customDomains: ['shop.customer.org'], customTls: 'edge' } as Site;
  assert.equal(N.renderSite(old).full, N.renderSite(app()).full);
  assert.doesNotMatch(renderCaddyfile([old]), /customer\.org/);
  assert.deepEqual(
    N.nginxExtras([old]).map((e) => e.name),
    ['default-80', 'default-443'],
  );
});

test('syncSites writes the shared files and their status keys; unchanged files keep their time', async () => {
  const root = path.join(home, 'proxy/nginx');
  await N.syncSites([app({ catchAll: true }), app({ domain: 'b.example.com', slug: 'b', port: 54300 })]);
  assert.deepEqual(fs.readFileSync(path.join(root, 'domains.list'), 'utf8').trim().split('\n').sort(), [
    'b.example.com',
    'menu.example.com',
  ]);
  assert.deepEqual(fs.readdirSync(path.join(root, 'rendered/extra')).sort(), ['catchall-443.conf', 'catchall-80.conf']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'extra.json'), 'utf8')), {
    'catchall-443': ['@catch-all:menu'],
  });
  assert.equal((await N.siteStatus())['@catch-all:menu'].state, 'pending');
  fs.writeFileSync(path.join(root, 'status/hangar-x-catchall-443'), 'ok\t2026-12-11T00:00:00Z\tactive\n');
  assert.equal((await N.siteStatus())['@catch-all:menu'].state, 'ok');
  // Same input again: files are not rewritten (the helper skips them).
  const f = path.join(root, 'rendered/b.example.com.conf');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(f, old, old);
  await N.syncSites([app({ catchAll: true }), app({ domain: 'b.example.com', slug: 'b', port: 54300 })]);
  assert.ok(Math.abs(fs.statSync(f).mtimeMs - old.getTime()) < 5, 'not rewritten');
  // Catch-all off: the refusing default server instead.
  await N.syncSites([app(), app({ domain: 'b.example.com', slug: 'b', port: 54300 })]);
  assert.deepEqual(fs.readdirSync(path.join(root, 'rendered/extra')).sort(), ['default-443.conf', 'default-80.conf']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'extra.json'), 'utf8')), {});
});

test('Caddy catch-all: an https:// site with the main domain as fallback certificate', () => {
  const f = renderCaddyfile([app({ catchAll: true }), { domain: 'panel.example.com', kind: 'panel' }]);
  assert.match(f, /^\tfallback_sni menu\.example\.com$/m);
  assert.match(f, /^menu\.example\.com \{\n\treverse_proxy 127\.0\.0\.1:54123/m, 'the main site as before');
  assert.match(
    f,
    /^https:\/\/ \{\n\treverse_proxy 127\.0\.0\.1:54123 \{\n\t\theader_up X-Real-IP \{client_ip\}\n\t\tstream_close_delay 5m\n\t\}\n\}/m,
  );
  assert.equal(f.match(/^https:\/\/ \{/gm)?.length, 1);
  assert.doesNotMatch(f, /hangar\.invalid/);
  assert.doesNotMatch(renderCaddyfile([app()]), /fallback_sni|^https:\/\//m, 'nothing changes without a catch-all');
});
