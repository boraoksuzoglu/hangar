import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientIp, parseTrustedProxies } from '../../src/lib/client-ip.ts';

const hdr = (h: Record<string, string>) => (n: string) => h[n];

test('X-Real-IP is believed only from the managed proxy on loopback', () => {
  const nginx = { proxyMode: 'nginx', trusted: null };
  const caddy = { proxyMode: 'caddy', trusted: null };
  const none = { proxyMode: 'none', trusted: null };
  const spoof = hdr({ 'x-real-ip': '203.0.113.9', 'x-forwarded-for': '198.51.100.1' });
  // The live setup: nginx (behind Cloudflare, realip) on the same machine.
  assert.equal(clientIp('127.0.0.1', spoof, nginx), '203.0.113.9');
  assert.equal(clientIp('::ffff:127.0.0.1', spoof, nginx), '203.0.113.9');
  assert.equal(clientIp('::1', spoof, caddy), '203.0.113.9');
  assert.equal(
    clientIp('2001:db8::5', hdr({ 'x-real-ip': '2001:db8::5' }), nginx),
    '2001:db8::5',
    'not loopback: socket address',
  );
  // No header from the proxy: the peer.
  assert.equal(clientIp('127.0.0.1', hdr({}), nginx), '127.0.0.1');
  assert.equal(clientIp('127.0.0.1', hdr({ 'x-real-ip': 'garbage' }), nginx), '127.0.0.1');
  // Core reachable directly (HANGAR_CORE_HOST not loopback): headers ignored.
  assert.equal(clientIp('198.51.100.20', spoof, nginx), '198.51.100.20');
  assert.equal(clientIp('::ffff:198.51.100.20', spoof, nginx), '198.51.100.20');
  // Proxy mode none: never the headers, even from loopback.
  assert.equal(clientIp('127.0.0.1', spoof, none), '127.0.0.1');
  assert.equal(clientIp('198.51.100.20', spoof, none), '198.51.100.20');
  // No socket (in-process requests).
  assert.equal(clientIp(undefined, spoof, nginx), 'local');
});

test('HANGAR_TRUSTED_PROXIES: X-Forwarded-For from listed proxies only', () => {
  const t = { proxyMode: 'none', trusted: parseTrustedProxies('10.0.0.0/8, 192.168.1.2') };
  // From a listed proxy: the right-most address that is not a listed proxy.
  assert.equal(clientIp('10.0.0.3', hdr({ 'x-forwarded-for': '1.2.3.4, 198.51.100.7, 10.0.0.9' }), t), '198.51.100.7');
  assert.equal(clientIp('192.168.1.2', hdr({ 'x-forwarded-for': '198.51.100.7' }), t), '198.51.100.7');
  // Only X-Real-IP from a listed proxy.
  assert.equal(clientIp('10.0.0.3', hdr({ 'x-real-ip': '198.51.100.8' }), t), '198.51.100.8');
  // Not listed: the socket address, whatever the headers say.
  assert.equal(
    clientIp('198.51.100.20', hdr({ 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '1.2.3.4' }), t),
    '198.51.100.20',
  );
  assert.equal(clientIp('127.0.0.1', hdr({ 'x-forwarded-for': '1.2.3.4' }), t), '127.0.0.1');
  // With nginx mode the managed proxy on loopback still counts as well.
  assert.equal(clientIp('127.0.0.1', hdr({ 'x-real-ip': '203.0.113.9' }), { ...t, proxyMode: 'nginx' }), '203.0.113.9');
  assert.equal(parseTrustedProxies(''), null);
  assert.equal(parseTrustedProxies(' , '), null);
  assert.throws(() => parseTrustedProxies('proxy.lan'), /HANGAR_TRUSTED_PROXIES/);
  assert.throws(() => parseTrustedProxies('10.0.0.0/33'), /HANGAR_TRUSTED_PROXIES/);
  assert.ok(parseTrustedProxies('::1, fd00::/8'));
});
