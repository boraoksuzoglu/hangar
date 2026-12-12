// hangar_groups: groups of resources that make up one product (a website, its
// API app and its Redis, say). Only a label: running, deploying and linking
// are unchanged. Suggestions come from real links (app services, Supabase
// project, path routes, same repo); nothing is grouped automatically.

import * as G from '../groups.ts';
import { describeGraph, groupGraph } from '../group-graph.ts';
import { HttpError } from '../projects.ts';
import { type Tool, need, str } from './tool.ts';

const memberList = (g: G.GroupView) =>
  g.members.map((m) => ({ type: m.type, slug: m.slug, name: m.name, status: m.status }));

export function groupTools(): Tool[] {
  return [
    {
      name: 'hangar_groups',
      title: 'Groups',
      description:
        'Groups of resources that make up one product (e.g. "shop" = website app + API app + Redis service), shown as one node on the panel overview. A resource (app, service or Supabase project) is in at most one group; members can be on different servers. Actions: list (groups with members, plus suggested groups from links between ungrouped resources), get {group} (the architecture: nodes = members plus their workers/cron jobs, edges = how they depend on each other), create {name, members?}, rename {group, name}, delete {group} (members stay, ungrouped), set {type, slug, group} (group: slug or name; null/"" removes it from its group).',
      input: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'create', 'rename', 'delete', 'set'] },
          group: {
            type: 'string',
            description:
              'Group slug (or exact name). For get, rename, delete: the group. For set: the target group; empty = no group.',
          },
          name: { type: 'string', description: 'Group name, 1-40 characters (create, rename).' },
          members: {
            type: 'array',
            description: 'create: resources to put in the new group.',
            items: {
              type: 'object',
              properties: { type: { type: 'string', enum: ['app', 'service', 'project'] }, slug: { type: 'string' } },
              required: ['type', 'slug'],
            },
          },
          type: {
            type: 'string',
            enum: ['app', 'service', 'project'],
            description: 'set: the resource type (project = Supabase project).',
          },
          slug: { type: 'string', description: 'set: the resource slug.' },
        },
        required: ['action'],
      },
      readOnlyOk: true,
      run: async (a, ctx) => {
        const act = need(a, 'action');
        if (act !== 'list' && act !== 'get' && ctx.readOnly)
          throw new HttpError(403, 'read-only token: only actions "list" and "get"');
        if (act === 'list')
          return {
            groups: G.listGroups(ctx.user).map((g) => ({ slug: g.slug, name: g.name, members: memberList(g) })),
            suggestions: G.suggestions(ctx.user).map((s) => ({
              name: s.name,
              members: s.members.map((m) => ({ type: m.type, slug: m.slug })),
              why: s.links.map((l) => `${l.a} - ${l.b} (${l.kind})`),
            })),
          };
        if (act === 'get') return describeGraph(await groupGraph(ctx.user, need(a, 'group')));
        if (act === 'create') {
          const g = G.createGroup(ctx.user, { name: a.name, members: a.members });
          return { created: { slug: g.slug, name: g.name, members: memberList(g) } };
        }
        if (act === 'rename') {
          const g = G.renameGroup(ctx.user, need(a, 'group'), { name: a.name });
          return { renamed: { slug: g.slug, name: g.name } };
        }
        if (act === 'delete') {
          const g = G.getGroupView(ctx.user, need(a, 'group'));
          G.deleteGroup(ctx.user, g.slug);
          return { deleted: g.slug, ungrouped: memberList(g).map((m) => `${m.type}:${m.slug}`) };
        }
        if (act === 'set') {
          const r = G.setResourceGroup(ctx.user, need(a, 'type'), need(a, 'slug'), { group: str(a.group) || null });
          return { type: str(a.type), slug: str(a.slug), group: r.group };
        }
        throw new HttpError(400, 'action: list, get, create, rename, delete or set');
      },
    },
  ];
}
