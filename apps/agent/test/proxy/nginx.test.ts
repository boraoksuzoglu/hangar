import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderSite, validDomain } from '../../src/proxy/nginx.ts';

test('domain validation', () => {
  assert.ok(validDomain('api.example.com'));
  assert.ok(!validDomain('api.example.com.'));
  assert.ok(!validDomain('bad domain.com'));
  assert.ok(!validDomain('x;y.com'));
});

test('project vhost gates Studio and passes APIs through', () => {
  const { acme, full } = renderSite({ domain: 'api.example.com', kind: 'project', gwPort: 54101, slug: 'demo' });
  assert.match(acme, /acme-challenge/);
  assert.doesNotMatch(acme, /443/);
  assert.match(full, /location ~ \^\/\(auth\|rest\|realtime\|storage\|functions\|graphql\)\/v1/);
  assert.match(full, /auth_request \/__hangar_studio_auth;/);
  assert.match(full, /location ~ \^\/\(pg\|mcp\|api\/mcp\)\(\/\|\$\) \{\n\s+return 404;/);
  assert.match(full, /proxy_pass http:\/\/127\.0\.0\.1:54101;/);
  assert.match(full, /#HANGAR_LISTEN_443#/);
  assert.match(full, /location = \/__hangar\/studio-auth \{\n\s+return 404;/);
});
