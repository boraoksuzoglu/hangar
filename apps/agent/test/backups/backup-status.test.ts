// Are backups set up? Settings that are there but incomplete, or a missing
// or malformed encryption key, are "invalid", never "not set up": the last
// backup before a delete or an upgrade must not be skipped because of them.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-backupstatus-'));
process.env.HANGAR_HOME = home;
delete process.env.HANGAR_BACKUP_AGE_RECIPIENT;
fs.mkdirSync(path.join(home, 'config'));
const file = path.join(home, 'config', 'backup.env');
const KEY = `age1${'q'.repeat(58)}`;
const FULL = [
  'BACKUP_S3_ENDPOINT=https://s3.example.com',
  'BACKUP_S3_BUCKET=b',
  'BACKUP_S3_ACCESS_KEY_ID=k',
  'BACKUP_S3_SECRET_ACCESS_KEY=s',
];

const { backupStatus } = await import('../../src/backups/backup.ts');

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('backup status: unconfigured, configured, or invalid with what is wrong', () => {
  fs.rmSync(file, { force: true });
  assert.equal(backupStatus().state, 'unconfigured');
  fs.writeFileSync(file, '# nothing yet\n');
  assert.equal(backupStatus().state, 'unconfigured');

  fs.writeFileSync(file, [...FULL, `BACKUP_AGE_RECIPIENT=${KEY}`, ''].join('\n'));
  assert.deepEqual(
    { state: backupStatus().state, configured: backupStatus().configured },
    { state: 'configured', configured: true },
  );

  // Incomplete storage settings.
  fs.writeFileSync(file, [...FULL.slice(0, 3), `BACKUP_AGE_RECIPIENT=${KEY}`, ''].join('\n'));
  let st = backupStatus();
  assert.equal(st.state, 'invalid');
  assert.equal(st.configured, false);
  assert.match(st.problem!, /BACKUP_S3_SECRET_ACCESS_KEY not set/);

  // A malformed or missing key.
  fs.writeFileSync(file, [...FULL, 'BACKUP_AGE_RECIPIENT=age1short', ''].join('\n'));
  st = backupStatus();
  assert.equal(st.state, 'invalid');
  assert.match(st.problem!, /encryption key/);
  fs.writeFileSync(file, [...FULL, ''].join('\n'));
  assert.equal(backupStatus().state, 'invalid');
});

test('backup status: a settings file with values but no storage settings is invalid, not "never set up"', () => {
  // Damaged or truncated: something is set, none of the storage settings.
  for (const text of [`BACKUP_AGE_RECIPIENT=${KEY}\n`, 'BACKUP_S3_REGION=auto\n', 'SOMETHING_ELSE=1\n']) {
    fs.writeFileSync(file, text);
    const st = backupStatus();
    assert.equal(st.state, 'invalid', text);
    assert.equal(st.configured, false);
    assert.match(st.problem!, /storage settings are incomplete/);
  }
  // Nothing set in it: as if there were none.
  for (const text of ['', '\n', '# nothing yet\n', 'BACKUP_S3_BUCKET=\n']) {
    fs.writeFileSync(file, text);
    assert.equal(backupStatus().state, 'unconfigured', JSON.stringify(text));
  }
});
