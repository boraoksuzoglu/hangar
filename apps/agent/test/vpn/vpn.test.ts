// WireGuard: what the core may ask for, and the rules made from it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseVpn } from '../../src/vpn/config.ts';
import { forgetUses, nftRules, parseDump, parseUses, useRules, wgConf } from '../../src/vpn/rules.ts';
import { inRange, networkOf } from '../../src/vpn/types.ts';
import { vpnArgs } from '../../src/vpn/vpn.ts';

const key = (c: string) => `${c.repeat(42)}A=`;
const target = { id: 7, kind: 'project', name: 'demo', port: null, address: '10.70.1.254', vpnPort: 5432 };
const device = {
  publicKey: key('b'),
  presharedKey: key('c'),
  address: '10.70.1.2',
  address6: 'fd00:1::2',
  internet: true,
  targets: [7],
};
const wish = {
  privateKey: key('a'),
  port: 51820,
  extraPort: 443,
  address: '10.70.1.1/24',
  address6: 'fd00:1::1',
  mtu: 1420,
  devices: [device],
  targets: [target],
};

test('ranges', () => {
  assert.equal(networkOf('10.70.1.1/24'), '10.70.1.0/24');
  assert.equal(networkOf('10.70.1.77/28'), '10.70.1.64/28');
  assert.ok(inRange('10.70.1.200', '10.70.1.1/24'));
  assert.ok(!inRange('10.70.2.1', '10.70.1.1/24'));
});

test('what the core asks for is checked to the letter', () => {
  assert.deepEqual(parseVpn(wish), wish);
  const no = (change: object, why: RegExp) => assert.throws(() => parseVpn({ ...wish, ...change }), why);
  no({ privateKey: `${key('a')}\nPostUp = id` }, /server key/);
  no({ port: 0 }, /port/);
  no({ extraPort: 51820 }, /extra port/);
  no({ address: '10.70.1.1' }, /address/);
  no({ address: '10.70.1.1/8' }, /address/);
  no({ address6: 'fd00::1%eth0' }, /IPv6/);
  no({ mtu: 9000 }, /MTU/);
  no({ devices: [{ ...device, publicKey: 'x' }] }, /device key/);
  no({ devices: [device, { ...device, address: '10.70.1.3' }] }, /device key/);
  no({ devices: [device, { ...device, publicKey: key('d') }] }, /taken/);
  no({ devices: [{ ...device, address: '10.70.1.1' }] }, /taken/);
  no({ devices: [{ ...device, address: '10.70.1.254' }] }, /taken/);
  no({ devices: [{ ...device, address: '192.0.2.1' }] }, /device address/);
  no({ devices: [{ ...device, targets: [8] }] }, /device targets/);
  no({ targets: [{ ...target, name: 'demo; drop' }] }, /target name/);
  no({ targets: [{ ...target, kind: 'other' }] }, /target/);
  no({ targets: [{ ...target, kind: 'container', name: 'web' }] }, /target port/);
  no({ targets: [target, { ...target, id: 8 }] }, /twice/);
});

test('WireGuard gets the keys and addresses, nothing else', () => {
  assert.equal(
    wgConf(parseVpn(wish)),
    `[Interface]
PrivateKey = ${key('a')}
ListenPort = 51820

[Peer]
PublicKey = ${key('b')}
PresharedKey = ${key('c')}
AllowedIPs = 10.70.1.2/32, fd00:1::2/128
`,
  );
});

test('rules: a device reaches what it may, and only while it is there', () => {
  const c = { ...parseVpn(wish), gateway: '172.18.0.1', targets: [{ ...target, host: 'x', port: 5432 }] };
  const up = nftRules(c, new Map([[7, '172.20.0.5']]));
  assert.match(up, /ip daddr 10\.70\.1\.254 tcp dport 5432 dnat ip to 172\.20\.0\.5:5432/);
  assert.match(up, /elements = \{ 10\.70\.1\.2 \. 172\.20\.0\.5 \. 5432 \}/);
  assert.match(up, /set internet \{\n {4}type ipv4_addr\n {4}elements = \{ 10\.70\.1\.2 \}/);
  // Checked before the internet: a private address is never "the internet".
  assert.ok(up.indexOf('172.16.0.0/12') < up.indexOf('ip saddr @internet accept'));
  const gone = nftRules(c, new Map());
  assert.doesNotMatch(gone, /dnat|172\.20/);
  const none = nftRules(
    { ...c, devices: [{ ...c.devices[0], internet: false, targets: [] }] },
    new Map([[7, '172.20.0.5']]),
  );
  assert.doesNotMatch(none, /elements/);
});

test('what the kernel says: no keys but the public ones', () => {
  const dump = `${key('a')}\t${key('z')}\t51820\toff\n${key('b')}\t${key('c')}\t192.0.2.9:4000\t10.70.1.2/32\t1700000000\t10\t20\toff\n`;
  assert.deepEqual(parseDump(dump), [{ publicKey: key('b'), handshake: 1700000000, down: 20, up: 10 }]);
  assert.deepEqual(parseDump(''), []);
});

test('who used what: only what was led to a target, never a decision about a packet', () => {
  assert.match(useRules(), /iifname "wg0" ct status dnat update @used/);
  assert.match(useRules(), /policy accept/);
  assert.doesNotMatch(useRules(), /drop|reject|delete table/);
  // The rules are replaced often; the record is in another table and stays.
  assert.doesNotMatch(nftRules({ ...parseVpn(wish), targets: [] }, new Map()), /hangar_use/);
  assert.match(forgetUses, /^flush set inet hangar_use used$/m);
  const elem = { elem: { val: { concat: ['10.70.1.2', '10.70.1.254', 5432] }, expires: 570 } };
  const said = { nftables: [{ metainfo: {} }, { set: { name: 'used', elem: [elem, { elem: {} }] } }] };
  assert.deepEqual(parseUses(JSON.stringify(said)), [
    { device: '10.70.1.2', address: '10.70.1.254', port: 5432, ago: 30 },
  ]);
  assert.deepEqual(parseUses(JSON.stringify({ nftables: [{ set: { name: 'used' } }] })), []);
  assert.deepEqual(parseUses('no table'), []);
});

test('the container: its own network and one right', () => {
  const args = vpnArgs({ port: 51820, extraPort: 443 }, 'img', 'spec', false);
  const after = (flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
  assert.deepEqual(after('-p'), ['51820:51820/udp', '443:51820/udp']);
  assert.deepEqual(after('--cap-drop'), ['ALL']);
  assert.deepEqual(after('--cap-add'), ['NET_ADMIN']);
  assert.deepEqual(after('--network'), ['0-hangar-vpn']);
  assert.ok(args.includes('--read-only') && !args.includes('--privileged'));
  assert.ok(!args.some((a) => a.includes('docker.sock')));
});
