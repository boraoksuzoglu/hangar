import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { signed } from '../../src/lib/s3-sign.ts';
import { bucketRecords, BucketLocked, conditionalWrites } from '../../src/failover/bucket.ts';
import { failoverCheck } from '../../src/failover/failover.ts';
import { readOwnBucket, recordsPlace } from '../../src/failover/place.ts';

/** A small S3: `strict: false` ignores conditions, as some stores do; `locked`: as R2 with a bucket lock. */
async function store(opts: { strict?: boolean; status?: number; locked?: boolean } = {}) {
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
    if (opts.locked && now)
      return res.writeHead(409).end('<?xml version="1.0"?><Error><Code>ObjectLockedByBucketPolicy</Code></Error>');
    const { 'if-match': match, 'if-none-match': none } = req.headers;
    if (opts.strict !== false && ((none && now) || (match && now?.etag !== match)))
      return res.writeHead(match && !now ? 404 : 412).end();
    const o = { etag: `"${++n}"`, body };
    objects.set(req.url!, o);
    res.setHeader('etag', o.etag).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  const s3 = {
    endpoint: `http://127.0.0.1:${port}`,
    region: 'auto',
    bucket: 'trial-bucket',
    accessKeyId: 'AKTRIAL-1',
    secretAccessKey: 'trial-secret',
  };
  return { s3, records: bucketRecords(s3), seen, close: () => server.close() };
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
  assert.match(auth, /^AWS4-HMAC-SHA256 Credential=AKTRIAL-1\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=/);
  assert.match(auth, /SignedHeaders=[a-z0-9;-]*if-none-match;/, 'the condition is signed');
});

test('a store that ignores conditions is recognised', async (t) => {
  const good = await store();
  const bad = await store({ strict: false });
  t.after(() => (good.close(), bad.close()));
  assert.equal(await conditionalWrites(good.records), true);
  assert.equal(await conditionalWrites(bad.records), false);
});

test('a locked bucket is named as such, not as one that was too slow', async (t) => {
  const locked = await store({ locked: true });
  const good = await store();
  t.after(() => (locked.close(), good.close()));
  const first = await locked.records.put('a', { n: 1 }, { absent: true });
  await assert.rejects(locked.records.put('a', { n: 2 }, { etag: first!.etag }), BucketLocked);
  const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;
  await assert.rejects(failoverCheck({ bucket: locked.s3 }), code('FAILOVER_BUCKET_LOCKED'));
  assert.equal((await failoverCheck({ bucket: good.s3 })).bucket, `${good.s3.endpoint}/trial-bucket`);
  await assert.rejects(failoverCheck({ bucket: { bucket: 'x' } }), code('FAILOVER_BUCKET_INVALID'));
});

test('a bucket of its own takes the rest from the backups, but their keys never go to another address', () => {
  const backups = {
    endpoint: 'https://s3.example.com',
    region: 'auto',
    bucket: 'backups',
    accessKeyId: 'backup-key',
    secretAccessKey: 'backup-secret',
  };
  const keys = { accessKeyId: 'other-key', secretAccessKey: 'other-secret' };
  assert.equal(readOwnBucket(null), undefined);
  assert.deepEqual(recordsPlace(backups), backups);
  assert.deepEqual(recordsPlace(backups, readOwnBucket({ bucket: 'records', endpoint: ' ' })), {
    ...backups,
    bucket: 'records',
  });
  assert.deepEqual(recordsPlace(backups, readOwnBucket({ bucket: 'records', ...keys })), {
    ...backups,
    ...keys,
    bucket: 'records',
  });
  const away = { bucket: 'records', endpoint: 'https://other.example.com/' };
  assert.throws(() => readOwnBucket(away), /required/);
  assert.throws(() => readOwnBucket({ ...away, accessKeyId: 'other-key' }), /required/);
  assert.throws(() => readOwnBucket({ bucket: 'records', accessKeyId: 'other-key' }), /required/);
  assert.throws(() => readOwnBucket({ ...away, ...keys, endpoint: 'http://other.example.com' }), /https/);
  assert.throws(() => readOwnBucket({ bucket: '../x' }), /bucket name/);
  assert.deepEqual(recordsPlace(null, readOwnBucket({ ...away, ...keys })), {
    bucket: 'records',
    endpoint: 'https://other.example.com',
    region: 'auto',
    ...keys,
  });
  assert.equal(recordsPlace(null, readOwnBucket({ bucket: 'records', ...keys })), null);
});

test('any other answer is "unknown", never "refused", and names no key', async (t) => {
  const { records, close } = await store({ status: 503 });
  t.after(close);
  const plain = (e: Error) => /HTTP 503/.test(e.message) && !/AKTRIAL|trial/.test(e.message);
  await assert.rejects(records.get('a'), plain);
  await assert.rejects(records.put('a', {}, { absent: true }), plain);
});
