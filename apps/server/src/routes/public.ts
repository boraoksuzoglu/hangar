// Without a session: the public status page, joining servers, uploads with a token.

import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { config } from '../lib/config.ts';
import { audit } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import * as uptime from '../monitoring/uptime.ts';
import { tokenUser } from '../mcp/server.ts';
import { sessionUser } from '../users/auth.ts';
import { agent } from '../lib/agent.ts';
import * as nodes from '../servers/nodes.ts';
import { appForUser, canAccessApp, getApp, appUrl, enqueueDeploy } from '../apps/apps.ts';
import { fail, SESSION_COOKIE, needs2faSetup, type Env } from './shared.ts';

export const publicRoutes = new Hono<Env>();

// Public status page (no session): only the monitors marked public.
// Never cached: a cached "closed" 404 (or an old list) would hide a monitor
// that was just marked public. The data is small and cheap to build.
publicRoutes.get('/public/status', (c) => {
  const s = uptime.publicStatus();
  return s ? c.json(s) : fail(c, 404, 'NOT_FOUND');
});

// ---- joining servers (no session: the node token or nothing) ----
publicRoutes.get('/nodes/install.sh', (c) =>
  c.body(nodes.installScript(), 200, {
    'content-type': 'text/x-shellscript; charset=utf-8',
    'cache-control': 'no-store',
  }),
);

// Files a joined server fetches from the panel (an uploaded source archive).
publicRoutes.get('/nodes/files', async (c) => {
  const m = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '');
  const main = !!m && nodes.isMainToken(m[1]);
  if (!m || (!main && !nodes.serverForToken(m[1]))) return fail(c, 401, 'TOKEN_INVALID');
  const name = c.req.query('name') ?? '';
  if (!/^uploads\/[a-z0-9-]+\.(tgz|zip)$/.test(name) && !(main && name === 'registry-backup.db'))
    return fail(c, 400, 'FILE_INVALID');
  const file = path.join(config.dataDir, name);
  if (!fs.existsSync(file)) return fail(c, 404, 'NOT_FOUND');
  return new Response(fs.readFileSync(file), {
    headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' },
  });
});

publicRoutes.get('/nodes/source.tgz', async (c) => {
  const m = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '');
  if (!m || !nodes.serverForToken(m[1])) return fail(c, 401, 'TOKEN_INVALID');
  nodes.notAway();
  const r = await agent<{ file: string; commit: string }>('POST', '/hangar/source-bundle', {}, 5 * 60_000);
  const data = fs.readFileSync(path.join(config.dataDir, r.file));
  return new Response(data, {
    headers: { 'content-type': 'application/gzip', 'x-hangar-commit': r.commit, 'cache-control': 'no-store' },
  });
});

// Upload an app's source as one archive (tar.gz or zip) and optionally
// deploy it: from the panel (session) or from a laptop with an MCP token:
//   tar czf - --exclude=node_modules --exclude=.next . | curl -T - -H "Authorization: Bearer hgr_…" "<panel>/api/apps/<slug>/source/archive?deploy=1"
publicRoutes.put('/apps/:slug/source/archive', async (c) => {
  const m = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '');
  let user = sessionUser(getCookie(c, SESSION_COOKIE));
  // A session gets the same 2FA-setup gate as every other session route (below); tokens follow /mcp's rules.
  if (user && needs2faSetup(c, user)) return fail(c, 403, 'TWO_FACTOR_SETUP_REQUIRED');
  if (!user && m) {
    const t = tokenUser(m[1]);
    if (t?.t.read_only) return fail(c, 403, 'TOKEN_SCOPE_FORBIDDEN');
    // A limited token's user reaches only its own apps (appForUser below).
    user = t?.user ?? null;
  }
  if (!user) return fail(c, 401, 'SESSION_OR_TOKEN_REQUIRED');
  const a = appForUser(user, c.req.param('slug'));
  if (a.repo_url) throw new HttpError(409, 'APP_SOURCE_FROM_GIT_UPLOAD');
  fs.mkdirSync(path.join(config.dataDir, 'uploads'), { recursive: true });
  const id = randomBytes(8).toString('hex');
  const file = path.join(config.dataDir, 'uploads', `${id}.part`);
  const body = c.req.raw.body;
  if (!body) throw new HttpError(400, 'ARCHIVE_REQUIRED');
  let size = 0;
  // pipeline: a file that cannot be written (no space, no permission) fails this request only.
  try {
    await pipeline(
      body as unknown as AsyncIterable<Uint8Array>,
      async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          size += chunk.length;
          if (size > 200 * 1024 * 1024) throw new HttpError(413, 'ARCHIVE_TOO_LARGE');
          yield chunk;
        }
      },
      fs.createWriteStream(file, { mode: 0o644 }),
    );
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw e;
  }
  // A large upload takes a while: still allowed, and still the same app?
  const still = m && !sessionUser(getCookie(c, SESSION_COOKIE)) ? tokenUser(m[1])?.user : user;
  const now = still && getApp(a.slug);
  if (!now || now.id !== a.id || !canAccessApp(still, now)) {
    fs.rmSync(file, { force: true });
    throw new HttpError(404, 'APP_NOT_FOUND');
  }
  // zip or tar.gz, told apart by the first bytes ("PK" / 1f 8b).
  const head = Buffer.alloc(2);
  const fd = fs.openSync(file, 'r');
  fs.readSync(fd, head, 0, 2, 0);
  fs.closeSync(fd);
  const name = `uploads/${id}.${head.toString('latin1') === 'PK' ? 'zip' : 'tgz'}`;
  fs.renameSync(file, path.join(config.dataDir, name));
  const r = await agent<{ count: number; bytes: number; excluded: number }>(
    'PUT',
    `/apps/${a.slug}/source/archive`,
    { file: name },
    15 * 60_000,
  );
  fs.rmSync(path.join(config.dataDir, name), { force: true }); // a joined server downloaded its own copy
  audit(user.id, 'app.source', a.slug, `archive ${r.count} files`);
  const d =
    c.req.query('deploy') === '1' || c.req.query('deploy') === 'true' ? enqueueDeploy(a, 'manual', user.id) : null;
  return c.json({ ...r, deployment_id: d?.id ?? null, url: appUrl(a) });
});
