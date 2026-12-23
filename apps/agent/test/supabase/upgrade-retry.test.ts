// An upgrade retried after an attempt that was cut off half-way: the files
// are repaired before anything reads the project through Compose. A stand-in
// docker refuses `compose ps` while Hangar's layer is still the old one (as
// Compose can refuse an inconsistent mix of old and new files) and stops the
// run at `compose config`, after the point this test is about.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'hangar-upgrade-retry-'));
const bin = path.join(home, 'bin');
const calls = path.join(home, 'docker-calls');
const templates = path.resolve(import.meta.dirname, '../../../../templates/supabase');
process.env.HANGAR_HOME = home;
fs.mkdirSync(bin);
fs.writeFileSync(
  path.join(bin, 'docker'),
  `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const layer = fs.readFileSync(path.join(process.cwd(), 'hangar.override.yml'), 'utf8');
const old = layer.startsWith('# the old layer');
fs.appendFileSync(${JSON.stringify(calls)}, args.join(' ') + (old ? ' (old layer)' : '') + '\\n');
if (args.includes('ps')) {
  if (old) { process.stderr.write('service "studio" refers to undefined network'); process.exit(1); }
  process.stdout.write(JSON.stringify({ Service: 'studio', State: 'running', Status: 'Up' }) + '\\n');
  process.exit(0);
}
if (args.includes('config')) { process.stderr.write('stop here'); process.exit(1); }
process.exit(0);
`,
  { mode: 0o755 },
);
process.env.PATH = `${bin}:${process.env.PATH}`;

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('a retried upgrade repairs the files before it reads the project through Compose', async () => {
  const { upgradeProject } = await import('../../src/supabase/upgrade.ts');
  const dir = path.join(home, 'projects', 'demo');
  fs.cpSync(path.join(templates, 'upstream'), dir, { recursive: true });
  fs.copyFileSync(path.join(templates, 'upstream', '.env.example'), path.join(dir, '.env'));
  // The first attempt put the upstream files in place, then was cut off
  // before Hangar's layer: the marker is there, the layer is the old one.
  fs.writeFileSync(path.join(dir, 'hangar.override.yml'), '# the old layer\n');
  fs.mkdirSync(path.join(dir, '.hangar'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.hangar/upgrading'), '{}');

  await assert.rejects(upgradeProject('demo'), /NOT_STARTED: docker compose config --quiet failed: stop here/);
  assert.equal(
    fs.readFileSync(path.join(dir, 'hangar.override.yml'), 'utf8'),
    fs.readFileSync(path.join(templates, 'hangar.override.yml'), 'utf8'),
  );
  const seen = fs.readFileSync(calls, 'utf8').trim().split('\n');
  assert.ok(!seen.some((c) => c.endsWith('(old layer)')), seen.join('\n'));
  assert.match(seen[0], /^compose --profile \* ps /);
  // A retry keeps the snapshot and the marker (the way back is the first attempt's).
  assert.ok(fs.existsSync(path.join(dir, '.hangar/upgrading')));
});

test("a newer compose layer of Hangar's is an update of the project, a changed comment is not", async () => {
  const { stampNewProject, upgradePlan } = await import('../../src/supabase/upgrade.ts');
  const dir = path.join(home, 'projects', 'layer');
  const layer = path.join(dir, 'hangar.override.yml');
  const shipped = fs.readFileSync(path.join(templates, 'hangar.override.yml'), 'utf8');
  fs.cpSync(path.join(templates, 'upstream'), dir, { recursive: true });
  fs.copyFileSync(path.join(templates, 'upstream', '.env.example'), path.join(dir, '.env'));
  fs.writeFileSync(layer, shipped);
  await stampNewProject('layer');
  assert.equal((await upgradePlan('layer')).upToDate, true);
  fs.writeFileSync(layer, `# another comment\n\n${shipped}`);
  assert.equal((await upgradePlan('layer')).upToDate, true);
  fs.writeFileSync(layer, shipped.replace(/^.*GOTRUE_RATE_LIMIT_HEADER.*\n/m, ''));
  const plan = await upgradePlan('layer');
  assert.equal(plan.upToDate, false);
  assert.deepEqual(plan.changes, []);
});
