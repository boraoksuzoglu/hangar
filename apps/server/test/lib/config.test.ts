import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPanelUrl, loadServerConfig } from '../../src/lib/config.ts';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ConfigError } from '../../../agent/src/lib/env.ts';
import { SERVER_VARS } from '../../src/lib/config-vars.ts';

test('panel URL: https, or plain http only on this machine or with the explicit opt-in', () => {
  for (const ok of [
    'https://panel.example.com',
    'http://127.0.0.1:54000',
    'http://localhost:54000',
    'http://[::1]:54000',
  ])
    assert.equal(checkPanelUrl(ok, false), null, ok);
  for (const bad of [
    'http://panel.example.com',
    'http://localhost.example.com',
    'http://127.0.0.1.nip.io',
    'http://10.0.0.5:54000',
    'ftp://panel.example.com',
    'panel.example.com',
  ])
    assert.ok(checkPanelUrl(bad, false), bad);
  assert.match(checkPanelUrl('http://panel.example.com', false)!, /HANGAR_ALLOW_INSECURE_PANEL=1/);
  assert.equal(checkPanelUrl('http://panel.example.com', true), null);
  assert.ok(checkPanelUrl('ftp://panel.example.com', true), 'the opt-in is for http only');
});

const problems = (env: Record<string, string>): string[] => {
  try {
    loadServerConfig(env);
    return [];
  } catch (e) {
    assert.ok(e instanceof ConfigError, String(e));
    return e.problems;
  }
};

test('core configuration: the defaults are valid', () => {
  const c = loadServerConfig({});
  assert.equal(c.panelUrl, 'http://127.0.0.1:54000');
  assert.equal(c.proxyMode, 'nginx');
  assert.equal(c.portMin, 54100);
  assert.equal(c.portMax, 54999);
  assert.equal(c.reportTz, 'UTC');
  assert.equal(c.updateChannel, undefined);
  assert.deepEqual(c.dnsServers, ['1.1.1.1', '8.8.8.8']);
  assert.equal(c.statsForce, false);
});

test('core configuration: every invalid variable is listed, by name', () => {
  const p = problems({
    HANGAR_PROXY_MODE: 'apache',
    HANGAR_PORT_RANGE: '80-90',
    HANGAR_PANEL_URL: 'http://panel.example.com',
    HANGAR_REPORT_TZ: 'Mars/Olympus',
    HANGAR_REPORT_HOUR: '25',
    HANGAR_TRUSTED_PROXIES: 'not-an-ip',
    HANGAR_BACKUP_TIME_UTC: '7pm',
    HANGAR_UPDATE_CHANNEL: 'nightly',
    HANGAR_CHECKS_POLL_MS: 'soon',
  }).join('\n');
  for (const re of [
    /HANGAR_PROXY_MODE: must be one of nginx, caddy, none \(got "apache"\)/,
    /HANGAR_PORT_RANGE: must look like 54100-54999/,
    /HANGAR_PANEL_URL: must start with https:\/\//,
    /HANGAR_REPORT_TZ: must be an IANA time zone/,
    /HANGAR_REPORT_HOUR: must be at most 23/,
    /HANGAR_TRUSTED_PROXIES: .*not an IP address/,
    /HANGAR_BACKUP_TIME_UTC: must be a time as HH:MM/,
    /HANGAR_UPDATE_CHANNEL: must be one of stable, main/,
    /HANGAR_CHECKS_POLL_MS: must be a whole number/,
  ])
    assert.match(p, re);
  assert.equal(p.split('\n').length, 9, p);
  // The explicit opt-in allows plain http on another host.
  assert.deepEqual(problems({ HANGAR_PANEL_URL: 'http://panel.example.com', HANGAR_ALLOW_INSECURE_PANEL: '1' }), []);
});

test('every HANGAR_ variable the core reads is declared; hangar.env.example is up to date', () => {
  const src = path.join(import.meta.dirname, '../../src');
  const files = fs.readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
  for (const f of files) {
    const text = fs.readFileSync(path.join(src, f), 'utf8');
    if (f === 'lib/config.ts') continue;
    assert.doesNotMatch(text, /process\.env\.HANGAR_/, `${f} reads HANGAR_* outside lib/config.ts`);
  }
  const names = SERVER_VARS.map((v) => v.name);
  assert.equal(new Set(names).size, names.length);
  execFileSync(process.execPath, [path.join(src, '../../../scripts/gen-env-example.ts'), '--check'], {
    stdio: 'pipe',
  });
});
