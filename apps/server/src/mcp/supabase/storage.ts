// supabase_* tools for Storage buckets.

import { audit } from '../../lib/db.ts';
import { HttpError } from '../../lib/errors.ts';
import { type Tool, need, projectArg } from '../tool.ts';
import { running, sql } from './common.ts';

export const storageTools = (): Tool[] => [
  {
    name: 'supabase_list_buckets',
    title: 'List Storage buckets',
    description: 'Storage buckets with whether they are public, size limit and allowed file types.',
    input: { type: 'object', properties: { project: projectArg } },
    read: true,
    limited: 'project',
    run: async (a, ctx) =>
      sql(
        running(a, ctx).slug,
        `select b.id, b.public, b.file_size_limit, b.allowed_mime_types, (select count(*) from storage.objects o where o.bucket_id = b.id) as objects from storage.buckets b order by b.id`,
        true,
      ),
  },
  {
    name: 'supabase_create_bucket',
    title: 'Create Storage bucket',
    description:
      'Creates a Storage bucket. Public buckets serve files at <project url>/storage/v1/object/public/<bucket>/<path> without a key; access to private ones is controlled with RLS policies on storage.objects (add them with supabase_apply_migration).',
    input: {
      type: 'object',
      properties: {
        project: projectArg,
        id: { type: 'string', description: 'Bucket name.' },
        public: { type: 'boolean' },
        file_size_limit: { type: 'integer', description: 'Bytes.' },
        allowed_mime_types: { type: 'array', items: { type: 'string' }, description: 'e.g. ["image/*"]' },
      },
      required: ['id'],
    },
    limited: 'project',
    run: async (a, ctx) => {
      const p = running(a, ctx);
      const id = need(a, 'id');
      if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(id)) throw new HttpError(400, 'BUCKET_NAME_INVALID');
      await sql(
        p.slug,
        `insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ($1, $1, $2, $3, $4)`,
        false,
        [
          id,
          a.public === true,
          a.file_size_limit ?? null,
          Array.isArray(a.allowed_mime_types) ? a.allowed_mime_types : null,
        ],
      );
      audit(ctx.user.id, 'mcp.storage.bucket', p.slug, id);
      return { created: id };
    },
  },
  {
    name: 'supabase_delete_bucket',
    title: 'Delete Storage bucket',
    description: 'Deletes an empty bucket (delete its files first).',
    input: { type: 'object', properties: { project: projectArg, id: { type: 'string' } }, required: ['id'] },
    destructive: true,
    limited: 'project',
    run: async (a, ctx) => {
      const p = running(a, ctx);
      const id = need(a, 'id');
      const [{ n }] = await sql<{ n: number }>(
        p.slug,
        'select count(*)::int as n from storage.objects where bucket_id = $1',
        true,
        [id],
      );
      if (n) throw new HttpError(409, 'BUCKET_NOT_EMPTY', { count: n });
      await sql(p.slug, 'delete from storage.buckets where id = $1', false, [id]);
      return { deleted: id };
    },
  },
];
