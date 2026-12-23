// The GitHub App, pushes and checks.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { call, waitApp, waitFor, mcp } from './harness.ts';
import { member, admin } from './sign-in.ts';
import { PANEL, appDeploys, CORE_PORT, dir, fake, ghChecks, ghForbidden } from './state.ts';

test('github: connect via manifest, private repo app, signed push deploys', async () => {
  assert.equal((await call('/api/github/status', { cookie: member })).json.connected, false);
  assert.equal(
    (await call('/api/github/manifest', { method: 'POST', cookie: member, body: {} })).status,
    403,
    'admins only',
  );
  const m = (await call('/api/github/manifest', { method: 'POST', cookie: admin, body: {} })).json;
  assert.match(m.action, /^https:\/\/github\.com\/settings\/apps\/new\?state=[0-9a-f]{32}$/);
  const manifest = JSON.parse(m.manifest);
  assert.equal(manifest.hook_attributes.url, `${PANEL}/api/github/webhook`);
  assert.deepEqual(manifest.default_events, ['push', 'check_run', 'check_suite', 'status']);
  assert.deepEqual(manifest.default_permissions, {
    contents: 'read',
    metadata: 'read',
    checks: 'read',
    statuses: 'read',
  });
  const state = m.action.split('state=')[1];
  assert.match(
    (await call(`/api/github/manifest/callback?code=goodcode123&state=wrong`, { cookie: admin })).location,
    /github_error/,
  );
  // Old state was consumed? No: a wrong state must not consume it.
  const cb = await call(`/api/github/manifest/callback?code=goodcode123&state=${state}`, { cookie: admin });
  assert.equal(cb.location, 'https://github.com/apps/hangar-test/installations/new');
  const st = (await call('/api/github/status', { cookie: member })).json;
  assert.equal(st.connected, true);
  assert.equal(JSON.stringify(st).includes('BEGIN'), false, 'private key never leaves the server');
  assert.equal(JSON.stringify(st).includes('whsec'), false, 'webhook secret never leaves the server');
  // Members (M6): the App's repos only where their own apps already use them; none here.
  assert.deepEqual((await call('/api/github/repos', { cookie: member })).json.repos, []);
  assert.equal(
    (await call('/api/github/branches?installation=77&repo=example-org/private-site', { cookie: member })).status,
    403,
  );
  const mc = await call('/api/apps', {
    method: 'POST',
    cookie: member,
    body: {
      name: 'Mine',
      slug: 'privm',
      repoUrl: 'https://github.com/example-org/private-site',
      domain: 'privm.example.com',
    },
  });
  assert.equal(mc.status, 201, mc.text);
  await waitApp('privm', member, (j) => j.deployments[0]?.status === 'live' || j.deployments[0]?.status === 'failed');
  assert.equal((appDeploys.at(-1) as any).gitToken, undefined, 'no installation token for a member');
  const mpayload = JSON.stringify({
    ref: 'refs/heads/main',
    repository: { full_name: 'example-org/private-site' },
    installation: { id: 77 },
  });
  await fetch(`http://127.0.0.1:${CORE_PORT}/api/github/webhook`, {
    method: 'POST',
    headers: {
      'x-forwarded-host': 'panel.example.com',
      'x-github-event': 'push',
      'x-hub-signature-256': `sha256=${crypto.createHmac('sha256', 'whsec-test').update(mpayload).digest('hex')}`,
      'content-type': 'application/json',
    },
    body: mpayload,
  });
  await waitApp(
    'privm',
    member,
    (j) => j.deployments.length >= 2 && ['live', 'failed'].includes(j.deployments[0].status),
  );
  assert.equal((appDeploys.at(-1) as any).gitToken, undefined, 'a push does not hand the installation to a member app');
  await call('/api/apps/privm', {
    method: 'PATCH',
    cookie: member,
    body: { name: 'Mine 2', repoUrl: 'https://github.com/example-org/private-site' },
  });
  await call('/api/apps/privm/deploy', { method: 'POST', cookie: member });
  await waitApp(
    'privm',
    member,
    (j) => j.deployments.length >= 3 && ['live', 'failed'].includes(j.deployments[0].status),
  );
  assert.equal((appDeploys.at(-1) as any).gitToken, undefined, 'nor a settings change');
  // A deploy still running refuses the delete (409); retry until it is gone (slow CI runners).
  await waitFor(
    async () =>
      (await call('/api/apps/privm', { method: 'DELETE', cookie: member, body: { confirm: 'privm' } })).status === 200,
    30_000,
  );

  const repos = (await call('/api/github/repos', { cookie: admin })).json.repos;
  assert.deepEqual(
    repos.map((r: { fullName: string }) => r.fullName),
    ['example-org/private-site'],
  );
  assert.deepEqual(
    (await call('/api/github/branches?installation=77&repo=example-org/private-site', { cookie: admin })).json.branches,
    ['main', 'dev'],
  );

  const c = await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: {
      name: 'Private',
      slug: 'priv',
      repoUrl: 'https://github.com/example-org/private-site',
      domain: 'priv.example.com',
    },
  });
  assert.equal(c.status, 201, c.text);
  await waitApp('priv', admin, (j) => j.app.status === 'live' && j.deployments[0].status === 'live');
  const firstDeploy = appDeploys.at(-1) as any;
  assert.equal(firstDeploy.gitToken, 'ghs_testtoken', 'installation token passed to the agent');

  const payload = JSON.stringify({
    ref: 'refs/heads/main',
    repository: { full_name: 'example-org/private-site' },
    installation: { id: 77 },
  });
  const sig = `sha256=${crypto.createHmac('sha256', 'whsec-test').update(payload).digest('hex')}`;
  const hook = async (signature: string, ev = 'push', bodyText = payload) =>
    fetch(`http://127.0.0.1:${CORE_PORT}/api/github/webhook`, {
      method: 'POST',
      headers: {
        'x-forwarded-host': 'panel.example.com',
        'x-github-event': ev,
        'x-hub-signature-256': signature,
        'content-type': 'application/json',
      },
      body: bodyText,
    });
  assert.equal((await hook('sha256=deadbeef')).status, 401);
  const before = appDeploys.length;
  const ok = await hook(sig);
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).deployed, ['priv']);
  await waitApp(
    'priv',
    admin,
    (j) => j.deployments.length >= 2 && j.deployments[0].trigger === 'push' && j.deployments[0].status === 'live',
  );
  assert.equal(appDeploys.length, before + 1);
  // An app disaster recovery has not brought back yet: a push does not
  // deploy it (restore-all does, once its project and services are back).
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb.prepare(`UPDATE apps SET status = 'restoring' WHERE slug = 'priv'`).run();
  rdb.close();
  assert.equal((await hook(sig)).status, 200);
  const held = await waitApp('priv', admin, (j) => j.deployments[0].status === 'cancelled');
  assert.match(held.deployments[0].error, /disaster recovery has not brought this app back yet/);
  assert.equal(held.app.status, 'restoring', 'still held');
  assert.equal(appDeploys.length, before + 1);
  const rdb2 = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  rdb2.prepare(`UPDATE apps SET status = 'live' WHERE slug = 'priv'`).run();
  rdb2.close();
  // Other branches do not deploy.
  const devPayload = JSON.stringify({ ref: 'refs/heads/dev', repository: { full_name: 'example-org/private-site' } });
  const devSig = `sha256=${crypto.createHmac('sha256', 'whsec-test').update(devPayload).digest('hex')}`;
  assert.deepEqual((await (await hook(devSig, 'push', devPayload)).json()).deployed, []);

  // Watch paths (a monorepo): a push deploys only the apps with a changed file under theirs.
  const pc = await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: {
      name: 'Private API',
      slug: 'privapi',
      repoUrl: 'https://github.com/example-org/private-site',
      domain: 'privapi.example.com',
      rootDir: 'backend',
    },
  });
  assert.equal(pc.status, 201, pc.text);
  await waitApp('privapi', admin, (j) => j.app.status === 'live');
  assert.deepEqual(pc.json.app.effectiveWatchPaths, ['backend'], 'default: the root folder');
  for (const watchPaths of [
    ['../x'],
    ['a/../b'],
    ['x'.repeat(201)],
    Array.from({ length: 21 }, (_, i) => `d${i}`),
    'not;ok',
  ])
    assert.equal(
      (await call('/api/apps/priv', { method: 'PATCH', cookie: admin, body: { watchPaths } })).status,
      400,
      JSON.stringify(watchPaths).slice(0, 40),
    );
  const wp = await call('/api/apps/priv', {
    method: 'PATCH',
    cookie: admin,
    body: { watchPaths: '/website/, packages/shared' },
  });
  assert.equal(wp.status, 200, wp.text);
  assert.deepEqual(wp.json.app.watchPaths, ['website', 'packages/shared']);
  const push = async (commits: unknown) => {
    const body = JSON.stringify({
      ref: 'refs/heads/main',
      repository: { full_name: 'example-org/private-site' },
      ...(commits === undefined ? {} : { commits }),
    });
    const r = await (
      await hook(`sha256=${crypto.createHmac('sha256', 'whsec-test').update(body).digest('hex')}`, 'push', body)
    ).json();
    for (const x of r.deployed)
      await waitApp(x, admin, (j) => j.deployments[0].status === 'live' || j.deployments[0].status === 'failed');
    return r;
  };
  assert.deepEqual(await push([{ added: [], modified: ['backend/src/index.ts'], removed: [] }]), {
    deployed: ['privapi'],
    skipped: ['priv'],
  });
  assert.deepEqual(
    await push([
      { added: ['website/index.html'], modified: [], removed: [] },
      { added: [], modified: [], removed: ['backend2/x'] },
    ]),
    { deployed: ['priv'], skipped: ['privapi'] },
  );
  assert.deepEqual(await push([{ added: [], modified: ['packages/shared/a.ts'], removed: [] }]), {
    deployed: ['priv'],
    skipped: ['privapi'],
  });
  assert.deepEqual(await push([{ added: [], modified: ['README.md'], removed: [] }]), {
    deployed: [],
    skipped: ['priv', 'privapi'],
  });
  // Unknown file lists (force-push without commits, a commit without lists): everything deploys.
  assert.deepEqual((await push([])).deployed, ['priv', 'privapi']);
  assert.deepEqual((await push([{ id: 'x' }])).deployed, ['priv', 'privapi']);
  // Manual deploys always build.
  assert.equal((await call('/api/apps/privapi/deploy', { method: 'POST', cookie: admin })).status, 202);
  await waitApp('privapi', admin, (j) => j.deployments[0].status === 'live' && j.deployments[0].trigger === 'manual');
  const mtok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'watch' } })).json.token;
  const viaMcp = JSON.parse(
    (
      await mcp(mtok, 'tools/call', {
        name: 'app_update',
        arguments: { app: 'privapi', watch_paths: ['backend', 'shared'] },
      })
    ).json.result.content[0].text,
  );
  assert.deepEqual(viaMcp.watch_paths, ['backend', 'shared']);
  for (const t of (await call('/api/mcp/tokens', { cookie: admin })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: admin });
  await call('/api/apps/privapi', { method: 'DELETE', cookie: admin, body: { confirm: 'privapi' } });
  await call('/api/apps/priv', { method: 'DELETE', cookie: admin, body: { confirm: 'priv' } });
});

test("github: deploy only after the commit's checks pass", async () => {
  const sha = (n: number) => n.toString(16).padStart(4, '0').padEnd(40, 'c');
  const hook = async (ev: string, payload: unknown) => {
    const body = JSON.stringify(payload);
    const r = await fetch(`http://127.0.0.1:${CORE_PORT}/api/github/webhook`, {
      method: 'POST',
      headers: {
        'x-forwarded-host': 'panel.example.com',
        'x-github-event': ev,
        'x-hub-signature-256': `sha256=${crypto.createHmac('sha256', 'whsec-test').update(body).digest('hex')}`,
        'content-type': 'application/json',
      },
      body,
    });
    return { status: r.status, json: await r.json() };
  };
  const repository = { full_name: 'example-org/private-site' };
  const push = async (s: string, message = 'change') =>
    (
      await hook('push', {
        ref: 'refs/heads/main',
        after: s,
        head_commit: { message },
        repository,
        installation: { id: 77 },
      })
    ).json;
  const actions = { id: 15368, slug: 'github-actions', name: 'GitHub Actions' };
  const run = (name: string, status: string, conclusion: string | null = null, app: unknown = actions) => ({
    name,
    status,
    conclusion,
    app,
    html_url: `https://github.com/x/${name}`,
  });
  const waitFor = async (pred: (j: any) => boolean, ms = 5000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      const j = (await call('/api/apps/gated', { cookie: admin })).json;
      if (pred(j)) return j;
    }
    throw new Error(
      `not reached: ${JSON.stringify((await call('/api/apps/gated', { cookie: admin })).json.deployments.slice(0, 3)).slice(0, 900)}`,
    );
  };
  const dep = (j: any, commit: string) => j.deployments.find((d: any) => d.checks?.sha === commit);

  // Permissions: the panel says what the GitHub App and its installation lack.
  let st = (await call('/api/github/status', { cookie: member })).json;
  assert.deepEqual(st.checks, {
    app: false,
    events: false,
    installations: ['example-org'],
    settingsUrl: 'https://github.com/settings/apps/hangar-test/permissions',
  });
  fake.ghAppPerms = { ...fake.ghAppPerms, checks: 'read', statuses: 'read' };
  fake.ghInstallPerms = { ...fake.ghInstallPerms, checks: 'read', statuses: 'read' };
  st = (await call('/api/github/status', { cookie: member })).json;
  assert.deepEqual([st.checks.app, st.checks.events, st.checks.installations], [true, true, []]);

  // The setting; the first deploy (create) ignores it.
  for (const requiredChecks of [
    ['x'.repeat(201)],
    Array.from({ length: 21 }, (_, i) => `c${i}`),
    ['bad\u0001name'],
    '[oops',
  ]) {
    const r = await call('/api/apps', {
      method: 'POST',
      cookie: admin,
      body: {
        name: 'G',
        slug: 'gated-bad',
        repoUrl: 'https://github.com/example-org/private-site',
        domain: 'gb.example.com',
        requiredChecks,
      },
    });
    assert.equal(r.status, 400, JSON.stringify(requiredChecks).slice(0, 30));
    assert.match(r.json.code, /^APP_REQUIRED_CHECK/);
  }
  const c = await call('/api/apps', {
    method: 'POST',
    cookie: admin,
    body: {
      name: 'Gated',
      slug: 'gated',
      repoUrl: 'https://github.com/example-org/private-site',
      domain: 'gated.example.com',
      deployAfterChecks: true,
    },
  });
  assert.equal(c.status, 201, c.text);
  assert.equal(c.json.app.deployAfterChecks, true);
  assert.deepEqual(c.json.app.requiredChecks, []);
  await waitFor((j) => j.app.status === 'live' && j.deployments[0].status === 'live');
  const liveId = () =>
    (call('/api/apps/gated', { cookie: admin }) as Promise<any>).then((r) => r.json.app.liveDeploymentId);

  // 1. Pass: the push waits while CI runs, then deploys exactly that commit.
  const s1 = sha(1);
  ghChecks.set(s1, {
    runs: [run('test', 'in_progress')],
    suites: [{ status: 'in_progress', app: actions, latest_check_runs_count: 1 }],
  });
  const n1 = appDeploys.length;
  assert.deepEqual(await push(s1, 'feat: one\n\nbody'), { deployed: [], skipped: [], waiting: ['gated'] });
  let j = await waitFor((x) => dep(x, s1)?.checks.checkedAt && dep(x, s1).checks.items.length === 1);
  assert.equal(dep(j, s1).status, 'waiting');
  assert.equal(dep(j, s1).commit_message, 'feat: one');
  assert.deepEqual(
    dep(j, s1).checks.items.map((x: any) => [x.name, x.kind, x.state]),
    [['test', 'check', 'pending']],
  );
  // The job passed, but its suite still runs (a job that needs it has no check run yet).
  ghChecks.set(s1, {
    runs: [run('test', 'completed', 'success')],
    suites: [{ status: 'in_progress', app: actions, latest_check_runs_count: 1 }],
  });
  assert.deepEqual(
    (await hook('check_run', { action: 'completed', check_run: { head_sha: s1, app: actions }, repository })).json,
    { checking: ['gated'] },
  );
  j = await waitFor((x) => dep(x, s1).checks.items[0]?.state === 'success');
  assert.equal(dep(j, s1).status, 'waiting');
  assert.deepEqual(dep(j, s1).checks.busySuites, ['GitHub Actions']);
  const own = { id: 123, slug: 'hangar-test', name: 'Hangar test' };
  // Events, while the commit still waits: the poll may finish it as soon as GitHub says so.
  assert.deepEqual(
    (await hook('check_run', { action: 'created', check_run: { head_sha: s1, app: own }, repository })).json,
    { ignored: true },
  );
  assert.deepEqual((await hook('status', { sha: s1, context: 'hangar/deploy', state: 'pending', repository })).json, {
    ignored: true,
  });
  assert.deepEqual(
    (await hook('check_suite', { action: 'completed', check_suite: { head_sha: s1, app: actions }, repository })).json,
    { checking: ['gated'] },
  );
  // Hangar's own check run, suite and commit status are never waited on; a queued suite without runs is ignored.
  ghChecks.set(s1, {
    runs: [run('test', 'completed', 'success'), run('Hangar', 'in_progress', null, own)],
    statuses: [{ context: 'hangar/deploy', state: 'pending' }],
    suites: [
      { status: 'completed', conclusion: 'success', app: actions, latest_check_runs_count: 1 },
      { status: 'in_progress', app: own, latest_check_runs_count: 1 },
      { status: 'queued', app: { id: 9, name: 'Other CI' }, latest_check_runs_count: 0 },
    ],
  });
  j = await waitFor((x) => dep(x, s1).status === 'live');
  assert.equal(appDeploys.length, n1 + 1);
  assert.equal((appDeploys.at(-1) as any).commit, s1, 'the commit that passed is built');
  assert.match((appDeploys.at(-1) as any).notes[0], /^GitHub checks passed: test$/);
  const firstGated = dep(j, s1).id;

  // 2. Fail: a failed job or commit status skips the deploy; nothing changes on the server.
  const s2 = sha(2);
  ghChecks.set(s2, { runs: [run('lint', 'completed', 'success'), run('test', 'completed', 'failure')] });
  assert.deepEqual((await push(s2)).waiting, ['gated']);
  j = await waitFor((x) => dep(x, s2)?.status === 'skipped');
  assert.equal(dep(j, s2).error, 'GitHub checks failed: test');
  const s2b = sha(0x2b);
  ghChecks.set(s2b, { runs: [run('build', 'completed', 'cancelled')] });
  await push(s2b);
  j = await waitFor((x) => dep(x, s2b)?.status === 'skipped');
  assert.equal(dep(j, s2b).error, 'GitHub checks failed: build');
  const s2c = sha(0x2c);
  ghChecks.set(s2c, { statuses: [{ context: 'ci/circleci', state: 'pending' }] });
  await push(s2c);
  await waitFor((x) => dep(x, s2c)?.checks.items[0]?.state === 'pending');
  assert.deepEqual((await hook('status', { sha: s2c, context: 'ci/circleci', state: 'error', repository })).json, {
    checking: ['gated'],
  });
  ghChecks.set(s2c, { statuses: [{ context: 'ci/circleci', state: 'error' }] });
  j = await waitFor((x) => dep(x, s2c)?.status === 'skipped');
  assert.equal(dep(j, s2c).error, 'GitHub checks failed: ci/circleci');
  assert.equal(appDeploys.length, n1 + 1, 'no build for skipped commits');
  assert.equal(await liveId(), firstGated);

  // 3. Superseded: a newer push replaces the waiting one; only the latest commit deploys.
  const [s3, s4] = [sha(3), sha(4)];
  ghChecks.set(s3, { runs: [run('test', 'in_progress')] });
  ghChecks.set(s4, { runs: [run('test', 'in_progress')] });
  await push(s3);
  await waitFor((x) => dep(x, s3)?.status === 'waiting');
  await push(s4);
  j = await waitFor((x) => dep(x, s3)?.status === 'cancelled' && dep(x, s4)?.status === 'waiting');
  assert.match(dep(j, s3).error, /Replaced by a newer push \(0004ccc\)/);
  ghChecks.set(s3, { runs: [run('test', 'completed', 'success')] });
  ghChecks.set(s4, { runs: [run('test', 'completed', 'success')] });
  await hook('check_run', { action: 'completed', check_run: { head_sha: s3, app: actions }, repository });
  await waitFor((x) => dep(x, s4)?.status === 'live');
  assert.equal(appDeploys.length, n1 + 2);
  assert.equal((appDeploys.at(-1) as any).commit, s4);

  // 4. Required checks: only the named ones (matrix variants too); others are ignored.
  const upd = await call('/api/apps/gated', {
    method: 'PATCH',
    cookie: admin,
    body: { requiredChecks: 'test, Deploy Preview' },
  });
  assert.equal(upd.status, 200, upd.text);
  assert.deepEqual(upd.json.app.requiredChecks, ['test', 'Deploy Preview']);
  const s5 = sha(5);
  ghChecks.set(s5, {
    runs: [
      run('test (18)', 'completed', 'success'),
      run('test (20)', 'in_progress'),
      run('lint', 'completed', 'failure'),
    ],
    statuses: [{ context: 'Deploy Preview', state: 'success' }],
  });
  await push(s5);
  j = await waitFor((x) => dep(x, s5)?.checks.checkedAt);
  assert.equal(dep(j, s5).status, 'waiting', 'a failed check that is not required does not matter');
  ghChecks.set(s5, {
    runs: [
      run('test (18)', 'completed', 'success'),
      run('test (20)', 'completed', 'success'),
      run('lint', 'completed', 'failure'),
    ],
    statuses: [{ context: 'Deploy Preview', state: 'success' }],
  });
  await waitFor((x) => dep(x, s5)?.status === 'live'); // the poll sees it
  assert.equal((appDeploys.at(-1) as any).commit, s5);
  assert.match(
    (appDeploys.at(-1) as any).notes[0],
    /^Required GitHub checks passed: test \(18\), test \(20\), Deploy Preview$/,
  );

  // 5. No checks at all: deploys after the grace period and says so in the build log.
  await call('/api/apps/gated', { method: 'PATCH', cookie: admin, body: { requiredChecks: [] } });
  const s6 = sha(6);
  const t6 = Date.now();
  await push(s6);
  await waitFor((x) => dep(x, s6)?.status === 'live');
  assert.ok(Date.now() - t6 >= 1400, 'waited for the grace period');
  assert.match(
    (appDeploys.at(-1) as any).notes[0],
    /^The commit has no GitHub checks; waited 2 seconds, deploying anyway\.$/,
  );

  // 6. A manual deploy ignores the setting and cancels the wait.
  const s7 = sha(7);
  ghChecks.set(s7, { runs: [run('test', 'queued')] });
  await push(s7);
  await waitFor((x) => dep(x, s7)?.status === 'waiting');
  const n7 = appDeploys.length;
  assert.equal((await call('/api/apps/gated/deploy', { method: 'POST', cookie: admin })).status, 202);
  j = await waitFor((x) => x.deployments[0].trigger === 'manual' && x.deployments[0].status === 'live');
  assert.equal(dep(j, s7).status, 'cancelled');
  assert.match(dep(j, s7).error, /A manual deploy was started/);
  assert.equal(appDeploys.length, n7 + 1);
  assert.equal((appDeploys.at(-1) as any).commit, undefined, 'a manual deploy builds the branch');

  // 7. Timeout: a required check that never comes.
  await call('/api/apps/gated', { method: 'PATCH', cookie: admin, body: { requiredChecks: ['e2e'] } });
  const s8 = sha(8);
  ghChecks.set(s8, { runs: [run('test', 'completed', 'success')] });
  await push(s8);
  j = await waitFor((x) => dep(x, s8)?.status === 'skipped', 9000);
  assert.match(
    dep(j, s8).error,
    /^The GitHub checks did not finish within 6 seconds\. Expected GitHub checks have not arrived: e2e$/,
  );

  // 8. The installation cannot read checks (permissions not accepted): skipped with the reason.
  const s9 = sha(9);
  ghForbidden.add(s9);
  await push(s9);
  j = await waitFor((x) => dep(x, s9)?.status === 'skipped');
  assert.match(
    dep(j, s9).error,
    /Could not read the GitHub checks: GitHub 403: Resource not accessible by integration.*"Checks" and "Commit statuses"/,
  );

  // MCP: the setting and a deployment's checks.
  const mtok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'checks' } })).json.token;
  const tool = async (name: string, args: unknown) =>
    JSON.parse((await mcp(mtok, 'tools/call', { name, arguments: args })).json.result.content[0].text);
  const info = await tool('app_update', { app: 'gated', required_checks: ['test'] });
  assert.equal(info.deploy_after_checks, true);
  assert.deepEqual(info.required_checks, ['test']);
  const s10 = sha(10);
  ghChecks.set(s10, { runs: [run('test', 'in_progress')] });
  await push(s10);
  await waitFor((x) => dep(x, s10)?.checks.checkedAt);
  const gd = await tool('app_get_deployment', { app: 'gated' });
  assert.equal(gd.status, 'waiting');
  assert.equal(gd.build_log, null);
  assert.deepEqual(gd.github_checks.required, ['test']);
  assert.deepEqual(gd.github_checks.checks, [
    { name: 'test', type: 'check_run', state: 'pending', detail: 'in_progress' },
  ]);
  assert.match(gd.next, /Waiting for the commit's GitHub checks/);
  const sk = await tool('app_get_deployment', { app: 'gated', deployment_id: dep(j, s9).id, log_bytes: 100 });
  assert.equal(sk.status, 'skipped');
  // Turning the setting off releases the waiting push.
  assert.equal((await tool('app_update', { app: 'gated', deploy_after_checks: false })).deploy_after_checks, false);
  await waitFor((x) => dep(x, s10)?.status === 'live');
  assert.equal((appDeploys.at(-1) as any).commit, s10);
  assert.match((appDeploys.at(-1) as any).notes[0], /Waiting for GitHub checks was turned off/);
  // Off: pushes deploy at once again.
  assert.deepEqual(await push(sha(11)), { deployed: ['gated'], skipped: [] });
  await waitFor((x) => x.deployments[0].status === 'live');

  for (const t of (await call('/api/mcp/tokens', { cookie: admin })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: admin });
  await call('/api/apps/gated', { method: 'DELETE', cookie: admin, body: { confirm: 'gated' } });
});
