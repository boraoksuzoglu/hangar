// supabase_* tools for moves between supabase.com and Hangar (admins).

import * as mig from '../../supabase/migrate.ts';
import { HttpError } from '../../lib/errors.ts';
import { type Tool, projectArg, str } from '../tool.ts';

export const cloudTools = (): Tool[] => [
  {
    name: 'supabase_cloud_list_projects',
    title: 'List supabase.com projects',
    description:
      "Projects in the user's supabase.com account (Supabase Cloud), with the access token saved in Hangar. For moving projects between supabase.com and Hangar.",
    input: { type: 'object', properties: {} },
    read: true,
    admin: true,
    external: true,
    run: async () => {
      if (!mig.hasToken()) throw new HttpError(400, 'MCP_SUPABASE_TOKEN_MISSING');
      return mig.cloudProjects();
    },
  },
  {
    name: 'supabase_cloud_import',
    title: 'Move a supabase.com project here',
    description:
      'Copies a supabase.com project into a NEW Hangar project: database (with Auth users), Storage files, Edge Functions, Auth settings. The supabase.com project is only read. Runs in the background (supabase_cloud_move_status). Secret values cannot be read from supabase.com; they come back as todo_for_user.',
    input: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'supabase.com project ref.' },
        db_password: { type: 'string', description: "The supabase.com project's database password (ask the user)." },
        name: { type: 'string' },
        slug: { type: 'string' },
        domain: { type: 'string' },
        server: {
          type: 'string',
          description:
            'Optional: which server the new project goes to (see hangar_status servers). Default: the main server.',
        },
      },
      required: ['ref', 'db_password'],
    },
    admin: true,
    external: true,
    run: async (a, ctx) =>
      mig.startImport(ctx.user, {
        ref: a.ref,
        dbPassword: a.db_password,
        name: a.name,
        slug: a.slug,
        domain: a.domain,
        server: a.server,
      }),
  },
  {
    name: 'supabase_cloud_export',
    title: 'Move a project to supabase.com',
    description:
      'Copies a Hangar project into an EXISTING, EMPTY supabase.com project (database, files, Edge Functions with secrets, Auth settings). The Hangar project is not changed.',
    input: {
      type: 'object',
      properties: {
        project: projectArg,
        ref: { type: 'string' },
        db_password: { type: 'string' },
        force: { type: 'boolean', description: 'Only if the user agrees to load into a non-empty project.' },
      },
      required: ['project', 'ref', 'db_password'],
    },
    admin: true,
    external: true,
    run: async (a, ctx) =>
      mig.startExport(ctx.user, {
        project: a.project,
        ref: a.ref,
        dbPassword: a.db_password,
        force: a.force === true,
      }),
  },
  {
    name: 'supabase_cloud_move_status',
    title: 'Move status',
    description:
      'Progress and result of a move between supabase.com and Hangar (log, errors, and what the user still has to do). Without id: recent moves.',
    input: { type: 'object', properties: { id: { type: 'string' } } },
    read: true,
    admin: true,
    run: async (a) => (str(a.id) ? mig.getJob(str(a.id)) : mig.listJobs().slice(0, 10)),
  },
];
