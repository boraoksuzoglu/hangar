// Everything the core answers: Studio's gate, MCP, GitHub's webhook, the API (routes/) and the panel's files.

import { Hono, type Context } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { getCookie, setCookie } from 'hono/cookie';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './lib/config.ts';
import { HSTS, panelCsp } from './lib/security-headers.ts';
import { toErrorResponse } from './lib/errors.ts';
import { projectByDomain } from './supabase/projects.ts';
import {
  STUDIO_COOKIE,
  ensureStudio,
  gatewayBasicAuth,
  redeemTicket,
  startingPage,
  studioRunning,
  studioSession,
  touch,
} from './supabase/studio.ts';
import * as nodes from './servers/nodes.ts';
import { handleMcp } from './mcp/server.ts';
import * as github from './apps/github.ts';
import { log } from '../../agent/src/lib/log.ts';
import { type Env } from './routes/shared.ts';
import { api } from './routes/index.ts';

export const app = new Hono<Env>();

const hostOf = (c: Context) => (c.req.header('x-forwarded-host') ?? c.req.header('host') ?? '').toLowerCase();

app.onError((err, c) => {
  const r = toErrorResponse(err);
  if (r.internal) log.error('core', err);
  return c.json(r.body, r.status as 400);
});

// ---------------- Studio gate (requests on project domains) ----------------

// The project domain of a Studio request. A joined server's proxy relays these
// to the panel over HTTPS with its relay key and the original host; the host
// counts only for projects that server runs.
const studioHost = (c: Context) => {
  const relay = c.req.header('x-hangar-node');
  if (!relay) return hostOf(c);
  const s = nodes.serverForRelay(relay);
  const host = (c.req.header('x-hangar-host') ?? '').toLowerCase();
  const p = s ? projectByDomain(host) : undefined;
  return p && p.server_id === s!.id ? host : '';
};

app.get('/__hangar/studio-auth', async (c) => {
  // nginx auth_request needs 401; Caddy's forward_auth (which sends
  // X-Forwarded-Uri) passes the answer to the browser, so redirect instead.
  const deny = () => (c.req.header('x-forwarded-uri') ? c.redirect('/__hangar/studio-login', 302) : c.body(null, 401));
  const p = studioSession(studioHost(c), getCookie(c, STUDIO_COOKIE));
  if (!p) return deny();
  if (studioRunning(p) !== 'running') return deny();
  touch(p);
  c.header('X-Hangar-Studio-Auth', await gatewayBasicAuth(p));
  return c.body(null, 204);
});

app.get('/__hangar/studio-login', async (c) => {
  const host = studioHost(c);
  const ticket = c.req.query('ticket');
  if (ticket) {
    const r = redeemTicket(host, ticket);
    if (!r) return c.redirect(`${config.panelUrl}/`, 302);
    setCookie(c, STUDIO_COOKIE, r.cookie, {
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
      maxAge: 12 * 3600,
    });
    return c.redirect('/project/default', 302);
  }
  const p = studioSession(host, getCookie(c, STUDIO_COOKIE));
  if (!p) {
    const proj = projectByDomain(host);
    return c.redirect(proj ? `${config.panelUrl}/projects/${proj.slug}` : `${config.panelUrl}/`, 302);
  }
  if (studioRunning(p) === 'running') return c.redirect('/project/default', 302);
  ensureStudio(p).catch((e) => log.error('core', `studio start failed for ${p.slug}: ${e.message}`));
  return c.html(startingPage(getCookie(c, 'hangar_locale')));
});

// Everything else under /__hangar on a project domain does not exist.
app.all('/__hangar/*', (c) => c.body(null, 404));

// Only the panel's own host below this point.
app.use('*', async (c, next) => {
  if (config.proxyMode !== 'none' && hostOf(c) !== config.panelHost) return c.body(null, 404);
  await next();
  // Every panel response (security-headers.ts): HSTS only for an https panel.
  try {
    if (config.secureCookies) c.res.headers.set('Strict-Transport-Security', HSTS);
    c.res.headers.set('X-Content-Type-Options', 'nosniff');
  } catch {}
});

// ---------------- MCP ----------------

app.all('/mcp', (c) => handleMcp(c.req.raw));

// GitHub push webhooks: signed by GitHub, no session or CSRF header.
app.post('/api/github/webhook', async (c) => {
  const r = github.handleWebhook(
    c.req.header('x-github-event'),
    c.req.header('x-hub-signature-256'),
    await c.req.text(),
  );
  return c.json(r.result, r.status as 200);
});

app.route('/api', api);

// ---------------- panel UI (static SPA) ----------------

if (fs.existsSync(config.staticDir)) {
  app.use('/assets/*', serveStatic({ root: path.relative(process.cwd(), config.staticDir) }));
  const index = fs.readFileSync(path.join(config.staticDir, 'index.html'), 'utf8');
  const csp = panelCsp(index, config.secureCookies);
  app.get('*', (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Content-Security-Policy', csp);
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'same-origin');
    return c.html(index);
  });
} else {
  app.get('*', (c) => c.text('Panel build not found. Run: pnpm --filter panel build', 503));
}
