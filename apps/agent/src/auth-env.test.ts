// Every Auth setting the panel can save has to reach the Auth container: a
// key in .env that no compose file passes on looks saved and does nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { WRITABLE_KEYS } from './settings.ts';

test('auth settings: every writable key is passed on by a compose file', () => {
  const dir = new URL('../../../templates/supabase/', import.meta.url);
  const used = ['upstream/docker-compose.yml', 'hangar.override.yml']
    .map((f) => fs.readFileSync(new URL(f, dir), 'utf8'))
    .join('\n')
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');
  assert.deepEqual(
    [...WRITABLE_KEYS].filter((k) => !new RegExp(`\\$\\{${k}[:}]`).test(used)),
    [],
  );
});
