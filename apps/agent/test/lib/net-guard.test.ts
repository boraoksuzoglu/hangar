import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  BlockedUrlError,
  checkUrl,
  guardedFetch,
  isBlockedIp,
  parseAllow,
  resolveChecked,
} from '../../src/lib/net-guard.ts';

const fakeDns = (map: Record<string, string[]>) => async (host: string) => {
  const list = map[host];
  if (!list) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  return list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};

test('blocked IPs: v4 and v6 private, local and special ranges', () => {
  for (const ip of [
    '127.0.0.1',
    '127.255.255.254',
    '0.0.0.0',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '100.100.100.200',
    '198.18.0.1',
    '192.0.0.8',
    '192.0.2.1',
    '224.0.0.1',
    '239.255.255.250',
    '255.255.255.255',
    '240.0.0.1',
    '::',
    '::1',
    '[::1]',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '[::ffff:7f00:1]',
    '::ffff:a9fe:a9fe',
    '::ffff:8.8.8.8',
    '::127.0.0.1',
    '::7f00:1',
    '64:ff9b::7f00:1',
    '64:ff9b::808:808',
    '64:ff9b:1::1',
    '2002:7f00:1::1',
    '2001:0:4136:e378::1',
    '2001:db8::1',
    'fc00::1',
    'fd00::1',
    'fd00:ec2::254',
    'fe80::1',
    'fe80::1%eth0',
    'febf::1',
    'fec0::1',
    'ff02::1',
    '100::1',
    'not-an-ip',
    '',
  ])
    assert.equal(isBlockedIp(ip), true, ip);
  for (const ip of [
    '8.8.8.8',
    '1.1.1.1',
    '93.184.216.34',
    '172.32.0.1',
    '100.128.0.1',
    '192.169.0.1',
    '2606:4700:4700::1111',
    '2a00:1450:4001::200e',
    '2001:4860::8888',
  ])
    assert.equal(isBlockedIp(ip), false, ip);
});

test('checkUrl: odd spellings of local addresses are normalised and refused', () => {
  for (const u of [
    'http://127.0.0.1/',
    'http://0x7f.1/',
    'http://0x7f000001/',
    'http://2130706433/',
    'http://0177.0.0.1/',
    'http://127.1/',
    'http://0/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[::ffff:a9fe:a9fe]/latest/meta-data',
    'http://169.254.169.254/latest/meta-data',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'http://[::]/',
    'http://[64:ff9b::7f00:1]/',
    'http://localhost:3000/',
    'http://api.localhost/',
    'http://printer.local/',
    'http://metadata.google.internal/',
    'http://intranet/',
    'http://LOCALHOST./',
  ])
    assert.throws(() => checkUrl(u), BlockedUrlError, u);
  assert.throws(() => checkUrl('ftp://example.com/'), /http\(s\)/);
  assert.throws(() => checkUrl('file:///etc/passwd'), /http\(s\)/);
  assert.throws(() => checkUrl('gopher://example.com:70/'), /http\(s\)/);
  assert.throws(() => checkUrl('https://example.com:22/'), /port 22/);
  assert.throws(() => checkUrl('http://example.com:25/'), /port 25/);
  assert.throws(() => checkUrl('https://user:pw@example.com/'), /password/);
  assert.throws(() => checkUrl('nonsense'), /invalid/);
  assert.equal(checkUrl('https://example.com:8443/x').port, '8443');
  assert.equal(checkUrl('http://example.com/').host, 'example.com');
  // Notifications: https unless the host is allowed.
  assert.throws(() => checkUrl('http://example.com/', { requireHttps: true }), /https/);
  assert.equal(
    checkUrl('http://127.0.0.1:9000/hook', { requireHttps: true, allow: parseAllow('127.0.0.1') }).port,
    '9000',
  );
  assert.equal(checkUrl('http://10.0.0.1/', { allow: parseAllow('true') }).hostname, '10.0.0.1');
  assert.throws(() => checkUrl('https://10.0.0.1/', { allow: parseAllow('127.0.0.1, n8n.local') }));
});

test('resolveChecked: a public name that resolves to a private address is refused', async () => {
  const lookup = fakeDns({
    'rebind.example': ['93.184.216.34', '127.0.0.1'],
    'meta.example': ['169.254.169.254'],
    'ula.example': ['fd12:3456::1'],
    'mapped.example': ['::ffff:10.0.0.1'],
    'ok.example': ['93.184.216.34', '2606:4700::1'],
  });
  for (const h of ['rebind.example', 'meta.example', 'ula.example', 'mapped.example'])
    await assert.rejects(
      resolveChecked(new URL(`https://${h}/`), { lookup }),
      (e: Error) => e instanceof BlockedUrlError && /private/.test(e.message),
      h,
    );
  await assert.rejects(resolveChecked(new URL('https://nowhere.example/'), { lookup }), /does not resolve/);
  assert.deepEqual(
    (await resolveChecked(new URL('https://ok.example/'), { lookup })).map((a) => a.address),
    ['93.184.216.34', '2606:4700::1'],
  );
  // The operator's opt-in (HANGAR_NOTIFY_ALLOW_PRIVATE) lets a named host through.
  assert.equal(
    (await resolveChecked(new URL('https://meta.example/'), { lookup, allow: parseAllow('meta.example') }))[0].address,
    '169.254.169.254',
  );
});

test('guardedFetch: connects only to the checked address, re-checks redirects', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/redirect-local') {
      res.writeHead(302, { location: 'http://127.0.0.1:1/secret' });
      return res.end();
    }
    if (req.url === '/redirect-same') {
      res.writeHead(302, { location: '/hello' });
      return res.end();
    }
    if (req.url === '/big') return res.end('x'.repeat(100_000));
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/plain', 'x-test': 'yes' });
      res.end(`${req.method} ${req.url} host=${req.headers.host} body=${body}`);
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as AddressInfo).port;
  try {
    // Loopback is refused by default…
    await assert.rejects(guardedFetch(`http://127.0.0.1:${port}/hello`), BlockedUrlError);
    // …also behind a name.
    await assert.rejects(
      guardedFetch(`http://evil.example:${port}/hello`, {}, { lookup: fakeDns({ 'evil.example': ['127.0.0.1'] }) }),
      BlockedUrlError,
    );
    // Pinning: the name never resolves in real DNS; the request reaches the
    // server only because it connects to the address the check returned.
    const allow = parseAllow('pinned.test');
    const lookup = fakeDns({ 'pinned.test': ['127.0.0.1'] });
    const { res, url } = await guardedFetch(
      `http://pinned.test:${port}/hello`,
      { method: 'POST', body: 'hi' },
      { allow, lookup },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-test'), 'yes');
    assert.equal(await res.text(), `POST /hello host=pinned.test:${port} body=hi`);
    assert.equal(url, `http://pinned.test:${port}/hello`);
    // Redirects: not followed unless asked; followed ones are checked again.
    assert.equal(
      (await guardedFetch(`http://pinned.test:${port}/redirect-same`, {}, { allow, lookup })).res.status,
      302,
    );
    const r2 = await guardedFetch(`http://pinned.test:${port}/redirect-same`, { maxRedirects: 3 }, { allow, lookup });
    assert.equal(await r2.res.text(), `GET /hello host=pinned.test:${port} body=`);
    await assert.rejects(
      guardedFetch(`http://pinned.test:${port}/redirect-local`, { maxRedirects: 3 }, { allow, lookup }),
      BlockedUrlError,
    );
    // HEAD and a size cap.
    assert.equal(
      (await guardedFetch(`http://pinned.test:${port}/hello`, { method: 'HEAD' }, { allow, lookup })).res.status,
      200,
    );
    const big = await guardedFetch(`http://pinned.test:${port}/big`, { maxBytes: 1000 }, { allow, lookup });
    assert.equal(big.truncated, true);
    assert.ok((await big.res.text()).length <= 1000 + 65536);
    // Network errors look like fetch's.
    await assert.rejects(
      guardedFetch('http://pinned.test:1/', {}, { allow, lookup }),
      (e: Error) => e instanceof TypeError && !!(e as Error & { cause?: unknown }).cause,
    );
  } finally {
    srv.close();
  }
});
