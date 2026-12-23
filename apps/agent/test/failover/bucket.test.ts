import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { signed } from '../../src/lib/s3-sign.ts';
import { bucketRecords, conditionalWrites } from '../../src/failover/bucket.ts';

/** A small S3: `strict: false` ignores conditions, as some stores do. */
async function store(opts: { strict?: boolean; status?: number } = {}) {
  const objects = new Map<string, { etag: string; body: string }>();
  const seen: http.IncomingMessage[] = [];
  let n = 0;
  const server = http.createServer(async (req, res) => {
    seen.push(req);
    let body = '';
    for await (const c of req) body += c;
    if (opts.status) return res.writeHead(opts.status).end('<Error>trial-bucket AKTRIAL</Error>');
    const now = objects.get(req.url!);
    if (req.method === 'GET') return now ? res.setHeader('etag', now.etag).end(now.body) : res.writeHead(404).end();
    const { 'if-match': match, 'if-none-match': none } = req.headers;
    if (opts.strict !== false && ((none && now) || (match && now?.etag !== match)))
      return res.writeHead(match && !now ? 404 : 412).end();
    const o = { etag: `"${++n}"`, body };
    objects.set(req.url!, o);
    res.setHeader('etag', o.etag).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  const records = bucketRecords({
    endpoint: `http://127.0.0.1:${port}`,
    region: 'auto',
    bucket: 'trial-bucket',
    accessKeyId: 'AKTRIAL',
    secretAccessKey: 'trial-secret',
  });
  return { records, seen, close: () => server.close() };
}

test('a header is signed as the other side reads it', () => {
  const at = new Date('2026-01-01T00:00:00Z');
  const s3 = {
    endpoint: 'https://s3.example.com',
    region: 'auto',
    bucket: 'b',
    accessKeyId: 'k',
    secretAccessKey: 's',
  };
  const of = (v: string) => signed(s3, 'PUT', 'x', null, { 'Content-Type': v }, at).headers;
  assert.deepEqual(of(' text/plain;  charset=utf-8 '), of('text/plain; charset=utf-8'));
});

test('a write only succeeds on the version it was made for', async (t) => {
  const { records, seen, close } = await store();
  t.after(close);
  assert.equal(await records.get('_failover/x y'), null);
  const first = await records.put('_failover/x y', { n: 1 }, { absent: true });
  assert.ok(first);
  assert.equal(await records.put('_failover/x y', { n: 2 }, { absent: true }), null);
  assert.ok(await records.put('_failover/x y', { n: 3 }, { etag: first.etag }));
  assert.equal(await records.put('_failover/x y', { n: 4 }, { etag: first.etag }), null);
  assert.equal(await records.put('_failover/gone', { n: 1 }, { etag: '"1"' }), null);
  assert.deepEqual((await records.get('_failover/x y'))?.body, { n: 3 });
  assert.equal(seen[0].url, '/trial-bucket/_failover/x%20y');
  const auth = String(seen[1].headers.authorization);
  assert.match(auth, /^AWS4-HMAC-SHA256 Credential=AKTRIAL\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=/);
  assert.match(auth, /SignedHeaders=[a-z0-9;-]*if-none-match;/, 'the condition is signed');
});

test('a store that ignores conditions is recognised', async (t) => {
  const good = await store();
  const bad = await store({ strict: false });
  t.after(() => (good.close(), bad.close()));
  assert.equal(await conditionalWrites(good.records), true);
  assert.equal(await conditionalWrites(bad.records), false);
});

test('any other answer is "unknown", never "refused", and names no key', async (t) => {
  const { records, close } = await store({ status: 503 });
  t.after(close);
  const plain = (e: Error) => /HTTP 503/.test(e.message) && !/AKTRIAL|trial/.test(e.message);
  await assert.rejects(records.get('a'), plain);
  await assert.rejects(records.put('a', {}, { absent: true }), plain);
});
