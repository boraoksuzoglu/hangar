// Every Auth setting the panel can save has to reach the Auth container: a
// key in .env that no compose file passes on looks saved and does nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { validateSetting, WRITABLE_KEYS } from '../../src/supabase/settings.ts';

test('auth settings: every writable key is passed on by a compose file', () => {
  const dir = new URL('../../../../templates/supabase/', import.meta.url);
  const used = ['upstream/docker-compose.yml', 'hangar.override.yml']
    .map((f) => fs.readFileSync(new URL(f, dir), 'utf8'))
    .join('\n')
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');
  assert.deepEqual(
    // The days Hangar itself keeps Auth's events (log-retention.ts).
    [...WRITABLE_KEYS].filter((k) => k !== 'HANGAR_AUTH_LOG_DAYS' && !new RegExp(`\\$\\{${k}[:}]`).test(used)),
    [],
  );
});

test('auth settings: limits and code lengths Auth would not take as meant are refused', () => {
  for (const ok of ['', '1', '30', '5000']) assert.equal(validateSetting('RATE_LIMIT_VERIFY', ok), null, ok);
  for (const bad of ['0', '-1', '1.5', '30/1h', 'many', '12345678'])
    assert.ok(validateSetting('RATE_LIMIT_VERIFY', bad), bad);
  for (const ok of ['', '6', '10']) assert.equal(validateSetting('MAILER_OTP_LENGTH', ok), null, ok);
  for (const bad of ['5', '11', '0']) assert.ok(validateSetting('MAILER_OTP_LENGTH', bad), bad);
});
