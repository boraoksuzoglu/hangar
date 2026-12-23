import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { blankOldLines, trimFolder } from '../../src/system/log-trim.ts';
import { authLogDays, cleanLogs, isOurs } from '../../src/system/log-retention.ts';
import { parseEnv } from '../../src/supabase/project-env.ts';
import { validateSetting } from '../../src/supabase/settings.ts';

const line = (text: string, time: string) => `${JSON.stringify({ log: `${text}\n`, stream: 'stdout', time })}\n`;
const CUT = Date.parse('2026-12-10T00:00:00Z');
const OLD = '2026-12-09T23:59:59.999999999Z';
const NEW = '2026-12-10T00:00:00.000000001Z';

async function withFile(text: string, fn: (file: string) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-logs-'));
  try {
    const file = path.join(dir, 'x.log');
    fs.writeFileSync(file, text);
    await fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('log trim: old lines are gone, newer ones stay where they are, the file keeps its size', async () => {
  // A message may contain something that looks like a time.
  const old = line('from 203.0.113.7 "time":"2030-01-01T00:00:00Z"}', OLD) + line('ü'.repeat(500), OLD);
  const kept = line('new', NEW) + line('late but after a new one', OLD);
  await withFile(old + kept, async (file) => {
    assert.deepEqual(await blankOldLines(file, CUT), { lines: 2, bytes: Buffer.byteLength(old), all: false });
    const now = fs.readFileSync(file);
    assert.equal(now.length, Buffer.byteLength(old + kept));
    assert.equal(now.subarray(0, Buffer.byteLength(old)).toString().trim(), '');
    assert.ok(now.toString().endsWith(`\n${kept}`));
    // Nothing left to do: the file is not written again.
    assert.deepEqual(await blankOldLines(file, CUT), { lines: 0, bytes: 0, all: false });
  });
});

test('log trim: files larger than one read, only old lines, an unfinished last line', async () => {
  const many = line('x'.repeat(1000), OLD).repeat(3000);
  await withFile(many + line('new', NEW), async (file) => {
    assert.equal((await blankOldLines(file, CUT)).lines, 3000);
    assert.equal(fs.readFileSync(file, 'utf8').trim(), line('new', NEW).trim());
  });
  await withFile(many, async (file) => assert.equal((await blankOldLines(file, CUT)).all, true));
  // Docker is writing this one right now.
  await withFile(line('a', OLD) + '{"log":"half', async (file) => {
    const r = await blankOldLines(file, CUT);
    assert.equal(r.all, false);
    assert.ok(fs.readFileSync(file, 'utf8').endsWith('\n{"log":"half'));
  });
  await withFile('not a docker log\n', async (file) => {
    assert.equal((await blankOldLines(file, CUT)).lines, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), 'not a docker log\n');
  });
});

test('log trim: a rotated file with only old lines is removed, other files are not touched', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-logs-'));
  try {
    const dir = path.join(root, 'abc');
    fs.mkdirSync(dir);
    const put = (f: string, t: string) => fs.writeFileSync(path.join(dir, f), t);
    put('abc-json.log', line('a', OLD) + line('b', NEW));
    put('abc-json.log.1', line('c', OLD));
    put('config.v2.json', line('d', OLD));
    const r = await trimFolder(root, CUT);
    assert.equal(r.lines, 2);
    assert.equal(r.files, 2);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['abc-json.log', 'config.v2.json']);
    assert.equal(fs.readFileSync(path.join(dir, 'config.v2.json'), 'utf8'), line('d', OLD));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("log retention: only Hangar's containers, only sensible limits", async () => {
  const c = (project = '', app = '', service = '') => isOurs({ project, app, service });
  assert.ok(c('hangar') && c('hangar-demo') && c('', 'web') && c('x', '', 'redis'));
  assert.ok(!c('other-site') && !c() && !c('my-hangar'));
  for (const bad of [-1, 1.5, '30', 99999]) await assert.rejects(cleanLogs({ days: bad }), /days: 0 to/);
  const days = (v: string) => authLogDays(parseEnv(`HANGAR_AUTH_LOG_DAYS=${v}\n`));
  assert.deepEqual(['', '30', '0', "1'; drop table x", '3650', '9999'].map(days), [0, 30, 0, 0, 3650, 3650]);
  assert.equal(validateSetting('HANGAR_AUTH_LOG_DAYS', '30'), null);
  assert.ok(validateSetting('HANGAR_AUTH_LOG_DAYS', '0') && validateSetting('HANGAR_AUTH_LOG_DAYS', '3651'));
});
