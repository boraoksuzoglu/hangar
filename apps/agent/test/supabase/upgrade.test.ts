import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cmpVersion, composeImages, isManagedPath, notesBetween, templateVersion } from '../../src/supabase/upgrade.ts';

test('composeImages reads service images from the shipped compose file', () => {
  const text = fs.readFileSync(
    path.resolve(import.meta.dirname, '../../../../templates/supabase/upstream/docker-compose.yml'),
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
    fs.readFileSync(path.resolve(import.meta.dirname, '../../../../templates/supabase/upstream/upgrades.json'), 'utf8'),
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

test('an upgrade retried after a cut-off copy installs the rest and keeps the first snapshot', async () => {
  const { installFiles } = await import('../../src/supabase/upgrade.ts');
  const upstream = path.resolve(import.meta.dirname, '../../../../templates/supabase/upstream');
  const dir = fs.mkdtempSync(path.join(fs.realpathSync((await import('node:os')).tmpdir()), 'hangar-upgrade-'));
  try {
    fs.cpSync(upstream, dir, { recursive: true });
    fs.copyFileSync(path.join(upstream, '.env.example'), path.join(dir, '.env'));
    const compose = path.join(dir, 'docker-compose.yml');
    const shipped = fs.readFileSync(path.join(upstream, 'docker-compose.yml'), 'utf8');
    // The project runs an older generation of one file.
    fs.writeFileSync(compose, '# the old generation\n');
    const first = await installFiles(dir, true);
    assert.match(first.join(' '), /1 Supabase files replaced/);
    assert.equal(fs.readFileSync(compose, 'utf8'), shipped);
    const old = path.join(dir, '.hangar/previous/files/docker-compose.yml');
    assert.equal(fs.readFileSync(old, 'utf8'), '# the old generation\n');
    assert.ok(fs.existsSync(path.join(dir, '.hangar/upgrading')));

    // The agent died half-way through the copy: one file is old again, one is missing.
    fs.writeFileSync(compose, '# half written\n');
    fs.rmSync(path.join(dir, 'volumes/db/roles.sql'));
    const retry = await installFiles(dir, false);
    assert.match(retry.join(' '), /2 Supabase files from the interrupted attempt replaced again/);
    assert.equal(fs.readFileSync(compose, 'utf8'), shipped);
    assert.ok(fs.existsSync(path.join(dir, 'volumes/db/roles.sql')));
    // The way back still holds the files from before the first attempt.
    assert.equal(fs.readFileSync(old, 'utf8'), '# the old generation\n');
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => f.endsWith('.hangar-new')),
      [],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an upgrade cut off after the upstream files still completes Hangar's layer and the new settings", async () => {
  const { installFiles } = await import('../../src/supabase/upgrade.ts');
  const templates = path.resolve(import.meta.dirname, '../../../../templates/supabase');
  const upstream = path.join(templates, 'upstream');
  const dir = fs.mkdtempSync(path.join(fs.realpathSync((await import('node:os')).tmpdir()), 'hangar-upgrade-'));
  try {
    fs.cpSync(upstream, dir, { recursive: true });
    const example = fs.readFileSync(path.join(upstream, '.env.example'), 'utf8');
    fs.writeFileSync(path.join(dir, '.env'), example);
    fs.writeFileSync(path.join(dir, 'hangar.override.yml'), '# the old layer\n');
    await installFiles(dir, true);
    const shipped = fs.readFileSync(path.join(templates, 'hangar.override.yml'), 'utf8');
    assert.equal(fs.readFileSync(path.join(dir, 'hangar.override.yml'), 'utf8'), shipped);
    // Cut off after the last upstream file: the old layer, and a new key
    // (here: one the project does not have yet) not written.
    fs.writeFileSync(path.join(dir, 'hangar.override.yml'), '# the old layer\n');
    const key = /^([A-Z_]+)=/m.exec(example)![1];
    fs.writeFileSync(path.join(dir, '.env'), example.replace(new RegExp(`^${key}=.*\\n`, 'm'), ''));
    const retry = await installFiles(dir, false);
    assert.match(retry.join(' '), /compose layer from the interrupted attempt replaced again/);
    assert.match(retry.join(' '), new RegExp(`new settings: .*${key}`));
    assert.equal(fs.readFileSync(path.join(dir, 'hangar.override.yml'), 'utf8'), shipped);
    assert.match(fs.readFileSync(path.join(dir, '.env'), 'utf8'), new RegExp(`^${key}=`, 'm'));
    assert.equal((fs.statSync(path.join(dir, '.env')).mode & 0o777).toString(8), '600');
    assert.ok(!fs.existsSync(path.join(dir, '.env.hangar-new')));
    // Something that cannot be put in place: an error, so nothing starts.
    fs.rmSync(path.join(dir, 'hangar.override.yml'));
    fs.mkdirSync(path.join(dir, 'hangar.override.yml'));
    await assert.rejects(installFiles(dir, false), /EISDIR|could not be put in place/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
