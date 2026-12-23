import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderCaddyfile } from '../../src/proxy/caddy.ts';

test('Caddyfile: panel + project with gated Studio', () => {
  const f = renderCaddyfile([
    { domain: 'panel.example.com', kind: 'panel' },
    { domain: 'api.example.com', kind: 'project', gwPort: 54101, slug: 'demo' },
  ]);
  assert.match(f, /^panel\.example\.com \{\n\treverse_proxy 127\.0\.0\.1:54000/m);
  // On a server whose own panel port is another one (failover).
  const there = renderCaddyfile([{ domain: 'panel.example.com', kind: 'panel', port: 54999 }]);
  assert.match(there, /reverse_proxy 127\.0\.0\.1:54999 /);
  assert.match(f, /^api\.example\.com \{/m);
  assert.match(f, /@api path_regexp \^\/\(auth\|rest\|realtime\|storage\|functions\|graphql\)\/v1/);
  assert.match(f, /forward_auth 127\.0\.0\.1:54000 \{\n\t\t\turi \/__hangar\/studio-auth/);
  assert.match(f, /handle \/__hangar\/studio-auth \{\n\t\trespond 404/);
  assert.match(f, /@internal path_regexp \^\/\(pg\|mcp\|api\/mcp\)/);
});

test("Caddyfile: the visitor's address is set for every project and app, never passed on as sent", () => {
  const f = renderCaddyfile([
    { domain: 'api.example.com', kind: 'project', gwPort: 54101, slug: 'demo' },
    { domain: 'app.example.com', kind: 'app', port: 55001, slug: 'app' },
  ]);
  const proxied = f.match(/^\t+reverse_proxy 127\.0\.0\.1:(54101|55001)\b.*(\n\t+.*)*?\n\t+\}/gm) ?? [];
  assert.equal(proxied.length, 3, f);
  for (const block of proxied) assert.match(block, /header_up X-Real-IP \{client_ip\}/);
});

test('Caddyfile rejects bad input', () => {
  assert.throws(() => renderCaddyfile([{ domain: 'bad domain{', kind: 'panel' }]));
  assert.throws(() => renderCaddyfile([{ domain: 'x.example.com', kind: 'project' }]));
});
