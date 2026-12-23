// MCP tokens and what they reach.

import { Hono } from 'hono';
import { config } from '../lib/config.ts';
import * as groups from '../groups/groups.ts';
import * as nodes from '../servers/nodes.ts';
import { createToken, listTokens, revokeToken, setTokenScope } from '../mcp/server.ts';
import { scopeOf, scopeView } from '../users/scope.ts';
import { fresh, body, type Env } from './shared.ts';

export const mcpTokensRoutes = new Hono<Env>();

// ---- MCP tokens ----

mcpTokensRoutes.get('/mcp/tokens', (c) =>
  c.json({
    url: `${config.panelUrl}/mcp`,
    tokens: listTokens(c.get('user')).map((t) => ({
      id: t.id,
      name: t.name,
      // null: everything the user reaches. Empty: all it was made for is deleted.
      scope: t.limited === 1 ? scopeView(scopeOf(t.id), nodes.mainLabel()) : null,
      readOnly: t.read_only === 1,
      createdAt: t.created_at,
      lastUsedAt: t.last_used_at,
      expiresAt: t.expires_at,
      expired: !!t.expires_at && new Date(t.expires_at.replace(' ', 'T') + 'Z').getTime() < Date.now(),
      noDestructive: t.no_destructive === 1,
    })),
  }),
);

mcpTokensRoutes.post('/mcp/tokens', async (c) => {
  fresh(c);
  const token = createToken(c.get('user'), await body(c));
  return c.json({ token, url: `${config.panelUrl}/mcp` }, 201);
});

mcpTokensRoutes.patch('/mcp/tokens/:id', async (c) => {
  fresh(c);
  setTokenScope(c.get('user'), Number(c.req.param('id')), (await body(c)).scope);
  return c.json({ ok: true });
});

// What a token can be limited to besides single projects, apps and services.
mcpTokensRoutes.get('/mcp/scope-options', (c) => {
  const u = c.get('user');
  const servers = nodes.listServers();
  return c.json({
    groups: groups.listGroups(u).map((g) => ({ ref: `group:${g.slug}`, name: g.name, members: g.members.length })),
    // With one server it would be the same as everything.
    servers:
      u.role === 'admin' && servers.length
        ? [{ id: 0, name: nodes.mainLabel() }, ...servers].map((s) => ({ ref: `server:${s.id}`, name: s.name }))
        : [],
  });
});

mcpTokensRoutes.delete('/mcp/tokens/:id', (c) => {
  revokeToken(c.get('user'), Number(c.req.param('id')));
  return c.json({ ok: true });
});
