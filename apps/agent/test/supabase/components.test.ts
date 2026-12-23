import { test } from 'node:test';
import assert from 'node:assert/strict';
import { componentEnv, componentsOf, upgradeComponentEnv, DEFAULT_COMPONENTS } from '../../src/supabase/projects.ts';
import { parseEnv } from '../../src/supabase/project-env.ts';

test('components: env for a choice, imgproxy needs storage, other profiles kept', () => {
  const env = parseEnv('COMPOSE_PROFILES=functions,realtime\n');
  const e = componentEnv(env, { ...DEFAULT_COMPONENTS, storage: false, imgproxy: true });
  assert.equal(e.COMPOSE_PROFILES, 'functions,auth,rest');
  assert.equal(e.HANGAR_IMGPROXY_ENABLED, 'false');
  assert.deepEqual(componentsOf(parseEnv(`COMPOSE_PROFILES=${e.COMPOSE_PROFILES}`)), {
    auth: true,
    rest: true,
    storage: false,
    imgproxy: false,
    realtime: false,
  });
});

test('components: older projects keep what they had', () => {
  // Before any of this: everything but imgproxy.
  const v0 = upgradeComponentEnv('A=1\n')!;
  assert.deepEqual(componentsOf(parseEnv(v0)), {
    auth: true,
    rest: true,
    storage: true,
    imgproxy: false,
    realtime: true,
  });
  assert.match(v0, /HANGAR_FEATURES=2/);
  // Realtime made optional (v1): keep its choice; functions stay.
  const v1 = upgradeComponentEnv('COMPOSE_PROFILES=functions\nHANGAR_FEATURES=1\nHANGAR_IMGPROXY_ENABLED=true\n')!;
  assert.deepEqual(componentsOf(parseEnv(v1)), {
    auth: true,
    rest: true,
    storage: true,
    imgproxy: true,
    realtime: false,
  });
  assert.match(v1, /COMPOSE_PROFILES=functions,/);
  // Current: untouched.
  assert.equal(upgradeComponentEnv('COMPOSE_PROFILES=auth\nHANGAR_FEATURES=2\n'), null);
});
