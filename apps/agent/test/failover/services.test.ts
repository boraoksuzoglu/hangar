// What failover adds to the compose files of a service, and what the guard
// knows it as. The copying is in test/failover/data.test.ts and
// test/failover/files.test.ts; the whole of it with real servers in tests/ci.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hgfs-'));
process.env.HANGAR_HOME = HOME;
process.env.HANGAR_AGENT_TOKEN = 'zz-test-token-0000000000000000';
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const { overrideFile, planOf } = await import('../../src/failover/services.ts');
const { isServiceCopy, serviceProtected, store } = await import('../../src/failover/local.ts');

const env = (template: string, slug = 'blog') =>
  `HANGAR_SLUG=${slug}\nHANGAR_TEMPLATE=${template}\nHANGAR_PORT=20100\nPOSTGRES_USER=app\nPOSTGRES_DB=app\n`;
const templates = path.join(import.meta.dirname, '../../../../templates/services');

test('every supported template: its parts are what its compose file says', () => {
  for (const id of ['postgres', 'redis', 'mariadb', 'wordpress', 'umami', 'uptime-kuma']) {
    const p = planOf('blog', env(id));
    const compose = fs.readFileSync(path.join(templates, id, 'compose.yml'), 'utf8');
    const block = (service: string) =>
      new RegExp(`^  ${service}:\n((?:    .*\n|\n)+)`, 'm').exec(compose)?.[1] ?? assert.fail(`${id}: ${service}`);
    const named = (service: string) =>
      block(service).includes('container_name:') ? 'hangar-svc-blog' : `hangar_svc_blog-${service}-1`;
    if (p.db) {
      assert.equal(p.db.container, named(p.db.service));
      assert.ok(block(p.db.service).includes(`:${p.db.dataDir}\n`), `${id}: ${p.db.dataDir}`);
      assert.equal(p.db.kind ?? 'postgres', /image: (postgres|redis|mariadb)/.exec(block(p.db.service))?.[1]);
    }
    if (p.web) assert.equal(p.web.container, named(p.web.service));
    // Nothing is left out: every service and every volume of the template.
    const services = compose.slice(0, compose.indexOf('\nvolumes:')).match(/^ {2}[a-z-]+:$/gm)!;
    assert.equal(services.length, Number(!!p.db) + Number(!!p.web), id);
    const volumes = compose
      .slice(compose.indexOf('\nvolumes:'), compose.indexOf('\nnetworks:'))
      .match(/^ {2}[a-z]+:$/gm)!;
    assert.equal(volumes.length, Number(!!p.db) + (p.web?.volumes.length ?? 0), id);
  }
  for (const id of ['plausible', 'mongodb', 'constructor', ''])
    assert.throws(() => planOf('blog', env(id)), /cannot be copied/);
  assert.throws(() => planOf('blog', env('redis', 'other')), /cannot be copied/);
});

test('the override: started by nobody but the guard, the same images, the way to the other server', () => {
  const digest = `mariadb@sha256:${'a'.repeat(64)}`;
  const text = overrideFile(planOf('blog', env('wordpress')), { db: digest, wordpress: null });
  assert.equal(text.match(/restart: "no"/g)?.length, 2);
  assert.ok(text.includes(`    image: ${digest}\n`));
  assert.ok(text.includes(`failover/pg/svc-blog:/hangar-failover"`));
  assert.ok(text.includes('./hangar-failover.cnf:/etc/mysql/conf.d/hangar-failover.cnf:ro'));
  assert.ok(!overrideFile(planOf('blog', env('umami')), {}).includes('.cnf'));
  assert.ok(!overrideFile(planOf('blog', env('uptime-kuma')), {}).includes('volumes'));
});

test('what is here: the service itself, or a copy of the one on the other server', () => {
  assert.equal(serviceProtected('blog'), false);
  assert.equal(isServiceCopy('blog'), false);
  const folders = [{ id: 'data', path: '/x' }];
  store.saveDesired('svc.blog', { container: 'c', port: 1, workers: [], stopped: false, deploy: 0, folders });
  assert.equal(serviceProtected('blog'), true);
  assert.equal(isServiceCopy('blog'), true);
  store.saveFiles('svc.blog@data', { epoch: 0, at: 0, owned: true });
  assert.equal(isServiceCopy('blog'), false);
  store.removeDesired('svc.blog');
  assert.equal(store.files('svc.blog@data'), null);
  store.saveDatabase('svc-blog', { pg: planOf('blog', env('mariadb')).db! });
  assert.equal(isServiceCopy('blog'), true);
  store.saveMode('svc-blog', 'primary');
  assert.equal(isServiceCopy('blog'), false);
});
