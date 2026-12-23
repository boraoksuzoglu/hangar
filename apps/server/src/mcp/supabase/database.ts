// supabase_* tools for the database: SQL, migrations, tables, types, advisors, logs.

import { agent } from '../../lib/agent.ts';
import { audit } from '../../lib/db.ts';
import { newToken } from '../../users/auth.ts';
import { HttpError } from '../../lib/errors.ts';
import { type Tool, need, projectArg, str } from '../tool.ts';
import { projectOf, running, sql } from './common.ts';

export const databaseTools = (): Tool[] => [
  {
    name: 'supabase_execute_sql',
    title: 'Run SQL',
    description:
      "Runs SQL on the project's Postgres and returns the rows. For schema changes use supabase_apply_migration (tracked). read_only (always on for read-only tokens) runs one statement in a read-only transaction as a read-only role that can read every table. Never read server files or run OS commands through SQL.",
    input: {
      type: 'object',
      properties: {
        project: projectArg,
        query: { type: 'string' },
        read_only: { type: 'boolean' },
        parameters: { type: 'array', description: 'Values for $1, $2…' },
      },
      required: ['query'],
    },
    readOnlyOk: true,
    limited: 'project',
    run: async (a, ctx) => {
      const p = running(a, ctx);
      return sql(
        p.slug,
        need(a, 'query'),
        ctx.readOnly || a.read_only === true,
        Array.isArray(a.parameters) ? a.parameters : undefined,
      );
    },
  },
  {
    name: 'supabase_apply_migration',
    title: 'Apply migration',
    description:
      'Applies a DDL migration in one transaction and records it in supabase_migrations (like `supabase migration`). Use it for tables, columns, indexes, RLS policies, functions, triggers. Always enable RLS on new public tables and add policies.',
    input: {
      type: 'object',
      properties: {
        project: projectArg,
        name: { type: 'string', description: 'snake_case name, e.g. create_todos.' },
        query: { type: 'string', description: 'The SQL.' },
      },
      required: ['name', 'query'],
    },
    limited: 'project',
    run: async (a, ctx) => {
      const p = running(a, ctx);
      const query = need(a, 'query');
      const name = need(a, 'name')
        .replace(/[^A-Za-z0-9_\- ]/g, '_')
        .slice(0, 100);
      const tag = `$hangar_${newToken(9).replace(/[^A-Za-z0-9]/g, '')}$`;
      if (query.includes(tag)) throw new HttpError(400, 'MIGRATION_RESERVED_MARKER');
      await sql(
        p.slug,
        `create schema if not exists supabase_migrations;
create table if not exists supabase_migrations.schema_migrations (version text not null primary key);
alter table supabase_migrations.schema_migrations add column if not exists statements text[];
alter table supabase_migrations.schema_migrations add column if not exists name text;`,
      );
      await sql(
        p.slug,
        `begin;
${query};
insert into supabase_migrations.schema_migrations (version, name, statements)
values (to_char(clock_timestamp(), 'YYYYMMDDHH24MISSMS'), ${tag}${name}${tag}, array[${tag}${query}${tag}]);
commit;`,
      );
      audit(ctx.user.id, 'mcp.migration', p.slug, name);
      return { applied: name };
    },
  },
  {
    name: 'supabase_list_migrations',
    title: 'List migrations',
    description: 'The migrations applied to the project (version and name).',
    input: { type: 'object', properties: { project: projectArg } },
    read: true,
    limited: 'project',
    run: async (a, ctx) => {
      const p = running(a, ctx);
      try {
        return await sql(
          p.slug,
          'select version, name from supabase_migrations.schema_migrations order by version',
          true,
        );
      } catch (e) {
        if (/does not exist|42P01/.test((e as Error).message)) return [];
        throw e;
      }
    },
  },
  {
    name: 'supabase_list_tables',
    title: 'List tables',
    description: 'Tables with their columns, primary keys, row estimate and whether RLS is on. Default schema: public.',
    input: {
      type: 'object',
      properties: { project: projectArg, schemas: { type: 'array', items: { type: 'string' } } },
    },
    read: true,
    limited: 'project',
    run: async (a, ctx) => {
      const p = running(a, ctx);
      const schemas = Array.isArray(a.schemas) && a.schemas.length ? a.schemas.map(String) : ['public'];
      return sql(
        p.slug,
        `select n.nspname as schema, c.relname as name, c.relrowsecurity as rls_enabled, c.reltuples::bigint as rows_estimate,
             (select json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod), 'nullable', not a.attnotnull,
                'default', pg_get_expr(d.adbin, d.adrelid)) order by a.attnum)
              from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
              where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
             (select json_agg(a.attname) from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
              where i.indrelid = c.oid and i.indisprimary) as primary_key
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where c.relkind in ('r', 'p') and n.nspname = any($1) order by 1, 2`,
        true,
        [schemas],
      );
    },
  },
  {
    name: 'supabase_list_extensions',
    title: 'List extensions',
    description: 'Postgres extensions: installed ones with their schema, and available ones.',
    input: { type: 'object', properties: { project: projectArg } },
    read: true,
    limited: 'project',
    run: async (a, ctx) =>
      sql(
        running(a, ctx).slug,
        `select e.name, e.default_version, x.extversion as installed_version, n.nspname as schema, e.comment
           from pg_available_extensions e left join pg_extension x on x.extname = e.name left join pg_namespace n on n.oid = x.extnamespace order by (x.extname is null), e.name`,
        true,
      ),
  },
  {
    name: 'supabase_generate_types',
    title: 'Generate TypeScript types',
    description:
      'TypeScript types of the database (like `supabase gen types typescript`), for supabase-js: createClient<Database>(…).',
    input: {
      type: 'object',
      properties: {
        project: projectArg,
        schemas: { type: 'array', items: { type: 'string' }, description: 'Default: public.' },
      },
    },
    read: true,
    limited: 'project',
    run: async (a, ctx) => {
      const p = running(a, ctx);
      const q =
        Array.isArray(a.schemas) && a.schemas.length ? `?schemas=${encodeURIComponent(a.schemas.join(','))}` : '';
      return agent<{ types: string }>('GET', `/projects/${p.slug}/types${q}`);
    },
  },
  {
    name: 'supabase_get_advisors',
    title: 'Security and performance advice',
    description:
      "Supabase's database linter (splinter): security problems (tables without RLS, exposed views, mutable search_path…) and performance problems (missing indexes on foreign keys…), each with how to fix it. Run it after schema changes.",
    input: {
      type: 'object',
      properties: { project: projectArg, type: { type: 'string', enum: ['security', 'performance', 'all'] } },
    },
    read: true,
    limited: 'project',
    run: async (a, ctx) => {
      const p = running(a, ctx);
      const rows = (await agent<{ rows: { categories: string[] }[] }>('GET', `/projects/${p.slug}/lints`)).rows;
      const want = str(a.type) || 'all';
      return want === 'all' ? rows : rows.filter((r) => r.categories?.includes(want.toUpperCase()));
    },
  },
  {
    name: 'supabase_get_logs',
    title: 'Get service logs',
    description:
      "Recent logs of one of the project's services: api (gateway), postgres, auth, storage, realtime, functions (Edge Functions runtime), rest (PostgREST).",
    input: {
      type: 'object',
      properties: {
        project: projectArg,
        service: { type: 'string', enum: ['api', 'postgres', 'auth', 'storage', 'realtime', 'functions', 'rest'] },
        minutes: { type: 'integer', description: 'How far back (default 60, max 1440).' },
        lines: { type: 'integer', description: 'At most this many lines (default 300).' },
      },
      required: ['service'],
    },
    read: true,
    limited: 'project',
    run: async (a, ctx) => {
      const p = projectOf(a, ctx);
      const svc = {
        api: 'api-gw',
        postgres: 'db',
        auth: 'auth',
        storage: 'storage',
        realtime: 'realtime',
        functions: 'functions',
        rest: 'rest',
      }[need(a, 'service')];
      if (!svc) throw new HttpError(400, 'MCP_LOG_SERVICE_UNKNOWN');
      const since = new Date(Date.now() - Math.min(Math.max(Number(a.minutes) || 60, 1), 1440) * 60_000).toISOString();
      const lines = Math.min(Math.max(Number(a.lines) || 300, 1), 2000);
      return agent<{ text: string }>(
        'GET',
        `/projects/${p.slug}/logs/${svc}?lines=${lines}&since=${encodeURIComponent(since)}`,
      );
    },
  },
];
