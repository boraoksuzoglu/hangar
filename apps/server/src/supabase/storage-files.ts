// Where a Supabase project keeps its Storage files: on the server's disk or
// in a bucket (the agent's storage-bucket.ts does the work). Copying them can
// take hours, and the project runs meanwhile, so it is a job: the settings
// are tried first, and the panel asks here how it goes.

import { agent } from '../lib/agent.ts';
import { audit, type Project, type User } from '../lib/db.ts';
import { HttpError, toErrorResponse } from '../lib/errors.ts';
import { jobRunning, trackJob } from './projects.ts';

type Files = {
  backend: 'disk' | 'bucket';
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  folder: string;
  left: number;
};
type Outcome = { at: string; copied: number; missing: number; error: unknown };

const moving = new Set<string>();
const last = new Map<string, Outcome>();

export async function filesView(p: Project) {
  const files = await agent<Files>('GET', `/projects/${p.slug}/storage`);
  return { ...files, moving: moving.has(p.slug), last: last.get(p.slug) ?? null };
}

export async function moveFiles(user: User, p: Project, input: Record<string, unknown>) {
  if (jobRunning(p.slug)) throw new HttpError(409, 'PROJECT_BUSY');
  if (p.status !== 'running') throw new HttpError(409, 'STORAGE_NOT_RUNNING');
  (await import('../servers/failover.ts')).projectNotProtected(p);
  const toBucket = input.to === 'bucket';
  if (!toBucket && input.to !== 'disk') throw new HttpError(400, 'STORAGE_WHERE');
  const pick = (k: string) => (typeof input[k] === 'string' ? (input[k] as string).trim() : '');
  const body = toBucket
    ? Object.fromEntries(['endpoint', 'region', 'bucket', 'accessKeyId', 'secretAccessKey'].map((k) => [k, pick(k)]))
    : {};
  if (toBucket) await agent('POST', `/projects/${p.slug}/storage/check`, body, 60_000);
  if (jobRunning(p.slug)) throw new HttpError(409, 'PROJECT_BUSY'); // meanwhile
  audit(user.id, 'project.files.move', p.slug, toBucket ? `to bucket ${pick('bucket')}` : 'to disk');
  moving.add(p.slug);
  last.delete(p.slug);
  trackJob(
    p.slug,
    (async () => {
      const at = () => new Date().toISOString();
      try {
        const r = await agent<{ copied: number; missing: number }>(
          'POST',
          `/projects/${p.slug}/storage/move`,
          body,
          24 * 3600_000,
        );
        last.set(p.slug, { at: at(), copied: r.copied, missing: r.missing, error: null });
        audit(user.id, 'project.files.moved', p.slug, `${r.copied} files, ${r.missing} missing`);
      } catch (e) {
        last.set(p.slug, { at: at(), copied: 0, missing: 0, error: toErrorResponse(e).body });
        audit(user.id, 'project.files.failed', p.slug, (e as Error).message.slice(0, 500));
      } finally {
        moving.delete(p.slug);
      }
    })(),
  );
  return { moving: true };
}

/** What is left on the disk after the files went to a bucket. */
export async function dropLocalFiles(user: User, p: Project) {
  if (jobRunning(p.slug)) throw new HttpError(409, 'PROJECT_BUSY');
  await agent('DELETE', `/projects/${p.slug}/storage/disk`);
  audit(user.id, 'project.files.freed', p.slug);
  return filesView(p);
}
