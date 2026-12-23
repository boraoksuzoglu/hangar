// The GitHub App and its repositories.

import { Hono } from 'hono';
import * as github from '../apps/github.ts';
import { memberRepos } from '../apps/apps.ts';
import { adminOnly, fresh, body, fail, type Env } from './shared.ts';

export const githubRoutes = new Hono<Env>();

// ---- GitHub ----

githubRoutes.get('/github/status', async (c) => c.json(await github.status()));

githubRoutes.post('/github/manifest', adminOnly, async (c) => {
  fresh(c);
  return c.json(github.manifestFor(c.get('user'), String((await body(c)).org ?? '').trim()));
});

githubRoutes.get('/github/manifest/callback', adminOnly, async (c) => {
  try {
    const app = await github.manifestCallback(c.get('user'), c.req.query('code'), c.req.query('state'));
    return c.redirect(`${app.html_url}/installations/new`, 302);
  } catch (e) {
    return c.redirect(`/apps?github_error=${encodeURIComponent((e as Error).message)}`, 302);
  }
});

// Members see (and list branches of) only the repos their own apps already use (apps/repos.ts memberRepos).
githubRoutes.get('/github/repos', async (c) => {
  const u = c.get('user');
  const all = await github.repos();
  if (u.role === 'admin') return c.json({ repos: all });
  const mine = memberRepos(u);
  return c.json({ repos: all.filter((r) => mine.has(r.fullName.toLowerCase())) });
});

githubRoutes.get('/github/branches', async (c) => {
  const u = c.get('user');
  const repo = String(c.req.query('repo') ?? '');
  if (u.role !== 'admin' && !memberRepos(u).has(repo.toLowerCase())) return fail(c, 403, 'GITHUB_REPO_ADMIN_REQUIRED');
  return c.json({ branches: await github.branches(Number(c.req.query('installation')), repo) });
});

githubRoutes.delete('/github', adminOnly, (c) => {
  fresh(c);
  github.disconnect(c.get('user'));
  return c.json({ ok: true });
});
