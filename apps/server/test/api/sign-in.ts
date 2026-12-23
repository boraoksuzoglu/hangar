// First set-up, signing in, 2-step login, invites and rate limits.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { call, cookieOf, totp, cookiesOf } from './harness.ts';
import { dir } from './state.ts';

export let admin = '';

export let member = '';

test('first-run setup', async () => {
  assert.equal((await call('/api/state')).json.needsSetup, true);
  const token = fs.readFileSync(path.join(dir, 'setup-url.txt'), 'utf8').trim().split('#token=')[1];
  assert.equal(
    (
      await call('/api/setup', {
        method: 'POST',
        body: { token: 'wrong', email: 'a@example.com', password: '0123456789' },
      })
    ).status,
    403,
  );
  assert.equal(
    (await call('/api/setup', { method: 'POST', body: { token, email: 'a@example.com', password: 'short' } })).status,
    400,
  );
  const ok = await call('/api/setup', {
    method: 'POST',
    body: { token, email: 'admin@example.com', password: 'admin-password-1' },
  });
  assert.equal(ok.status, 200);
  assert.match(ok.setCookie, /^__Host-hangar_session=/);
  assert.match(ok.setCookie, /; Secure/);
  assert.match(ok.setCookie, /; HttpOnly/);
  admin = cookieOf(ok.setCookie);
  assert.equal(fs.existsSync(path.join(dir, 'setup-url.txt')), false, 'setup link must be removed');
  assert.equal(
    (await call('/api/setup', { method: 'POST', body: { token, email: 'b@example.com', password: '0123456789' } }))
      .status,
    409,
  );
});

let recovery: string[] = [];

test('2-step login: admin must enrol, TOTP, recovery codes, trusted IP', async () => {
  // HSTS on every panel response (the panel URL is https); none on a project domain.
  const st0 = await call('/api/state');
  assert.equal(st0.headers.get('strict-transport-security'), 'max-age=31536000');
  assert.equal(st0.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(
    (await call('/__hangar/studio-auth', { host: 'demo.example.com' })).headers.get('strict-transport-security'),
    null,
  );
  const blocked = await call('/api/projects', { cookie: admin });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.code, 'TWO_FACTOR_SETUP_REQUIRED');
  assert.equal((await call('/api/state', { cookie: admin })).json.twoFactor.setupRequired, true);
  // The archive upload (registered before the session middleware) has the same gate.
  const upload = await call('/api/apps/anything/source/archive', { method: 'PUT', cookie: admin, body: 'x' });
  assert.equal(upload.status, 403);
  assert.equal(upload.json.code, 'TWO_FACTOR_SETUP_REQUIRED');

  const start = (await call('/api/me/2fa/totp/start', { method: 'POST', cookie: admin })).json;
  assert.match(start.otpauthUrl, /^otpauth:\/\/totp\/Hangar%3Aadmin%40example\.com\?secret=[A-Z2-7]+&issuer=Hangar/);
  assert.equal(
    (await call('/api/me/2fa/totp/confirm', { method: 'POST', cookie: admin, body: { code: '000000' } })).status,
    400,
  );
  const code = totp(start.secret);
  const conf = await call('/api/me/2fa/totp/confirm', { method: 'POST', cookie: admin, body: { code } });
  assert.equal(conf.status, 200, conf.text);
  recovery = conf.json.recoveryCodes;
  assert.equal(recovery.length, 10);
  assert.equal((await call('/api/projects', { cookie: admin })).status, 200);

  // Password alone is not enough any more.
  await call('/api/logout', { method: 'POST', cookie: admin });
  const login = await call('/api/login', {
    method: 'POST',
    body: { email: 'admin@example.com', password: 'admin-password-1' },
  });
  assert.equal(login.json.needs2fa, true);
  assert.equal(login.json.methods.totp, true);
  const pending = cookiesOf(login.setCookie)['__Host-hangar_2fa'];
  assert.ok(pending, 'pending cookie');
  assert.equal(cookiesOf(login.setCookie)['__Host-hangar_session'], undefined, 'no session before the second step');
  assert.equal(
    (await call('/api/login/2fa', { method: 'POST', cookie: pending, body: { method: 'totp', code: '123456' } }))
      .status,
    401,
  );
  // The code used during enrolment cannot be used again (that code: 30 seconds later there is a new one, which may).
  assert.equal(
    (await call('/api/login/2fa', { method: 'POST', cookie: pending, body: { method: 'totp', code } })).status,
    401,
  );
  const ok = await call('/api/login/2fa', {
    method: 'POST',
    cookie: pending,
    body: { method: 'recovery', code: recovery[0] },
  });
  assert.equal(ok.status, 200, ok.text);
  admin = cookiesOf(ok.setCookie)['__Host-hangar_session'];
  assert.ok(admin);
  // A recovery code works once.
  const again = await call('/api/login', {
    method: 'POST',
    body: { email: 'admin@example.com', password: 'admin-password-1' },
  });
  const pending2 = cookiesOf(again.setCookie)['__Host-hangar_2fa'];
  assert.equal(
    (
      await call('/api/login/2fa', {
        method: 'POST',
        cookie: pending2,
        body: { method: 'recovery', code: recovery[0] },
      })
    ).status,
    401,
  );
  assert.equal((await call('/api/me/security', { cookie: admin })).json.methods.recovery, 9);

  // Trusted IP: password is enough from there.
  assert.equal(
    (await call('/api/security', { method: 'PUT', cookie: admin, body: { trustedIps: ['10.0.0.0/8'] } })).status,
    400,
    'too wide',
  );
  assert.equal(
    (await call('/api/security', { method: 'PUT', cookie: admin, body: { trustedIps: ['203.0.113.7'] } })).status,
    200,
  );
  const home = await call('/api/login', {
    method: 'POST',
    ip: '203.0.113.7',
    body: { email: 'admin@example.com', password: 'admin-password-1' },
  });
  assert.equal(home.json.ok, true);
  assert.ok(cookiesOf(home.setCookie)['__Host-hangar_session']);
  const away = await call('/api/login', {
    method: 'POST',
    ip: '198.51.100.9',
    body: { email: 'admin@example.com', password: 'admin-password-1' },
  });
  assert.equal(away.json.needs2fa, true);
  // nginx mode, peer on loopback (the live setup): X-Real-IP is the client; without it, the socket address.
  assert.equal((await call('/api/security', { cookie: admin, ip: '203.0.113.7' })).json.yourIp, '203.0.113.7');
  assert.equal((await call('/api/security', { cookie: admin })).json.yourIp, '127.0.0.1');
  await call('/api/security', { method: 'PUT', cookie: admin, body: { trustedIps: [] } });

  // Passkey options carry the panel's host as the relying party.
  const po = (await call('/api/me/passkeys/options', { method: 'POST', cookie: admin })).json;
  assert.equal(po.options.rp.id, 'panel.example.com');
  assert.equal(po.options.attestation, 'none');
});

test('other hosts cannot reach the API', async () => {
  assert.equal((await call('/api/state', { host: 'evil.example.com' })).status, 404);
});

test('csrf protection', async () => {
  assert.equal((await call('/api/logout', { method: 'POST', cookie: admin, noCsrf: true })).status, 403);
});

test('invite a member and accept', async () => {
  const inv = await call('/api/users/invite', { method: 'POST', cookie: admin, body: { email: 'member@example.com' } });
  assert.equal(inv.status, 200);
  const token = inv.json.url.split('#token=')[1];
  assert.equal((await call(`/api/invites/${token}`)).json.email, 'member@example.com');
  const acc = await call('/api/invites/accept', { method: 'POST', body: { token, password: 'member-password-1' } });
  assert.equal(acc.status, 200);
  member = cookieOf(acc.setCookie);
  assert.equal(
    (await call('/api/invites/accept', { method: 'POST', body: { token, password: 'member-password-1' } })).status,
    400,
    'invite is single-use',
  );
  assert.equal((await call('/api/users', { cookie: member })).status, 403, 'members are not admins');
});

test('login rate limit', async () => {
  for (let i = 0; i < 5; i++)
    assert.equal(
      (await call('/api/login', { method: 'POST', body: { email: 'member@example.com', password: 'nope-nope-nope' } }))
        .status,
      401,
    );
  assert.equal(
    (await call('/api/login', { method: 'POST', body: { email: 'member@example.com', password: 'member-password-1' } }))
      .status,
    429,
  );
});
