import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpusArgs, parseCpus } from '../../src/lib/cpus.ts';
import { containerArgs, validateDeploy } from '../../src/apps/apps.ts';
import { jobArgs } from '../../src/apps/jobs.ts';
import { parseDf } from '../../src/system/disk.ts';

test('CPU limits: cores 0.1-64, at most two decimals; empty = none', () => {
  assert.equal(parseCpus(undefined), undefined);
  assert.equal(parseCpus(null), undefined);
  assert.equal(parseCpus(''), undefined);
  assert.equal(parseCpus(0.5), '0.5');
  assert.equal(parseCpus('2'), '2');
  assert.equal(parseCpus('1.25'), '1.25');
  assert.equal(parseCpus('02'), '2');
  for (const bad of [0, '0', 0.05, '0.05', 65, '100', '1.234', '-1', '1e1', ' 1; rm -rf /', 'x', '1,5', true, {}])
    assert.throws(() => parseCpus(bad), /cpus/, String(bad));
  assert.deepEqual(cpusArgs(undefined), []);
  assert.deepEqual(cpusArgs('1.5'), ['--cpus', '1.5']);
});

test('app containers: --cpus only when set, next to the memory limit', () => {
  const base = { hostPort: 54321, containerPort: 3000, memory: '512m', envFile: '/x/run.env' };
  const without = containerArgs('web', 7, 'hangar-app/web:7', base);
  assert.ok(!without.includes('--cpus'));
  assert.deepEqual(without.slice(without.indexOf('--memory'), without.indexOf('--memory') + 4), [
    '--memory',
    '512m',
    '--pids-limit',
    '512',
  ]);
  const withCpu = containerArgs('web', 7, 'hangar-app/web:7', { ...base, cpus: 0.5 }, ['-v', '/a:/b:ro']);
  assert.deepEqual(withCpu.slice(withCpu.indexOf('--memory'), withCpu.indexOf('--memory') + 6), [
    '--memory',
    '512m',
    '--cpus',
    '0.5',
    '--pids-limit',
    '512',
  ]);
  assert.ok(withCpu.includes('no-new-privileges'));
  assert.equal(withCpu.at(-1), 'hangar-app/web:7');
  assert.throws(() => containerArgs('web', 7, 'hangar-app/web:7', { ...base, cpus: '1 --privileged' }), /cpus/);
  // The deploy request is checked before anything runs.
  const deploy = { deployId: 1, repoUrl: 'https://github.com/a/b', branch: 'main', hostPort: 54321 };
  assert.doesNotThrow(() => validateDeploy({ ...deploy, cpus: 2 }));
  assert.doesNotThrow(() => validateDeploy(deploy));
  assert.throws(() => validateDeploy({ ...deploy, cpus: 128 }), /cpus/);
});

test('jobs and workers: the app CPU limit', () => {
  const i = { image: 'hangar-app/web:7', memory: '256m', command: 'npm run x' };
  const a = jobArgs('hangar-job-web-x', 'web', 'cron', i, '/env');
  assert.ok(!a.includes('--cpus'));
  const b = jobArgs(
    'hangar-wrk-web-q',
    'web',
    'worker',
    { ...i, cpus: '1', restart: 'unless-stopped', spec: 'abc' },
    '/env',
  );
  assert.deepEqual(b.slice(b.indexOf('--memory'), b.indexOf('--memory') + 4), ['--memory', '256m', '--cpus', '1']);
  assert.deepEqual(b.slice(-4), ['sh', 'hangar-app/web:7', '-c', 'npm run x']);
  assert.throws(() => jobArgs('n', 'web', 'cron', { ...i, cpus: 'lots' }, '/env'), /cpus/);
});

test('disk use per resource from docker system df -v', () => {
  const df = JSON.stringify({
    Images: [
      { Repository: 'hangar-app/web', Tag: '7', Size: '210MB', SharedSize: '180MB', UniqueSize: '30.5MB' },
      { Repository: 'hangar-app/web', Tag: '6', Size: '205MB', SharedSize: '180MB', UniqueSize: '25MB' },
      { Repository: 'postgres', Tag: '17-alpine', Size: '280MB', UniqueSize: '280MB' },
    ],
    Volumes: [
      {
        Name: 'hangar_svc_cache_data',
        Labels: 'com.docker.compose.project=hangar_svc_cache,com.docker.compose.volume=data',
        Size: '1.5GB',
      },
      {
        Name: 'hangar_svc_stats_event-data',
        Labels: { 'com.docker.compose.project': 'hangar_svc_stats' },
        Size: '2kB',
      },
      { Name: 'hangar-demo_db-config', Labels: 'com.docker.compose.project=hangar-demo', Size: '4.096kB' },
      { Name: 'other', Labels: 'com.docker.compose.project=other-stack', Size: '9GB' },
      { Name: 'anon', Labels: '', Size: '1MB' },
    ],
  });
  assert.deepEqual(parseDf(df), {
    'service:cache': 1.5e9,
    'service:stats': 2000,
    'project:demo': 4096,
    'app:web': 55.5e6,
  });
  assert.deepEqual(parseDf('not json'), {});
});
