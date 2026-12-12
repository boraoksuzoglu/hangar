import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPanelUrl } from './config.ts';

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
