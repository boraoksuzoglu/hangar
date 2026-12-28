// WireGuard: who may, what the server is asked for, and what is kept.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { newKey } from '../../src/vpn/keys.ts';
import { call, cli } from './harness.ts';
import { admin, member } from './sign-in.ts';
import { dir, vpnAsked } from './state.ts';

const api = (method: string, p: string, body?: unknown, cookie = admin) =>
  call(`/api/vpns${p}`, { method, cookie, body });
const registry = () =>
  ['hangar.db', 'hangar.db-wal']
    .map((f) => path.join(dir, f))
    .filter((f) => fs.existsSync(f))
    .map((f) => fs.readFileSync(f, 'latin1'))
    .join('');

test('vpn: for admins only', async () => {
  assert.equal((await api('GET', '', undefined, member)).status, 403);
  assert.equal((await api('POST', '', {}, member)).status, 403);
  assert.equal((await api('GET', '/1', undefined, member)).status, 403);
});

test('vpn: create, devices, databases, other addresses, remove', async () => {
  assert.equal((await api('POST', '', { range: '8.8.8.0/24' })).json.code, 'VPN_RANGE_INVALID');
  // One that cannot start is not kept.
  const busy = await api('POST', '', { port: 5555 });
  assert.equal(busy.status, 409);
  assert.equal(busy.json.code, 'VPN_PORT_IN_USE');
  assert.deepEqual((await api('GET', '')).json.vpns, []);

  const made = await api('POST', '', { range: '10.70.1.0/24', endpoint: 'vpn.example.com', extraPort: 443 });
  assert.equal(made.status, 201, made.text);
  const V = `/${made.json.id}`;
  assert.equal(vpnAsked.now!.address, '10.70.1.1/24');
  assert.equal(vpnAsked.now!.extraPort, 443);
  assert.equal((await api('POST', '', {})).json.code, 'VPN_EXISTS');

  let v = (await api('GET', V)).json;
  assert.equal(v.state, 'running');
  assert.ok(!('key_enc' in v) && !JSON.stringify(v).includes(vpnAsked.now!.privateKey));
  // Every database of this server, from the end of the range.
  const db = v.targets.find((t: { kind: string; name: string }) => t.kind === 'project' && t.name === 'adminproj');
  assert.ok(db, JSON.stringify(v.targets));
  assert.equal(db.vpnPort, 5432);
  assert.match(db.address, /^10\.70\.1\.2\d\d$/);
  assert.ok(!v.targets.some((t: { template: string }) => t.template === 'umami'));

  // A device: its file once, its private key nowhere.
  const phone = await api('POST', `${V}/devices`, { name: 'Phone', reach: [db.id] });
  assert.equal(phone.status, 201, phone.text);
  assert.equal(phone.json.pending, false);
  const key = /PrivateKey = (\S+)/.exec(phone.json.conf)![1];
  assert.match(phone.json.conf, /Endpoint = vpn\.example\.com:51820/);
  assert.ok(!registry().includes(key));
  assert.ok(!registry().includes(vpnAsked.now!.privateKey), 'the server key is encrypted');
  assert.ok(!registry().includes(vpnAsked.now!.devices[0].presharedKey), 'so is the preshared key');
  assert.deepEqual(vpnAsked.now!.devices[0].targets, [db.id]);
  assert.equal(vpnAsked.now!.devices[0].address, '10.70.1.2');
  // Only what somebody may use is asked for.
  assert.deepEqual(
    vpnAsked.now!.targets.map((t: { id: number }) => t.id),
    [db.id],
  );
  for (const bad of [{ name: '' }, { name: 'x', reach: [9999] }, { name: 'x', reach: 'some' }])
    assert.equal((await api('POST', `${V}/devices`, bad)).status, 400);

  const laptop = await api('POST', `${V}/devices`, { name: 'Laptop', internet: false, reach: 'all' });
  assert.match(laptop.json.conf, /AllowedIPs = 10\.70\.1\.0\/24/);
  assert.equal(vpnAsked.now!.targets.length, v.targets.length);

  // Another container, with an address that is given; 'all' is only the databases.
  const D = `${V}/devices/${laptop.json.id}`;
  const add = (b: object) => api('POST', `${V}/targets`, b);
  assert.equal((await add({ name: 'other-db', port: 27017, address: '10.70.2.9' })).json.code, 'VPN_ADDRESS_INVALID');
  assert.equal((await add({ name: 'other-db', port: 27017, address: '10.70.1.2' })).json.code, 'VPN_ADDRESS_TAKEN');
  assert.equal((await add({ name: '--rm', port: 27017 })).json.code, 'VPN_TARGET_INVALID');
  assert.equal((await add({ name: 'other-db', port: 27017, address: '10.70.1.1' })).status, 201);
  v = (await api('GET', V)).json;
  const other = v.targets.find((t: { name: string }) => t.name === 'other-db');
  assert.equal(other.auto, false);
  assert.ok(!vpnAsked.now!.devices[1].targets.includes(other.id));
  await api('PATCH', D, { reach: [other.id] });
  assert.deepEqual(vpnAsked.now!.devices[1].targets, [other.id]);
  assert.equal((await api('DELETE', `${V}/targets/${db.id}`)).status, 404, 'a database is not removed by hand');
  assert.equal((await api('DELETE', `${V}/targets/${other.id}`)).status, 200);
  assert.deepEqual(vpnAsked.now!.devices[1].targets, []);

  // Counters: added up over restarts of the VPN.
  const pub = vpnAsked.now!.devices[0].publicKey;
  const now = Math.floor(Date.now() / 1000);
  vpnAsked.peers = [{ publicKey: pub, handshake: now, down: 1000, up: 50 }];
  await api('GET', V);
  vpnAsked.peers = [{ publicKey: pub, handshake: now, down: 300, up: 10 }];
  v = (await api('GET', V)).json;
  assert.equal(v.devices[0].down, 1300);
  assert.equal(v.devices[0].up, 60);
  assert.equal(v.devices[0].online, true);
  assert.equal(v.devices[1].online, false);

  // Who used what: one line while it goes on, a new one after a pause; never an unknown address.
  const uses = async () => (await api('GET', `${V}/uses`)).json.uses;
  assert.deepEqual(await uses(), []);
  assert.equal((await api('GET', `${V}/uses`, undefined, member)).status, 403);
  const use = { device: '10.70.1.2', address: db.address, port: 5432 };
  // From before this device was there: another one had its address then.
  vpnAsked.uses = [
    { ...use, ago: 500 },
    { ...use, ago: 0, address: '10.70.1.77' },
  ];
  await api('GET', V);
  assert.deepEqual(await uses(), []);
  vpnAsked.uses = [{ ...use, ago: 0 }];
  await api('GET', V);
  await api('GET', V);
  let used = await uses();
  assert.equal(used.length, 1);
  assert.deepEqual([used[0].device, used[0].kind, used[0].now], ['Phone', 'project', true]);
  assert.equal(used[0].title, db.title);
  const reg = new DatabaseSync(path.join(dir, 'hangar.db'));
  reg.exec('PRAGMA busy_timeout = 5000; UPDATE vpn_uses SET started_at = started_at - 4000, last_at = last_at - 3600');
  await api('GET', V);
  used = await uses();
  assert.deepEqual(
    used.map((u: { now: boolean }) => u.now),
    [true, false],
  );
  reg.exec('UPDATE vpn_uses SET last_at = last_at - 91 * 86400 WHERE id = (SELECT min(id) FROM vpn_uses)');
  reg.close();
  await api('GET', V);
  assert.equal((await uses()).length, 1, 'older than 90 days: gone');
  vpnAsked.uses = [];

  // For the map: how it is, how many are connected; and that it does not run.
  const listed = async () => (await api('GET', '')).json.vpns[0];
  assert.deepEqual([(await listed()).state, (await listed()).online], ['running', 1]);
  vpnAsked.broken = true;
  assert.equal((await api('GET', V)).json.state, 'stopped');
  assert.equal((await listed()).state, 'stopped');
  vpnAsked.broken = false;
  await api('GET', V);
  assert.equal((await listed()).state, 'running');

  // Off: the server does not know it any more. A new key: the old one stops.
  await api('PATCH', D, { enabled: false });
  assert.equal(vpnAsked.now!.devices.length, 1);
  const again = await api('POST', `${V}/devices/${phone.json.id}/renew`);
  assert.notEqual(/PrivateKey = (\S+)/.exec(again.json.conf)![1], key);
  assert.notEqual(vpnAsked.now!.devices[0].publicKey, pub);
  assert.equal(vpnAsked.now!.devices[0].address, '10.70.1.2');

  // A port that is taken: both sides stay as they were.
  assert.equal((await api('PATCH', V, { port: 5555 })).json.code, 'VPN_PORT_IN_USE');
  assert.equal((await api('GET', V)).json.port, 51820);
  assert.equal((await api('PATCH', V, { extraPort: 51820 })).status, 400);
  assert.equal((await api('PATCH', V, { endpoint: 'not a host' })).status, 400);

  assert.equal((await api('DELETE', `${V}/devices/${phone.json.id}`)).status, 200);
  assert.equal((await uses())[0].device, 'Phone', 'a removed device keeps its past');
  assert.equal((await api('DELETE', V)).status, 200);
  assert.equal(vpnAsked.now, null);
  assert.equal((await api('GET', V)).status, 404);
});

test('vpn: taking over a WireGuard that is there already', async () => {
  const s = newKey();
  const d = newKey();
  const conf = `[Interface]\nAddress = 10.8.0.1/24\nListenPort = 51820\nPrivateKey = ${s.privateKey}\nPostUp = iptables -t nat -A POSTROUTING -o eth0 -j MASQUERADE\n\n# Phone\n[Peer]\nPublicKey = ${d.publicKey}\nAllowedIPs = 10.8.0.2/32\n`;
  assert.equal((await cli(['vpn', 'start', 'admin'])).code, 1, 'nothing to start');
  assert.equal((await cli(['vpn', 'import', 'member@example.com'], conf)).code, 1);
  const r = await cli(['vpn', 'import', 'admin', '--published', 'other-db:27017:27018'], conf);
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.out.includes(s.privateKey));
  assert.equal(vpnAsked.now, null, 'not started yet');
  let v = (await api('GET', '')).json.vpns[0];
  assert.equal(v.active, false);
  assert.equal(v.state, 'ready');
  assert.equal((await cli(['vpn', 'start', 'admin'])).code, 0);
  assert.equal(vpnAsked.now!.privateKey, s.privateKey);
  assert.equal(vpnAsked.now!.address, '10.8.0.1/24');
  assert.equal(vpnAsked.now!.devices[0].publicKey, d.publicKey);
  assert.equal(vpnAsked.now!.devices[0].presharedKey, null);
  assert.equal(vpnAsked.now!.devices[0].internet, true);
  const [t] = vpnAsked.now!.targets;
  assert.deepEqual([t.name, t.port, t.address, t.vpnPort], ['other-db', 27017, '10.8.0.1', 27018]);
  assert.deepEqual(vpnAsked.now!.devices[0].targets, [t.id]);
  v = (await api('GET', `/${v.id}`)).json;
  assert.equal(v.devices[0].name, 'Phone');

  // Stopped, and taken back.
  assert.equal((await api('POST', `/${v.id}/stop`)).status, 200);
  assert.equal(vpnAsked.now, null);
  assert.equal((await cli(['vpn', 'forget', 'admin'])).code, 0);
  assert.deepEqual((await api('GET', '')).json.vpns, []);

  const bad = await api('POST', '/import', { conf: conf.replace('10.8.0.2/32', '0.0.0.0/0') });
  assert.equal(bad.json.code, 'VPN_CONF_INVALID');
  assert.deepEqual((await api('GET', '')).json.vpns, []);
});
