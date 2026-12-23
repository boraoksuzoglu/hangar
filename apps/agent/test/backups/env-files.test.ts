import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-envfiles-'));
process.env.HANGAR_HOME = home;
const E = await import('../../src/backups/env-files.ts');

const write = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
  fs.writeFileSync(path.join(home, rel), text, { mode: 0o600 });
};
const mode = (p: string) => fs.statSync(p).mode & 0o777;

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('readEnvFiles returns only the named slugs that have a file', async () => {
  write('apps/web/env', 'A=1\n');
  write('apps/other/env', 'SECRET=nope\n');
  write('services/maindb/.env', 'POSTGRES_PASSWORD=pw\n');
  const r = await E.readEnvFiles({ apps: ['web', 'gone'], services: ['maindb'] });
  assert.deepEqual(r, { apps: { web: 'A=1\n' }, services: { maindb: 'POSTGRES_PASSWORD=pw\n' } });
  assert.deepEqual(await E.readEnvFiles({}), { apps: {}, services: {} });
  await assert.rejects(E.readEnvFiles({ apps: ['../etc'] }), /invalid slug/);
  await assert.rejects(E.readEnvFiles({ services: 'db' }), /list of slugs/);
});

test('writeServerEnvTree lays out servers/<name>/ privately and tar can take both roots', async () => {
  const servers = E.validateServers([{ name: 'node-2', apps: { far: 'X=1\n' }, services: { farsvc: 'PW=2\n' } }]);
  await assert.rejects(async () => E.validateServers([{ name: '../x', apps: {} }]), /server name/);
  assert.throws(() => E.validateServers([{ name: 'a', apps: { far: 'x\0y' } }]), /invalid content for far/);
  let tmpDir = '';
  await E.withPrivateDir(async (dir) => {
    tmpDir = dir;
    assert.equal(mode(dir), 0o700);
    const rel = await E.writeServerEnvTree(dir, servers);
    assert.deepEqual(rel, ['servers/node-2/apps/far/env', 'servers/node-2/services/farsvc/.env']);
    assert.equal(mode(path.join(dir, rel[0])), 0o600);
    assert.equal(fs.readFileSync(path.join(dir, rel[1]), 'utf8'), 'PW=2\n');
    // The same tar call backupHangar makes: files from $HANGAR_HOME, then the temp dir.
    const out = path.join(home, 'out.tar');
    const t = spawnSync('tar', ['-C', home, '-cf', out, 'apps/web/env', '-C', dir, ...rel]);
    assert.equal(t.status, 0, String(t.stderr));
    const list = spawnSync('tar', ['-tf', out]).stdout.toString().trim().split('\n');
    assert.deepEqual(list, ['apps/web/env', ...rel]);
    fs.rmSync(out);
  });
  assert.equal(fs.existsSync(tmpDir), false, 'temp dir removed');
});

test('kept env files: listed, put back without overwriting, forgotten', async () => {
  write('restore/servers/node-2/apps/far/env', 'X=1\n');
  write('restore/servers/node-2/apps/web/env', 'A=old\n');
  write('restore/servers/node-2/services/farsvc/.env', 'PW=2\n');
  write('restore/servers/node-2/services/maindb/.env', 'POSTGRES_PASSWORD=old\n');
  const kept = await E.keptServerEnv();
  assert.deepEqual(kept, {
    apps: { far: 'X=1\n', web: 'A=old\n' },
    services: { maindb: 'POSTGRES_PASSWORD=old\n', farsvc: 'PW=2\n' },
  });

  // web and maindb exist here: kept as they are. far is written, farsvc staged for createService.
  const r = await E.putBackEnvFiles(kept);
  assert.deepEqual(r, { apps: { far: 'written', web: 'present' }, services: { maindb: 'present', farsvc: 'staged' } });
  assert.equal(fs.readFileSync(path.join(home, 'apps/web/env'), 'utf8'), 'A=1\n');
  assert.equal(fs.readFileSync(path.join(home, 'apps/far/env'), 'utf8'), 'X=1\n');
  assert.equal(mode(path.join(home, 'apps/far/env')), 0o600);
  assert.equal(fs.readFileSync(path.join(home, 'services/maindb/.env'), 'utf8'), 'POSTGRES_PASSWORD=pw\n');
  assert.equal(fs.existsSync(path.join(home, 'services/farsvc')), false);
  assert.equal(fs.readFileSync(path.join(home, 'restore/hangar/services/farsvc/.env'), 'utf8'), 'PW=2\n');

  assert.deepEqual(await E.forgetServerEnv({ apps: ['far'], services: ['farsvc'] }), { removed: 2 });
  assert.deepEqual(await E.keptServerEnv(), {
    apps: { web: 'A=old\n' },
    services: { maindb: 'POSTGRES_PASSWORD=old\n' },
  });
  await E.forgetServerEnv({ apps: ['web'], services: ['maindb'] });
  assert.equal(fs.existsSync(E.keptDir()), false, 'nothing left to keep');
  assert.deepEqual(await E.keptServerEnv(), { apps: {}, services: {} });
});
