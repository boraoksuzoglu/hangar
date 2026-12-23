// Groups: the resources that make up one product.

import { Hono } from 'hono';
import * as groups from '../groups/groups.ts';
import { groupGraph, saveLayout } from '../groups/graph.ts';
import { liveStatus } from '../supabase/projects.ts';
import * as nodes from '../servers/nodes.ts';
import { body, serviceKinds, type Env } from './shared.ts';

export const groupsRoutes = new Hono<Env>();

// ---- groups (several resources that make up one product) ----

groupsRoutes.get('/groups', async (c) => {
  const user = c.get('user');
  return c.json({
    groups: await Promise.all(
      groups.listGroups(user).map(async (g) => ({ ...g, members: await withKinds(g.members) })),
    ),
    suggestions: await Promise.all(
      groups.suggestions(user).map(async (s) => ({ ...s, members: await withKinds(s.members) })),
    ),
  });
});

groupsRoutes.post('/groups', async (c) => c.json({ group: groups.createGroup(c.get('user'), await body(c)) }, 201));

groupsRoutes.post('/groups/suggestions/dismiss', async (c) => {
  groups.dismissSuggestion(c.get('user'), (await body(c)).key);
  return c.json({ ok: true });
});

// One group with its members' live containers (the Overview's side panel).
groupsRoutes.get('/groups/:slug', async (c) => {
  const g = groups.getGroupView(c.get('user'), c.req.param('slug'));
  const live = await liveStatus().catch(() => ({}) as Awaited<ReturnType<typeof liveStatus>>);
  const key = (m: groups.Member) =>
    m.type === 'project' ? m.slug : m.type === 'app' ? `app:${m.slug}` : `svc:${m.slug}`;
  return c.json({
    group: g,
    members: (await withKinds(g.members)).map((m) => {
      const l = live[key(m)];
      return {
        ...m,
        serverName: nodes.serverName(m.server),
        memBytes: l?.memBytes ?? null,
        cpu: l?.cpu ?? null,
        containers: Object.entries(l?.services ?? {})
          .map(([name, x]) => ({ name, memBytes: x.memBytes ?? null, cpu: (x as { cpu?: number }).cpu ?? null }))
          .sort((a, b) => (b.memBytes ?? 0) - (a.memBytes ?? 0)),
      };
    }),
  });
});

// The group as a canvas: nodes (members, their workers and cron jobs), edges
// (links, Supabase project, path routes, jobs) and the saved card positions.
groupsRoutes.get('/groups/:slug/graph', async (c) => c.json(await groupGraph(c.get('user'), c.req.param('slug'))));

// {positions: {"app:web": [x, y]}} merges; {positions: null} resets.
groupsRoutes.put('/groups/:slug/layout', async (c) =>
  c.json({ layout: await saveLayout(c.get('user'), c.req.param('slug'), await body(c)) }),
);

groupsRoutes.post('/groups/:slug/members', async (c) =>
  c.json({ group: groups.addMembers(c.get('user'), c.req.param('slug'), await body(c)) }),
);

groupsRoutes.patch('/groups/:slug', async (c) =>
  c.json({ group: groups.renameGroup(c.get('user'), c.req.param('slug'), await body(c)) }),
);

groupsRoutes.delete('/groups/:slug', (c) => {
  groups.deleteGroup(c.get('user'), c.req.param('slug'));
  return c.json({ ok: true });
});

// A resource's group: {group: slug | null} or {newGroup: name}.
for (const [path, type] of [
  ['apps', 'app'],
  ['services', 'service'],
  ['projects', 'project'],
] as const)
  groupsRoutes.put(`/${path}/:slug/group`, async (c) =>
    c.json(groups.setResourceGroup(c.get('user'), type, c.req.param('slug'), await body(c))),
  );

// Group members that are services, with their template and category.
async function withKinds<T extends { type: string; slug: string }>(
  members: T[],
): Promise<(T & { template?: string; category?: string })[]> {
  if (!members.some((m) => m.type === 'service')) return members;
  const kinds = await serviceKinds();
  return members.map((m) => (m.type === 'service' && kinds.has(m.slug) ? { ...m, ...kinds.get(m.slug)! } : m));
}
