// Requests to S3-compatible storage, signed with AWS Signature V4.

import crypto from 'node:crypto';
import type { S3 } from '../backups/backup.ts';

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const hmac = (key: crypto.BinaryLike, s: string) => crypto.createHmac('sha256', key).update(s).digest();
const encode = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** `body`: null for one that is not read here (it is streamed). */
export function signed(
  s3: S3,
  method: string,
  key: string,
  body: string | null,
  extra: Record<string, string>,
  at = new Date(),
) {
  const hash = body === null ? 'UNSIGNED-PAYLOAD' : sha256(body);
  const url = new URL(s3.endpoint);
  const base = url.pathname.replace(/\/+$/, '');
  const pathname = `${base}/${[s3.bucket, ...key.split('/')].map(encode).join('/')}`;
  const time = at.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = time.slice(0, 8);
  const region = s3.region || 'auto';
  // Signed the way the other side reads them: without spaces it leaves out.
  const clean = Object.entries(extra).map(([k, v]) => [k.toLowerCase(), v.trim().replace(/ +/g, ' ')]);
  const headers: Record<string, string> = {
    ...Object.fromEntries(clean),
    host: url.host,
    'x-amz-content-sha256': hash,
    'x-amz-date': time,
  };
  const names = Object.keys(headers).sort();
  const canonical = [method, pathname, '', ...names.map((n) => `${n}:${headers[n]}`), '', names.join(';'), hash].join(
    '\n',
  );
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
