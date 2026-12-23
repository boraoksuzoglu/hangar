// Users, invites, quotas, the panel's security settings and the audit log.

import { Hono } from 'hono';
import { config } from '../lib/config.ts';
import { audit, db, type User } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import * as quota from '../users/quotas.ts';
import { createInvite } from '../users/auth.ts';
import * as nodes from '../servers/nodes.ts';
import * as sec from '../users/security.ts';
import { adminOnly, ipOf, fresh, body, type Env } from './shared.ts';

export const usersRoutes = new Hono<Env>();

// ---- security settings (admin) ----

usersRoutes.get('/security', adminOnly, (c) => c.json({ ...sec.securitySettings(), yourIp: ipOf(c) }));

usersRoutes.put('/security', adminOnly, async (c) => {
  fresh(c);
  return c.json(sec.saveSecuritySettings(c.get('user'), await body(c)));
});

usersRoutes.post('/users/:id/reset-2fa', adminOnly, (c) => {
  fresh(c);
  const id = Number(c.req.param('id'));
  if (id === c.get('user').id) throw new HttpError(400, 'TWO_FACTOR_RESET_SELF');
  const u = db.prepare('SELECT id, email, role FROM users WHERE id = ?').get(id) as User | undefined;
  if (!u) throw new HttpError(404, 'USER_NOT_FOUND');
  sec.resetTwoFactor(c.get('user').id, u);
  return c.json({ ok: true });
});

usersRoutes.get('/audit', adminOnly, (c) => {
  const where: string[] = [];
  const args: (string | number)[] = [];
  const before = Number(c.req.query('before') ?? 0);
  if (before > 0) {
    where.push('a.id < ?');
    args.push(before);
  }
  const kinds = (c.req.query('kind') ?? '').split(',').filter((k) => /^[a-z0-9_]+$/.test(k));
  if (kinds.length) {
    where.push(`(${kinds.map(() => `(a.action = ? OR a.action LIKE ?)`).join(' OR ')})`);
    for (const k of kinds) args.push(k, `${k}.%`);
  }
  const q = (c.req.query('q') ?? '').trim().slice(0, 100);
  if (q) {
    where.push(
      `(a.action LIKE ? ESCAPE '\\' OR a.target LIKE ? ESCAPE '\\' OR a.detail LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\')`,
    );
    const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    args.push(like, like, like, like);
  }
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 100) || 100, 1), 500);
  const rows = db
    .prepare(
      `SELECT a.id, a.at, a.action, a.target, a.detail, a.user_id AS userId, u.email
       FROM audit a LEFT JOIN users u ON u.id = a.user_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY a.id DESC LIMIT ?`,
    )
    .all(...args, limit + 1) as { id: number }[];
  return c.json({ entries: rows.slice(0, limit), more: rows.length > limit });
});

usersRoutes.get('/users', adminOnly, async (c) => {
  await quota.freshDisk(5_000);
  const rows = db.prepare('SELECT id, email, role, created_at FROM users ORDER BY id').all() as (Omit<User, 'scope'> & {
    created_at: string;
  })[];
  // Each member's quota and what they use now (admins: unlimited).
  const users = await Promise.all(
    rows.map(async (u) => ({
      ...u,
      ...(u.role === 'member' ? await quota.quotaView(u.id) : { unlimited: true, quota: null, usage: null }),
    })),
  );
  const invites = db
    .prepare('SELECT email, role, expires_at FROM invites WHERE expires_at > ? ORDER BY email')
    .all(Date.now());
  return c.json({
    users,
    invites,
    defaults: quota.quotaDefaults(),
    presets: quota.PRESETS,
    servers: [{ id: 0, name: nodes.mainLabel() }, ...nodes.listServers().map((x) => ({ id: x.id, name: x.name }))],
    domainSuffix: config.domainSuffix || null,
  });
});

// ---- quotas (admin sets, everyone reads their own) ----
usersRoutes.put('/users/:id/quota', adminOnly, async (c) => {
  fresh(c);
  const b = await body(c);
  return c.json({
    quota: quota.setQuota(c.get('user'), Number(c.req.param('id')), b.quota === undefined ? b : b.quota),
  });
});

usersRoutes.put('/quota-defaults', adminOnly, async (c) => {
  fresh(c);
  const b = await body(c);
  return c.json({ defaults: quota.setQuotaDefaults(c.get('user'), b.quota === undefined ? b : b.quota) });
});

// Measure every resource's disk use now (it is measured every 10 minutes otherwise).
usersRoutes.post('/quota/disk/refresh', adminOnly, async (c) => {
  await quota.refreshDisk();
  return c.json({ ok: true });
});

usersRoutes.post('/users/invite', adminOnly, async (c) => {
  fresh(c);
  const b = await body(c);
  const email = String(b.email ?? '').trim();
  const role = b.role === 'admin' ? 'admin' : 'member';
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, 'EMAIL_INVALID');
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw new HttpError(409, 'EMAIL_TAKEN');
  const token = createInvite(email, role, c.get('user').id);
  audit(c.get('user').id, 'invite.create', email, role);
  return c.json({ url: `${config.panelUrl}/invite#token=${token}`, expiresInDays: 7 });
});

usersRoutes.patch('/users/:id', adminOnly, async (c) => {
  fresh(c);
  const id = Number(c.req.param('id'));
  const b = await body(c);
  if (b.role !== 'admin' && b.role !== 'member') throw new HttpError(400, 'ROLE_INVALID');
  if (id === c.get('user').id) throw new HttpError(400, 'ROLE_CHANGE_SELF');
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(b.role, id);
  // A new member (formerly an admin) gets the default quota unless they have one.
  if (b.role === 'member') quota.applyDefaults(id);
  audit(c.get('user').id, 'user.role', String(id), b.role);
  return c.json({ ok: true });
});

usersRoutes.delete('/users/:id', adminOnly, (c) => {
  fresh(c);
  const id = Number(c.req.param('id'));
  if (id === c.get('user').id) throw new HttpError(400, 'USER_DELETE_SELF');
  const owned = (db.prepare('SELECT count(*) AS n FROM projects WHERE owner_id = ?').get(id) as { n: number }).n;
  if (owned) throw new HttpError(409, 'USER_HAS_PROJECTS');
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  audit(c.get('user').id, 'user.delete', String(id));
  return c.json({ ok: true });
});

usersRoutes.delete('/invites/:email', adminOnly, (c) => {
  db.prepare('DELETE FROM invites WHERE email = ?').run(c.req.param('email') ?? '');
  return c.json({ ok: true });
});
