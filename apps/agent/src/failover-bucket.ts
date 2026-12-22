// Small records in the backup bucket that two servers change without ever
// overwriting each other (failover-guard.ts): every write is conditional
// (If-Match / If-None-Match), so of two writers exactly one wins. rclone
// cannot do that, so these requests are signed here (AWS Signature V4).

import crypto from 'node:crypto';
import type { S3 } from './backup.ts';

export type Stored<T> = { etag: string; body: T };
/** Only if the object is still this version, or only if there is none. */
export type Condition = { etag: string } | { absent: true };

/**
 * get: null = there is no such record. put: null = refused, somebody else
 * was first (the write did not and will not happen). Anything thrown means
 * "unknown": a put may still have happened, or happen a little later.
 */
export type Records = {
  get<T>(key: string): Promise<Stored<T> | null>;
  put<T>(key: string, body: T, only: Condition): Promise<Stored<T> | null>;
};

const TIMEOUT_MS = 8_000;
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const hmac = (key: crypto.BinaryLike, s: string) => crypto.createHmac('sha256', key).update(s).digest();
const encode = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function signed(s3: S3, method: string, key: string, body: string, extra: Record<string, string>, at: Date) {
  const url = new URL(s3.endpoint);
  const base = url.pathname.replace(/\/+$/, '');
  const pathname = `${base}/${[s3.bucket, ...key.split('/')].map(encode).join('/')}`;
  const time = at.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = time.slice(0, 8);
  const region = s3.region || 'auto';
  const headers: Record<string, string> = {
    ...extra,
    host: url.host,
    'x-amz-content-sha256': sha256(body),
    'x-amz-date': time,
  };
  const names = Object.keys(headers).sort();
  const canonical = [
    method,
    pathname,
    '',
    ...names.map((n) => `${n}:${headers[n]}`),
    '',
    names.join(';'),
    sha256(body),
  ].join('\n');
  const scope = `${day}/${region}/s3/aws4_request`;
  const key4 = ['s3', 'aws4_request'].reduce<Buffer>(
    (k, part) => hmac(k, part),
    hmac(hmac(`AWS4${s3.secretAccessKey}`, day), region),
  );
  const signature = hmac(key4, `AWS4-HMAC-SHA256\n${time}\n${scope}\n${sha256(canonical)}`).toString('hex');
  delete headers.host; // fetch sets it
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${s3.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return { url: `${url.origin}${pathname}`, headers };
}

export function bucketRecords(s3: S3): Records {
  const request = async (method: string, key: string, body = '', extra: Record<string, string> = {}) => {
    const r = signed(s3, method, key, body, extra, new Date());
    return fetch(r.url, {
      method,
      headers: r.headers,
      ...(method === 'PUT' ? { body } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  };
  // The body can name the bucket and the access key: only the status is reported.
  const failed = async (what: string, res: Response) => {
    await res.body?.cancel().catch(() => {});
    return new Error(`the backup storage answered HTTP ${res.status} (${what})`);
  };
  return {
    async get<T>(key: string) {
      const res = await request('GET', key);
      if (res.status === 404) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const etag = res.headers.get('etag');
      if (res.status !== 200 || !etag) throw await failed('read', res);
      return { etag, body: (await res.json()) as T };
    },
    async put<T>(key: string, body: T, only: Condition) {
      const res = await request('PUT', key, JSON.stringify(body), {
        'content-type': 'application/json',
        ...('etag' in only ? { 'if-match': only.etag } : { 'if-none-match': '*' }),
      });
      // 412: another version is there; 409: another write was faster;
      // 404: If-Match on a record that is gone.
      if (res.status === 412 || res.status === 409 || res.status === 404) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const etag = res.headers.get('etag');
      if (res.status !== 200 || !etag) throw await failed('write', res);
      await res.body?.cancel().catch(() => {});
      return { etag, body };
    },
  };
}

/**
 * Whether this storage really refuses a write whose condition is not met.
 * One that ignores the condition would let two servers run the same thing,
 * so automatic failover is only offered after this passed. Leaves one small
 * object behind (Hangar never deletes in the bucket).
 */
export async function conditionalWrites(records: Records): Promise<boolean> {
  const key = `_failover/test/${crypto.randomUUID()}`;
  const first = await records.put(key, { n: 1 }, { absent: true });
  if (!first || (await records.put(key, { n: 2 }, { absent: true }))) return false;
  const second = await records.put(key, { n: 3 }, { etag: first.etag });
  if (!second || second.etag === first.etag) return false;
  if (await records.put(key, { n: 4 }, { etag: first.etag })) return false;
  // Several at once: exactly one wins, and its write is the one that is there.
  const race = await Promise.all([5, 6, 7, 8].map((n) => records.put(key, { n }, { etag: second.etag })));
  const won = race.filter((x) => x !== null);
  const now = await records.get<{ n: number }>(key);
  return won.length === 1 && now?.etag === won[0].etag && now.body.n === won[0].body.n;
}
