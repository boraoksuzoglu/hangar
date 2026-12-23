// install.sh's panel-address check, run with /bin/sh: its helper functions
// (everything above "1. checks") are loaded without running the installer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkPanelUrl } from '../src/lib/config.ts';

const script = fs.readFileSync(path.resolve(import.meta.dirname, '../../../install.sh'), 'utf8');
const helpers = script.slice(0, script.indexOf('# ---------- 1. checks'));

function check(url: string, env: Record<string, string> = {}) {
  const r = spawnSync('sh', ['-c', `${helpers}\ncheck_panel_url "$1"`, 'sh', url], {
    env: { PATH: process.env.PATH, HANGAR_HOME: '/opt/hangar', ...env },
    encoding: 'utf8',
  });
  return { ok: r.status === 0, err: r.stderr };
}

test('install.sh accepts real https panel addresses, and plain http only for this machine', () => {
  for (const url of [
    'https://hangar.ci.test',
    'https://panel.my-company.io',
    'https://HANGAR.My-Company.io/',
    'https://hangar.internal:8443',
    'http://localhost:54000',
    'http://127.0.0.1',
    'http://[::1]:54000',
  ]) {
    assert.ok(check(url).ok, url);
    // The core accepts every address the installer saves.
    assert.equal(checkPanelUrl(url, false), null, url);
  }
  assert.ok(!check('http://hangar.my-company.io').ok);
  assert.ok(check('http://hangar.my-company.io', { HANGAR_ALLOW_INSECURE_PANEL: '1' }).ok);
});

test('install.sh refuses documentation placeholders for the panel address', () => {
  for (const url of [
    'https://panel.example.com',
    'https://hangar.example.com',
    'https://EXAMPLE.org',
    'https://x.example.net:8443',
    'https://hangar.example',
    'https://panel.invalid',
  ]) {
    const r = check(url);
    assert.ok(!r.ok, url);
    assert.match(r.err, /placeholder/, url);
  }
  // Only the reserved names: a real domain that merely contains "example" is fine.
  assert.ok(check('https://example.company.io').ok);
  assert.ok(check('https://myexample.com').ok);
});

test('install.sh refuses addresses the panel cannot be served from', () => {
  for (const url of [
    '',
    'hangar.my-company.io',
    'ftp://hangar.my-company.io',
    'https://',
    'https://hangar.my-company.io/panel',
    'https://hangar.my-company.io?x=1',
    'https://hangar my-company.io',
    "https://hangar.my-company.io'",
    'https://-bad.my-company.io',
  ]) {
    assert.ok(!check(url).ok, JSON.stringify(url));
  }
});
