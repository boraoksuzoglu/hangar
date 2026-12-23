import test from 'node:test';
import assert from 'node:assert/strict';
import { isDomain, isPort, isSlug, SERVER_NAME_RE } from '../../src/lib/patterns.ts';

test('shared name formats', () => {
  for (const ok of ['abc', 'my-app', 'a1b', 'x'.repeat(32)]) assert.ok(isSlug(ok), ok);
  for (const bad of ['ab', '1ab', 'ab-', 'Ab1', 'a_b', 'x'.repeat(33), 42]) assert.ok(!isSlug(bad), String(bad));
  for (const ok of ['example.com', 'www.example.com', 'a.b.example.co']) assert.ok(isDomain(ok), ok);
  for (const bad of ['example', 'Example.com', '-a.example.com', 'a..b.com', 'example.c0m', ''])
    assert.ok(!isDomain(bad), bad);
  for (const ok of ['main', 'node-2', 'n']) assert.match(ok, SERVER_NAME_RE);
  assert.doesNotMatch('-node', SERVER_NAME_RE);
  for (const ok of [1, 80, 65535]) assert.ok(isPort(ok));
  for (const bad of [0, 65536, 1.5, '80', NaN]) assert.ok(!isPort(bad), String(bad));
});
