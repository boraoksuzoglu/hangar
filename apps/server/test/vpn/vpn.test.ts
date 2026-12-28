// WireGuard's keys, addresses and files.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceConf, parseServerConf } from '../../src/vpn/conf.ts';
import { KEY_RE, newKey, newPresharedKey, publicKeyOf } from '../../src/vpn/keys.ts';
import { address6For, freeAddress, parseRange, randomRange, randomRange6 } from '../../src/vpn/ranges.ts';

test('keys: as wg makes them', () => {
  const k = newKey();
  assert.match(k.privateKey, KEY_RE);
  assert.match(k.publicKey, KEY_RE);
  assert.equal(publicKeyOf(k.privateKey), k.publicKey);
  assert.match(newPresharedKey(), KEY_RE);
  // What `wg pubkey` answers for this one.
  assert.equal(
    publicKeyOf(
      Buffer.from('77076d0a7318a57d3c16c17251b26645df4c2f92ebc0992ac177fba51db92c2a', 'hex').toString('base64'),
    ),
    '+KlTWi0v9gXo4UTVT071xiMTogVduyH93T/ZwpnrAV0=',
  );
});

test('ranges: private ones only, the first address is the server', () => {
  assert.equal(parseRange('10.70.1.0/24'), '10.70.1.1/24');
  assert.equal(parseRange('10.8.0.5/24'), '10.8.0.5/24');
  assert.equal(parseRange('192.168.9.0/28'), '192.168.9.1/28');
  for (const bad of ['8.8.8.0/24', '10.0.0.0/8', '10.70.1.0/30', '10.70.1.255/24', 'x', '10.70.1.1/2 4', ''])
    assert.equal(parseRange(bad), null, bad);
  assert.equal(parseRange(randomRange())?.endsWith('.1/24'), true);
  assert.match(randomRange6(), /^fd[0-9a-f]{2}(:[0-9a-f]{4}){3}::1$/);
});

test('addresses: devices from the start, targets from the end, none twice', () => {
  const s = '10.70.1.1/29';
  assert.equal(freeAddress(s, [], 'start'), '10.70.1.2');
  assert.equal(freeAddress(s, ['10.70.1.2'], 'start'), '10.70.1.3');
  assert.equal(freeAddress(s, [], 'end'), '10.70.1.6');
  const all = ['10.70.1.2', '10.70.1.3', '10.70.1.4', '10.70.1.5', '10.70.1.6'];
  assert.equal(freeAddress(s, all, 'start'), null);
  assert.equal(address6For('fd00:1:2:3::1', '10.70.1.1/24', '10.70.1.18'), 'fd00:1:2:3::12');
  assert.equal(address6For(null, s, '10.70.1.2'), null);
});

const A = newKey();
const P = newKey();
const Q = newKey();
const psk = newPresharedKey();

test("a device's file", () => {
  const o = {
    privateKey: P.privateKey,
    address: '10.70.1.2',
    address6: 'fd00:1:2:3::2',
    presharedKey: psk,
    serverKey: A.publicKey,
    endpoint: '203.0.113.7',
    port: 51820,
    range: '10.70.1.1/24',
    internet: true,
    dns: '1.1.1.1',
    mtu: 1420,
  };
  const all = deviceConf(o);
  assert.match(all, /^Address = 10\.70\.1\.2\/32, fd00:1:2:3::2\/128$/m);
  assert.match(all, /^AllowedIPs = 0\.0\.0\.0\/0, ::\/0$/m);
  assert.match(all, /^DNS = 1\.1\.1\.1$/m);
  assert.match(all, /^Endpoint = 203\.0\.113\.7:51820$/m);
  const some = deviceConf({ ...o, internet: false, endpoint: '2001:db8::7' });
  assert.match(some, /^AllowedIPs = 10\.70\.1\.0\/24$/m);
  assert.doesNotMatch(some, /DNS/);
  assert.match(some, /^Endpoint = \[2001:db8::7\]:51820$/m);
});

const conf = `
[Interface]
Address = 10.8.0.1/24, fd42::1/64
SaveConfig = false
ListenPort = 51820
PrivateKey = ${A.privateKey}
PostUp = iptables -t nat -A POSTROUTING -o eth0 -j MASQUERADE; iptables -t nat -A PREROUTING -p udp --dport 443 -j REDIRECT --to-ports 51820
PostDown = iptables -t nat -D POSTROUTING -o eth0 -j MASQUERADE

# Phone
[Peer]
PublicKey = ${P.publicKey}
PresharedKey = ${psk}
AllowedIPs = 10.8.0.2/32, fd42::2/128

[Peer]
# Laptop at home
#AllowedIPs = 10.8.0.9/32
PublicKey = ${Q.publicKey}
AllowedIPs = 10.8.0.3/32 # its own
`;

test("reading a server's file", () => {
  const r = parseServerConf(conf);
  assert.equal(r.privateKey, A.privateKey);
  assert.equal(r.address, '10.8.0.1/24');
  assert.equal(r.port, 51820);
  assert.equal(r.extraPort, 443);
  assert.equal(r.internet, true);
  assert.deepEqual(r.left, ['SaveConfig', 'PostUp', 'PostDown']);
  assert.deepEqual(r.devices, [
    { name: 'Phone', publicKey: P.publicKey, presharedKey: psk, address: '10.8.0.2' },
    { name: 'Laptop at home', publicKey: Q.publicKey, presharedKey: null, address: '10.8.0.3' },
  ]);
  assert.equal(parseServerConf(conf.replace(/^Post.*$/gm, '')).internet, false);
  // A note about something else is not a name.
  assert.equal(parseServerConf(conf.replace('# Phone\n', '# DNS is optional\n\n')).devices[0].name, 'Device 1');
});

test('a file that cannot be taken over: says why, never a key', () => {
  const cases: [string, RegExp][] = [
    [conf.replace(A.privateKey, 'short'), /PrivateKey/],
    [conf.replace('10.8.0.1/24', '203.0.113.1/24'), /private IPv4/],
    [conf.replace('10.8.0.3/32', '10.8.0.2/32'), /\[Peer\] 2/],
    [conf.replace('10.8.0.3/32', '10.8.0.3/32, 192.168.1.0/24'), /another network/],
    [conf.replace(Q.publicKey, P.publicKey), /\[Peer\] 2/],
    [conf.replace('ListenPort = 51820', ''), /ListenPort/],
    ['hello', /Setting = value/],
  ];
  for (const [text, why] of cases)
    assert.throws(
      () => parseServerConf(text),
      (e: { code: string; params: { detail: string } }) => {
        assert.equal(e.code, 'VPN_CONF_INVALID');
        assert.match(e.params.detail, why);
        for (const k of [A.privateKey, P.publicKey, psk]) assert.ok(!e.params.detail.includes(k));
        return true;
      },
    );
});
