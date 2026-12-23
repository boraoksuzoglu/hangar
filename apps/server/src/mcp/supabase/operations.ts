// supabase_* tools for running a project: addresses, backups, failover, versions, limits, stats, schema diffs, docs.

import { agent } from '../../lib/agent.ts';
import { audit } from '../../lib/db.ts';
import * as P from '../../supabase/projects.ts';
import { backupHistory, backupProject, backupsConfigured, backupStatus } from '../../backups/backups.ts';
import { startUpgrade, upgradePlan } from '../../supabase/upgrades.ts';
import { pitrStatus, setPitr } from '../../backups/pitr.ts';
import { projectStats } from '../../monitoring/stats.ts';
import { HttpError } from '../../lib/errors.ts';
import { isAdmin } from '../../users/scope.ts';
import { type Tool, confirmArg, failoverArgs, failoverTool, need, projectArg, str } from '../tool.ts';
import { projectOf, running } from './common.ts';

export const operationTools = (): Tool[] => [
  {
    name: 'supabase_manage_domains',
    title: 'Project addresses',
    description:
      "Lists, adds or removes a project's addresses, or makes one the main address (used in e-mail links; Auth and Storage restart). Certificates are automatic once DNS points at the project's server (hangar_check_domain with its server).",
    input: {
      type: 'object',
      properties: {
        project: projectArg,
        action: { type: 'string', enum: ['list', 'add', 'remove', 'set_primary'] },
        domain: { type: 'string' },
      },
      required: ['action'],
    },
    readOnlyOk: true,
    limited: 'project',
    run: async (a, ctx) => {
      const p = projectOf(a, ctx);
      const act = need(a, 'action');
      if (act !== 'list' && ctx.readOnly) throw new HttpError(403, 'TOKEN_READ_ONLY');
      if (act === 'add') await P.addDomain(ctx.user, p, a.domain);
      if (act === 'remove') await P.removeDomain(ctx.user, p, need(a, 'domain'));
      if (act === 'set_primary') await P.setPrimaryDomain(ctx.user, p, a.domain, true);
      const now = P.getProject(p.slug)!;
      return { primary: now.domain, domains: [now.domain, ...P.extraDomains(now)].filter(Boolean) };
    },
  },
  {
    name: 'supabase_backup',
    title: 'Back up project',
    description:
      'Takes an encrypted backup now (database, files, settings) or lists the backups. Restoring needs the private key: the user does it in the panel.',
    input: {
      type: 'object',
      properties: { project: projectArg, action: { type: 'string', enum: ['run', 'list'] } },
      required: ['action'],
    },
    readOnlyOk: true,
    limited: 'project',
    run: async (a, ctx) => {
      const p = projectOf(a, ctx);
      if (need(a, 'action') === 'list')
        return { configured: (await backupStatus()).configured, backups: backupHistory(p.slug, 20) };
      if (ctx.readOnly) throw new HttpError(403, 'TOKEN_READ_ONLY');
      return backupProject(p.slug, 'manual', ctx.user.id);
    },
  },
  {
    name: 'supabase_pitr',
    title: 'Point-in-time recovery',
    description:
      'Status of point-in-time recovery, or turn it on/off (the database restarts for a few seconds). When on, any moment since it was turned on can be restored as a new project from the panel (needs the backup private key).',
    input: {
      type: 'object',
      properties: { project: projectArg, action: { type: 'string', enum: ['status', 'enable', 'disable'] } },
      required: ['action'],
    },
    readOnlyOk: true,
    limited: 'project',
    run: async (a, ctx) => {
      const p = projectOf(a, ctx);
      const act = need(a, 'action');
      if (act === 'status') return pitrStatus(p);
      if (ctx.readOnly) throw new HttpError(403, 'TOKEN_READ_ONLY');
      return setPitr(ctx.user, p, act === 'enable');
    },
  },
  {
    name: 'supabase_failover',
    title: 'Failover of a project',
    description:
      'Failover (optional): the project has a ready copy on a second server, which starts it by itself within about two and a half minutes when the first one is lost; never on both at once. Its database is copied live and moves along, with the apps linked to it (turning it on or off restarts the database once). Storage files on the disk (filesOnDisk) are copied every 15 seconds, in a bucket none can be missing. The two servers are paired in the panel (Settings → Servers). Actions: status (where it runs, whether the copy is ready, what would move along, what is in the way), protect {way_back?} (also changes way_back), unprotect, switch (moves it to the other server now, also the way back; visitors wait a few seconds, nothing is lost). Admin only.',
    input: {
      type: 'object',
      properties: { project: projectArg, ...failoverArgs },
      required: ['action'],
    },
    admin: true,
    readOnlyOk: true,
    run: async (a, ctx) => failoverTool({ kind: 'project', x: projectOf(a, ctx) }, a, ctx),
  },
  {
    name: 'supabase_upgrade',
    title: 'Supabase version',
    description:
      "The project's Supabase version and what an upgrade changes (plan), or start the upgrade (backup first; the project is offline for a few minutes; there is no automatic way back once new containers ran). Ask the user before start.",
    input: {
      type: 'object',
      properties: { project: projectArg, action: { type: 'string', enum: ['plan', 'start'] } },
      required: ['action'],
    },
    readOnlyOk: true,
    limited: 'project',
    run: async (a, ctx) => {
      const p = projectOf(a, ctx);
      if (need(a, 'action') === 'plan') return upgradePlan(p);
      if (ctx.readOnly) throw new HttpError(403, 'TOKEN_READ_ONLY');
      await startUpgrade(ctx.user, p);
      return { started: true, next: 'Call supabase_get_project until status is running again.' };
    },
  },
  {
    name: 'supabase_get_stats',
    title: 'Project statistics',
    description:
      'Requests, client (4xx) and server (5xx) errors, requests per API, database and Storage size, over 24h, 7d or 30d.',
    input: {
      type: 'object',
      properties: { project: projectArg, range: { type: 'string', enum: ['24h', '7d', '30d'] } },
    },
    read: true,
    limited: 'project',
    run: async (a, ctx) => {
      const s = projectStats(projectOf(a, ctx), str(a.range) || '24h');
      return {
        range: s.range,
        total: s.total,
        api: s.api,
        size: s.latestSize,
        series_step_seconds: s.step,
        series: s.series.filter((x) => x.n),
      };
    },
  },
  {
    name: 'supabase_limits',
    title: 'Resource limits',
    description: "The project's memory limit per service and CPU cap, or set them (admin). Changed services restart.",
    input: {
      type: 'object',
      properties: {
        project: projectArg,
        action: { type: 'string', enum: ['get', 'set'] },
        memory: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Per service: {"db": "2g", "realtime": "256m"}; "" = default.',
        },
        cpus: { type: 'string', description: 'Cores per service, e.g. "1"; "" = no limit.' },
      },
      required: ['action'],
    },
    readOnlyOk: true,
    limited: 'project',
    run: async (a, ctx) => {
      const p = projectOf(a, ctx);
      if (need(a, 'action') === 'get') return agent('GET', `/projects/${p.slug}/limits`);
      if (!isAdmin(ctx.user) || ctx.readOnly) throw new HttpError(403, 'MCP_LIMITS_ADMIN_ONLY');
      return P.setLimits(ctx.user, p, { memory: a.memory, cpus: a.cpus });
    },
  },
  {
    name: 'supabase_diff_schema',
    title: 'Schema difference (staging -> live)',
    description:
      "The SQL that turns the target project's schema into the source project's (tables, columns, indexes, RLS policies, functions, triggers, grants; no data), made with Supabase's pg-delta engine. Show it to the user, then supabase_apply_schema_diff.",
    input: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Target (live) project.' },
        source: { type: 'string', description: 'Source (staging) project.' },
      },
      required: ['project', 'source'],
    },
    read: true,
    run: async (a, ctx) => {
      const target = running(a, ctx);
      const source = P.projectForUser(ctx.user, need(a, 'source'));
      if ((source.server_id ?? null) !== (target.server_id ?? null))
        throw new HttpError(400, 'PROJECTS_DIFFERENT_SERVERS');
      const plan = await agent<{ id: string }>(
        'POST',
        `/projects/${target.slug}/schema-diff`,
        { source: source.slug },
        15 * 60_000,
      );
      (await import('../../servers/nodes.ts')).rememberPlan(plan.id, target.server_id);
      return plan;
    },
  },
  {
    name: 'supabase_apply_schema_diff',
    title: 'Apply schema difference',
    description:
      'Applies a plan from supabase_diff_schema to the target project, after a backup. Ask the user first; set allow_data_loss only if they agreed to dropped tables/columns.',
    input: {
      type: 'object',
      properties: {
        project: projectArg,
        plan_id: { type: 'string' },
        confirm: confirmArg('project'),
        allow_data_loss: { type: 'boolean' },
      },
      required: ['project', 'plan_id', 'confirm'],
    },
    destructive: true,
    run: async (a, ctx) => {
      const p = running(a, ctx);
      if (a.confirm !== p.slug) throw new HttpError(400, 'MCP_CONFIRM_SLUG_MISMATCH');
      let backup = null;
      if (await backupsConfigured()) {
        const r = await backupProject(p.slug, 'manual', ctx.user.id);
        if (r.status !== 'ok') throw new HttpError(500, 'MCP_PRE_CHANGE_BACKUP_FAILED', { detail: r.message });
        backup = r.prefix;
      }
      const r = await agent(
        'POST',
        `/schema-diff/${encodeURIComponent(need(a, 'plan_id'))}/apply`,
        { allowDataLoss: a.allow_data_loss === true },
        60 * 60_000,
      );
      audit(ctx.user.id, 'project.schema_apply', p.slug, `mcp${backup ? ` (backup ${backup})` : ''}`);
      return { ...(r as object), backup };
    },
  },
  {
    name: 'supabase_search_docs',
    title: 'Search Supabase docs',
    description:
      "Searches Supabase's documentation (guides, API references, troubleshooting) and returns the matching pages' text. Use it before writing Supabase code you are unsure about.",
    input: {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'integer', description: 'Default 3, max 8.' } },
      required: ['query'],
    },
    read: true,
    limited: 'project',
    external: true,
    run: async (a) => {
      const res = await fetch('https://supabase.com/docs/api/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: 'query($q: String!, $n: Int) { searchDocs(query: $q, limit: $n) { nodes { title href content } } }',
          variables: { q: need(a, 'query'), n: Math.min(Math.max(Number(a.limit) || 3, 1), 8) },
        }),
        signal: AbortSignal.timeout(20_000),
      });
      const j = (await res.json()) as {
        data?: { searchDocs?: { nodes: { title: string; href: string; content: string }[] } };
      };
      return (j.data?.searchDocs?.nodes ?? []).map((n) => ({
        title: n.title,
        url: n.href,
        content: n.content.slice(0, 12_000),
      }));
    },
  },
];
