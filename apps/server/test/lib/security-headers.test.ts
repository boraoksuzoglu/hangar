import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inlineScriptHashes, panelCsp } from '../../src/lib/security-headers.ts';

const sha = (s: string) => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`;

test('panel CSP: same origin only, the inline theme script by its hash', () => {
  const html = fs.readFileSync(path.resolve(import.meta.dirname, '../../../panel/index.html'), 'utf8');
  const body = /<script>([\s\S]*?)<\/script>/.exec(html)![1];
  assert.deepEqual(inlineScriptHashes(html), [sha(body)], 'module scripts with src are not hashed');
  const csp = panelCsp(html, true);
  assert.ok(csp.includes(`script-src 'self' ${sha(body)};`), csp);
  for (const d of [
    "default-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "img-src 'self' data: blob:",
    'upgrade-insecure-requests',
  ])
    assert.ok(csp.includes(d), d);
  assert.doesNotMatch(csp, /unsafe-eval|script-src[^;]*unsafe-inline|\*/);
  assert.doesNotMatch(panelCsp(html, false), /upgrade-insecure-requests/);
  assert.deepEqual(inlineScriptHashes('<script type="module" src="/assets/a.js"></script><script>x()</script>'), [
    sha('x()'),
  ]);
});
