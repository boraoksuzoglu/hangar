// Where the two guards keep their records: the backup storage, or a bucket of
// their own. The second is for a backup bucket that is locked (Cloudflare
// R2's bucket lock, as the guide for backups recommends): it refuses every
// change of an object, and these records change all the time.

import type { S3 } from '../backups/target.ts';

/** Its own bucket. What is left out is as for the backups. */
export type OwnBucket = { bucket: string } & Partial<S3>;

export function readOwnBucket(input: unknown): OwnBucket | undefined {
  if (input === undefined || input === null) return undefined;
  const of = (k: keyof S3) => {
    const v = (input as Record<string, unknown>)[k];
    return typeof v === 'string' ? v.trim() : '';
  };
  const own: OwnBucket = { bucket: of('bucket') };
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(own.bucket)) throw new Error('invalid bucket name');
  const endpoint = of('endpoint').replace(/\/+$/, '');
  if (
    endpoint &&
    !/^https:\/\/[a-z0-9.-]+(:\d+)?(\/[\w./-]*)?$/i.test(endpoint) &&
    !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(endpoint)
  )
    throw new Error('endpoint must be an https URL');
  const region = of('region');
  if (region && !/^[A-Za-z0-9-]{1,40}$/.test(region)) throw new Error('invalid region');
  const keys = [of('accessKeyId'), of('secretAccessKey')];
  // The keys of the backups never go to another address.
  if (endpoint ? !keys.every(Boolean) : keys.some(Boolean) !== keys.every(Boolean))
    throw new Error('access key and secret are required');
  if (!keys.every((k) => !k || /^[\w+/=.-]{3,256}$/.test(k))) throw new Error('invalid access key');
  if (endpoint) Object.assign(own, { endpoint, region: region || 'auto' });
  else if (region) own.region = region;
  if (keys[0]) Object.assign(own, { accessKeyId: keys[0], secretAccessKey: keys[1] });
  return own;
}

/** null: there is no backup storage to take the rest from. */
export function recordsPlace(backups: S3 | null, own?: OwnBucket): S3 | null {
  if (!own) return backups;
  if (own.endpoint) return own as S3;
  return backups && { ...backups, ...own };
}

export const samePlace = (a: S3 | null, b: S3) => !!a && a.endpoint === b.endpoint && a.bucket === b.bucket;
