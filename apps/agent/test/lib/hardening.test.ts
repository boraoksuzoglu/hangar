import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capDropList, hardeningArgs } from '../../src/lib/hardening.ts';
import { containerArgs } from '../../src/apps/apps.ts';
import { jobArgs } from '../../src/apps/jobs.ts';

test('app, worker and cron containers drop the extra capabilities', () => {
  assert.deepEqual(capDropList(undefined), ['NET_RAW', 'MKNOD', 'AUDIT_WRITE', 'SETFCAP', 'SETPCAP', 'SYS_CHROOT']);
  assert.deepEqual(capDropList('none'), []);
  assert.deepEqual(capDropList('cap_net_raw, sys_ptrace,bad cap!'), ['NET_RAW', 'SYS_PTRACE']);
  assert.deepEqual(hardeningArgs('NET_RAW'), ['--cap-drop', 'NET_RAW']);

  const app = containerArgs('web', 3, 'hangar-app/web:3', {
    hostPort: 54100,
    containerPort: 3000,
    memory: '512m',
    envFile: '/x/env',
  });
  const job = jobArgs(
    'hangar-job-web-x',
    'web',
    'cron',
    { image: 'hangar-app/web:3', command: 'node x.js', memory: '256m' } as never,
    '/x/env',
  );
  for (const args of [app, job]) {
    for (const c of capDropList(undefined)) assert.ok(args.join(' ').includes(`--cap-drop ${c}`), `${c} dropped`);
    assert.ok(args.includes('no-new-privileges'));
    // Hardening goes before the image (options after the image would be the command).
    assert.ok(args.indexOf('--cap-drop') < args.indexOf(args.find((a) => a.startsWith('hangar-app/'))!));
  }
});
