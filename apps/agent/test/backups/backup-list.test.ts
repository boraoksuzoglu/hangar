// Backup listings of a long history: read line by line (no 2 MB cut), the
// PITR archive left out at the storage, and a broken listing is an error,
// never a shorter list. rclone is a stand-in that prints what a test asks for.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-blist-'));
const bin = path.join(home, 'bin');
process.env.HANGAR_HOME = home;
fs.mkdirSync(bin);
// Prints listing.txt as it is, records its arguments, exits with exit.txt.
fs.writeFileSync(
  path.join(bin, 'rclone'),
  `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(path.join(home, 'args.txt'))}
cat ${JSON.stringify(path.join(home, 'listing.txt'))}
[ -f ${JSON.stringify(path.join(home, 'stderr.txt'))} ] && cat ${JSON.stringify(path.join(home, 'stderr.txt'))} >&2
exit "$(cat ${JSON.stringify(path.join(home, 'exit.txt'))} 2>/dev/null || echo 0)"
`,
  { mode: 0o755 },
);
process.env.PATH = `${bin}:${process.env.PATH}`;
fs.mkdirSync(path.join(home, 'config'));
fs.writeFileSync(
  path.join(home, 'config', 'backup.env'),
  [
    'BACKUP_S3_ENDPOINT=https://s3.example.com',
    'BACKUP_S3_BUCKET=b',
    'BACKUP_S3_ACCESS_KEY_ID=k',
    'BACKUP_S3_SECRET_ACCESS_KEY=s',
    `BACKUP_AGE_RECIPIENT=age1${'q'.repeat(58)}`,
    '',
  ].join('\n'),
);

const B = await import('../../src/backups/backup.ts');
const set = (lines: string[], exit = 0, stderr = '') => {
  fs.writeFileSync(path.join(home, 'listing.txt'), lines.join('\n') + '\n');
  fs.writeFileSync(path.join(home, 'exit.txt'), String(exit));
  if (stderr) fs.writeFileSync(path.join(home, 'stderr.txt'), stderr);
  else fs.rmSync(path.join(home, 'stderr.txt'), { force: true });
  fs.writeFileSync(path.join(home, 'args.txt'), '');
};
const obj = (p: string, size = 10) =>
  JSON.stringify({
    Path: p,
    Name: path.basename(p),
    Size: size,
    MimeType: 'application/octet-stream',
    ModTime: '2026-12-10T00:30:00Z',
    IsDir: false,
  });
// rclone's own layout: one object per line, commas between them.
const rclone = (objs: string[]) => ['[', ...objs.map((o, i) => (i < objs.length - 1 ? `${o},` : o)), ']'];

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('a history far beyond 2 MB of listing is read completely', async () => {
  const objs: string[] = [];
  for (let d = 0; d < 4000; d++) {
    const day = new Date(Date.UTC(2015, 0, 1) + d * 86400_000).toISOString().slice(0, 10);
    for (const f of ['db.dump.age', 'storage.tar.age', 'config.tar.age', 'manifest.json'])
      objs.push(obj(`${day}/003000Z/${f}`));
  }
  set(rclone(objs));
  assert.ok(fs.statSync(path.join(home, 'listing.txt')).size > 2_000_000);
  const { backups } = await B.listBackups('demo');
  assert.equal(backups.length, 4000);
  assert.ok(backups.every((b) => b.complete));
  assert.equal(backups[0].prefix, 'demo/2025-12-13/003000Z');
  // The PITR archive and deeper objects are left out by rclone itself.
  assert.match(fs.readFileSync(path.join(home, 'args.txt'), 'utf8'), /--max-depth 3 --exclude \/pitr\/\*\* hb:b\/demo/);
});

test('a failed or garbled listing is an error, a missing folder is empty', async () => {
  set(rclone([obj('2026-12-10/003000Z/db.dump.age')]).slice(0, 2), 1, 'Failed to lsjson: connection reset');
  await assert.rejects(B.listBackups('demo'), /listing failed: .*connection reset/);
  set(['[', obj('2026-12-10/003000Z/db.dump.age') + ',', '{"Path": "2026-12-10/0030', ']']);
  await assert.rejects(B.listBackups('demo'), /unexpected line/);
  set([], 3, 'directory not found');
  assert.deepEqual(await B.listBackups('demo'), { backups: [] });
  // Older rclone stand-ins print the array on one line: read as well.
  set([`[${obj('2026-12-10/003000Z/manifest.json')}]`]);
  assert.equal((await B.listBackups('demo')).backups.length, 1);
});
