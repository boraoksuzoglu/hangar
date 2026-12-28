// The API: who may call it, then one router per subject. A new route goes into the file of its subject.

import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { config } from '../lib/config.ts';
import { sessionUser } from '../users/auth.ts';
import { type Env, fail, SESSION_COOKIE, needs2faSetup } from './shared.ts';
import { publicRoutes } from './public.ts';
import { signInRoutes } from './sign-in.ts';
import { accountRoutes } from './account.ts';
import { usersRoutes } from './users.ts';
import { projectsRoutes } from './projects.ts';
import { projectSettingsRoutes } from './project-settings.ts';
import { functionsRoutes } from './functions.ts';
import { appsRoutes } from './apps.ts';
import { appSettingsRoutes } from './app-settings.ts';
import { groupsRoutes } from './groups.ts';
import { servicesRoutes } from './services.ts';
import { serversRoutes } from './servers.ts';
import { movesRoutes } from './moves.ts';
import { failoverRoutes } from './failover.ts';
import { systemRoutes } from './system.ts';
import { notificationsRoutes } from './notifications.ts';
import { githubRoutes } from './github.ts';
import { domainsRoutes } from './domains.ts';
import { backupsRoutes } from './backups.ts';
import { uptimeRoutes } from './uptime.ts';
import { migrateRoutes } from './migrate.ts';
import { smtpRoutes } from './smtp.ts';
import { mcpTokensRoutes } from './mcp-tokens.ts';
import { vpnRoutes } from './vpn.ts';

// ---------------- API ----------------

export const api = new Hono<Env>();

// CSRF: mutating requests must carry a custom header (not sendable by plain
// cross-site forms) and, if present, a matching Origin.
api.use('*', async (c, next) => {
  // Bearer tokens (scripts, curl) are not sent by browsers on their own.
  const bearer = /^Bearer\s/i.test(c.req.header('authorization') ?? '');
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && !bearer) {
    if (c.req.header('x-hangar') !== '1') return fail(c, 403, 'CSRF_HEADER_MISSING');
    const origin = c.req.header('origin');
    if (origin && origin !== config.panelUrl) return fail(c, 403, 'CSRF_ORIGIN_MISMATCH');
  }
  c.header('Cache-Control', 'no-store');
  await next();
});

// No session yet: signing in, joining servers, what shows its own token.
api.route('/', publicRoutes);
api.route('/', signInRoutes);

// Everything below needs a session.
api.use('*', async (c, next) => {
  const user = sessionUser(getCookie(c, SESSION_COOKIE));
  if (!user) return fail(c, 401, 'SESSION_REQUIRED');
  c.set('user', user);
  // Accounts that must use 2-step login can only set it up until they do.
  if (needs2faSetup(c, user) && !/^\/api\/(me|logout)(\/|$)/.test(c.req.path))
    return fail(c, 403, 'TWO_FACTOR_SETUP_REQUIRED');
  await next();
});

api.route('/', accountRoutes);
api.route('/', usersRoutes);
api.route('/', projectsRoutes);
api.route('/', projectSettingsRoutes);
api.route('/', functionsRoutes);
api.route('/', appsRoutes);
api.route('/', appSettingsRoutes);
api.route('/', groupsRoutes);
api.route('/', servicesRoutes);
api.route('/', serversRoutes);
api.route('/', movesRoutes);
api.route('/', failoverRoutes);
api.route('/', systemRoutes);
api.route('/', notificationsRoutes);
api.route('/', githubRoutes);
api.route('/', domainsRoutes);
api.route('/', backupsRoutes);
api.route('/', uptimeRoutes);
api.route('/', migrateRoutes);
api.route('/', smtpRoutes);
api.route('/', mcpTokensRoutes);
api.route('/', vpnRoutes);

// Unknown API paths answer 404 in JSON (not the panel page).
api.all('*', (c) => fail(c, 404, 'NOT_FOUND'));
