// What a start of another build does to the last update check.

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-maintenance-'));
const [OLD, NOW] = ['a'.repeat(40), 'b'.repeat(40)];
process.env.HANGAR_DATA = dir;
process.env.HANGAR_PROXY_MODE = 'caddy';
process.env.HANGAR_PANEL_URL = 'https://panel.example.com';
process.env.HANGAR_BUILD_VERSION = '0.8.5';
process.env.HANGAR_BUILD_COMMIT = NOW;
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const { kvGet, kvSet } = await import('../../src/lib/db.ts');
const { hangarInfo, lastUpdate, recordRunningBuild } = await import('../../src/system/maintenance.ts');

test('an update forgets the check made for the build before; a plain restart keeps it', () => {
  const check = JSON.stringify({
    channel: 'stable',
    current: { version: '0.8.2', commit: OLD },
    available: { version: '0.8.3', commit: 'c'.repeat(40), tag: 'v0.8.3' },
    behind: [],
    checkedAt: '2026-12-23T06:07:42.880Z',
  });
  kvSet('running_build', JSON.stringify({ version: '0.8.2', commit: OLD }));
  kvSet('update_check', check);
  kvSet('update_check_day', '2026-12-23');
  assert.equal(hangarInfo().available?.version, '0.8.3');

  recordRunningBuild();
  assert.equal(hangarInfo().available, null);
  assert.equal(kvGet('update_check_day') ?? null, null, 'the next tick checks again');
  assert.equal(lastUpdate()?.from.version, '0.8.2');

  kvSet('update_check', check);
  kvSet('update_check_day', '2026-12-23');
  recordRunningBuild();
  assert.equal(hangarInfo().available?.version, '0.8.3');
  assert.equal(kvGet('update_check_day'), '2026-12-23');
});
