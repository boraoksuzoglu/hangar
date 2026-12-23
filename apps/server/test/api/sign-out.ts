// Signing out.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call } from './harness.ts';
import { admin } from './sign-in.ts';

test('logout ends the session', async () => {
  assert.equal((await call('/api/logout', { method: 'POST', cookie: admin })).status, 200);
  assert.equal((await call('/api/projects', { cookie: admin })).status, 401);
});
