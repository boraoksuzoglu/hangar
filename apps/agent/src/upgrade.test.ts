import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cmpVersion, composeImages, isManagedPath, notesBetween, templateVersion } from './upgrade.ts';

test('composeImages reads service images from the shipped compose file', () => {
  const text = fs.readFileSync(
    path.resolve(import.meta.dirname, '../../../templates/supabase/upstream/docker-compose.yml'),
    'utf8',
  );
  const images = composeImages(text);
  assert.match(images.db, /^supabase\/postgres:\d+\./);
  assert.match(images.auth, /^supabase\/gotrue:/);
  assert.match(images.studio, /^supabase\/studio:/);
  assert.ok(!('volumes' in images));
});

test('composeImages ignores non-service blocks', () => {
  const images = composeImages(
    `name: x\nservices:\n  a:\n    image: "foo:1"\n  b:\n    build: .\nvolumes:\n  c:\n    image: nope\n`,
  );
  assert.deepEqual(images, { a: 'foo:1' });
});

test("upgrade never touches data or the user's functions", () => {
  for (const p of [
    'volumes/db/data/PG_VERSION',
    'volumes/storage/stub/x',
    'volumes/snippets/a.sql',
    'volumes/functions/hello/index.ts',
    '.env.example',
  ])
    assert.equal(isManagedPath(p), false, p);
  for (const p of [
    'docker-compose.yml',
    'volumes/api/envoy/envoy.yaml',
    'volumes/db/roles.sql',
    'volumes/functions/main/index.ts',
  ])
    assert.equal(isManagedPath(p), true, p);
});

test('templateVersion reads supabase-versions.yaml', async () => {
  const v = await templateVersion();
  assert.match(v.commit, /^[0-9a-f]{40}$/);
  assert.match(v.version ?? '', /^\d+\.\d+\.\d+$/);
  assert.match(v.date, /^\d{4}-\d{2}-\d{2}$/);
});

test('versions compare numerically', () => {
  assert.ok(cmpVersion('0.8.10', '0.8.9') > 0);
  assert.ok(cmpVersion('0.8.3', '0.8.3') === 0);
  assert.ok(cmpVersion('0.7.2', '0.8.0') < 0);
});

test('upgrade notes between two releases come from the shipped upgrades.json', () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, '../../../templates/supabase/upstream/upgrades.json'), 'utf8'),
  );
  const notes = notesBetween(manifest, '0.8.3', '0.8.6');
  assert.deepEqual(
    notes.map((n) => n.version),
    ['0.8.4', '0.8.5', '0.8.6'],
  );
  assert.ok(notes.every((n) => n.requires.length > 0));
  assert.equal(notesBetween(manifest, '0.8.6', '0.8.6').length, 0);
  assert.ok(notesBetween(manifest, null, '0.8.6').some((n) => n.version === '0.6.0' && n.breaking));
});
