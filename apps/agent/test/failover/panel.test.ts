import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hgpa-'));
process.env.HANGAR_HOME = dir;
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const { coreArgs, protectPanel, registryTooNew } = await import('../../src/failover/panel.ts');

test('a registry of a newer Hangar is not opened by an older one', () => {
  const data = path.join(dir, 'a b');
  fs.mkdirSync(data);
  const d = (deploy: number) => ({ container: 'x', port: 1, workers: [], stopped: false, deploy });
  assert.equal(registryTooNew(d(39), data), null, 'nothing here yet');
  const db = new DatabaseSync(path.join(data, 'hangar.db'));
  db.exec('CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version VALUES (40)');
  db.close();
  assert.match(registryTooNew(d(39), data)!, /older version/);
  assert.equal(registryTooNew(d(40), data), null);
  assert.equal(registryTooNew(d(41), data), null);
  assert.deepEqual(fs.readdirSync(data), ['hangar.db'], 'nothing is left beside it');
});

test('the copy is the same container as the one of the main server', () => {
  const compose = fs.readFileSync(path.join(import.meta.dirname, '../../../../compose/docker-compose.yml'), 'utf8');
  const core = compose.slice(compose.indexOf('\n  core:'), compose.indexOf('\n  agent:'));
  const args = coreArgs('sha256:x');
  const after = (flag: string) => args.filter((_, i) => args[i - 1] === flag);
  assert.deepEqual(after('--restart'), ['no']);
  assert.equal(args.at(-1), 'sha256:x');
  for (const [flag, name] of [
    ['--user', 'user'],
    ['--memory', 'mem_limit'],
    ['--network', 'network_mode'],
  ])
    assert.match(core, new RegExp(`${name}: ["']?${after(flag)[0]}["']?\n`), name);
  for (const target of ['/data', '/run/hangar']) {
    assert.ok(after('-v').some((v) => v.endsWith(`:${target}`)));
    assert.match(core, new RegExp(`:${target}`));
  }
  assert.ok(!args.includes('/var/run/docker.sock:/var/run/docker.sock'));
});

test('only with a token of the core', async () => {
  await assert.rejects(protectPanel({ port: 4000, token: 'x' }), /invalid token/);
  await assert.rejects(protectPanel({ port: 80, token: `hgn_${'a'.repeat(43)}` }), /invalid port/);
});
