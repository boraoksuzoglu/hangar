// every(): no overlapping runs, errors logged and kept, the job goes on.

import test from 'node:test';
import assert from 'node:assert/strict';
import { every, jobHealth } from '../../src/lib/schedule.ts';
import { configureLog } from '../../../agent/src/lib/log.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('a slow run is never overlapped; ticks during it are skipped', async () => {
  let active = 0;
  let maxActive = 0;
  let runs = 0;
  const job = every('test.slow', 10, async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await sleep(60);
    active--;
    runs++;
  });
  // Not a fixed time: on a busy machine timers fire late.
  const started = Date.now();
  while (runs < 3 && Date.now() - started < 10_000) await sleep(5);
  job.stop();
  assert.equal(maxActive, 1);
  assert.equal(runs, 3);
  assert.ok(Date.now() - started >= 170, 'one after the other');
});

test('a failing run is logged and remembered; the next run still happens', async () => {
  configureLog({ level: 'error' });
  let n = 0;
  const job = every('test.flaky', 1000, () => {
    n++;
    if (n === 1) throw new Error('boom');
  });
  await job.runNow();
  let h = jobHealth().find((j) => j.name === 'test.flaky')!;
  assert.equal(h.lastError, 'boom');
  assert.equal(h.runs, 1);
  await job.runNow();
  h = jobHealth().find((j) => j.name === 'test.flaky')!;
  assert.equal(h.lastError, null);
  assert.equal(h.runs, 2);
  job.stop();
  assert.equal(
    jobHealth().some((j) => j.name === 'test.flaky'),
    false,
  );
  configureLog({ level: 'info' });
});

test('firstAfter runs once early', async () => {
  let runs = 0;
  const job = every('test.first', 10_000, () => void runs++, { firstAfter: 5 });
  await sleep(40);
  job.stop();
  assert.equal(runs, 1);
});
