// The shared mail server.

import { Hono } from 'hono';
import * as smtp from '../supabase/smtp.ts';
import { adminOnly, fresh, body, type Env } from './shared.ts';

export const smtpRoutes = new Hono<Env>();

// ---- shared SMTP (admin) ----
smtpRoutes.get('/smtp', adminOnly, (c) => c.json(smtp.smtpView()));

smtpRoutes.put('/smtp', adminOnly, async (c) => {
  fresh(c);
  return c.json(smtp.saveSmtp(c.get('user'), await body(c)));
});

smtpRoutes.delete('/smtp', adminOnly, (c) => {
  fresh(c);
  smtp.removeSmtp(c.get('user'));
  return c.json({ ok: true });
});

smtpRoutes.post('/smtp/test', adminOnly, async (c) => {
  const b = await body(c);
  return c.json(await smtp.testSmtp(c.get('user'), b, String(b.to ?? '')));
});

smtpRoutes.post('/smtp/apply', adminOnly, async (c) => {
  const b = await body(c);
  const slugs = Array.isArray(b.slugs) ? b.slugs.filter((x: unknown): x is string => typeof x === 'string') : [];
  return c.json(await smtp.applyToProjects(c.get('user'), slugs));
});
