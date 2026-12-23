// supabase_* tools for Edge Functions and their secrets.

import * as fns from '../../supabase/functions.ts';
import { type Tool, need, projectArg } from '../tool.ts';
import { running } from './common.ts';

export const functionTools = (): Tool[] => [
  {
    name: 'supabase_list_functions',
    title: 'List Edge Functions',
    description:
      'Edge Functions of the project with version and entrypoint, the names of their secrets, and whether JWT checking is on.',
    input: { type: 'object', properties: { project: projectArg } },
    read: true,
    limited: 'project',
    run: async (a, ctx) => fns.functionsStatus(running(a, ctx)),
  },
  {
    name: 'supabase_get_function',
    title: 'Get Edge Function code',
    description: 'The files of one Edge Function.',
    input: { type: 'object', properties: { project: projectArg, name: { type: 'string' } }, required: ['name'] },
    read: true,
    limited: 'project',
    run: async (a, ctx) => fns.getFunction(running(a, ctx), need(a, 'name')),
  },
  {
    name: 'supabase_deploy_function',
    title: 'Deploy Edge Function',
    description:
      'Creates or updates an Edge Function (Deno; supabase-js via "npm:@supabase/supabase-js@2" or "jsr:@supabase/supabase-js@2"). SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are available as env; other secrets with supabase_set_function_secrets. Live at <project url>/functions/v1/<name> right after this returns.',
    input: {
      type: 'object',
      properties: {
        project: projectArg,
        name: { type: 'string', description: 'Function name: lowercase letters, digits, dashes.' },
        files: {
          type: 'array',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, content: { type: 'string' } },
            required: ['name', 'content'],
          },
        },
        entrypoint: { type: 'string', description: 'Default index.ts.' },
        import_map: { type: 'string', description: 'Path of an import map / deno.json among the files.' },
        verify_jwt: {
          type: 'boolean',
          description: 'Require a valid user/anon JWT (project-wide on Hangar). Turn off for public webhooks.',
        },
      },
      required: ['name', 'files'],
    },
    limited: 'project',
    run: async (a, ctx) =>
      fns.deployFunction(
        ctx.user,
        running(a, ctx),
        need(a, 'name'),
        { files: a.files, entrypoint: a.entrypoint, importMapPath: a.import_map, verifyJwt: a.verify_jwt },
        'mcp',
      ),
  },
  {
    name: 'supabase_delete_function',
    title: 'Delete Edge Function',
    description: 'Deletes an Edge Function.',
    input: { type: 'object', properties: { project: projectArg, name: { type: 'string' } }, required: ['name'] },
    destructive: true,
    limited: 'project',
    run: async (a, ctx) => fns.deleteFunction(ctx.user, running(a, ctx), need(a, 'name')),
  },
  {
    name: 'supabase_set_function_secrets',
    title: 'Set Edge Function secrets',
    description:
      'Sets and/or removes Edge Function secrets (env variables of all functions of the project, e.g. STRIPE_SECRET_KEY). Values are never returned; the runtime restarts.',
    input: {
      type: 'object',
      properties: {
        project: projectArg,
        set: { type: 'object', additionalProperties: { type: 'string' } },
        unset: { type: 'array', items: { type: 'string' } },
      },
    },
    limited: 'project',
    run: async (a, ctx) => fns.setSecrets(ctx.user, running(a, ctx), { set: a.set, unset: a.unset }),
  },
  {
    name: 'supabase_invoke_function',
    title: 'Call Edge Function',
    description:
      'Calls an Edge Function through the project gateway with the anon key (like a browser would) and returns status, time and body.',
    input: {
      type: 'object',
      properties: {
        project: projectArg,
        name: { type: 'string' },
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
        body: { type: 'string', description: 'Request body (JSON text).' },
      },
      required: ['name'],
    },
    limited: 'project',
    run: async (a, ctx) => fns.invokeFunction(running(a, ctx), need(a, 'name'), { method: a.method, body: a.body }),
  },
];
