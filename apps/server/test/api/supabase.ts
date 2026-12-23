// Supabase: upgrades, functions, backup settings, mail server, copies, supabase.com.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, mcp } from './harness.ts';
import { member, admin } from './sign-in.ts';
import {
  fake,
  fakeFns,
  settingsCalls,
  CLOUD_REF,
  migrationCalls,
  mailStores,
  compared,
  fakeSecrets,
  cloudCalls,
} from './state.ts';

test('supabase upgrade: plan, failed download, failed start + retry', async () => {
  const waitProject = async (pred: (p: any) => boolean) => {
    for (let i = 0; i < 50; i++) {
      const p = (await call('/api/projects/demo', { cookie: member })).json.project;
      if (pred(p)) return p;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('project did not reach the expected state');
  };
  const plan = (await call('/api/projects/demo/upgrade', { cookie: member })).json;
  assert.equal(plan.upToDate, false);
  assert.equal(plan.changes[0].service, 'auth');
  assert.equal(plan.notes[0].version, '0.8.5');
  assert.equal(plan.backupConfigured, false);
  assert.equal(
    (await call('/api/projects', { cookie: member })).json.projects.find((p: any) => p.slug === 'demo')
      .upgradeAvailable,
    true,
  );
  assert.equal((await call('/api/projects/adminproj/upgrade', { cookie: member })).status, 404);

  // Download fails: nothing changed, still running.
  fake.upgradeFails = 'download';
  assert.equal((await call('/api/projects/demo/upgrade', { method: 'POST', cookie: member, body: {} })).status, 202);
  const notStarted = await waitProject(
    (p) => p.status === 'running' && /running the old version/.test(p.statusMessage),
  );
  assert.match(notStarted.statusMessage, /upgrade failed/);

  // Start fails: the project is left on the new files in "error"; retry works.
  fake.upgradeFails = 'start';
  assert.equal((await call('/api/projects/demo/upgrade', { method: 'POST', cookie: member, body: {} })).status, 202);
  const half = await waitProject((p) => p.status === 'error');
  assert.match(half.statusMessage, /left incomplete/);
  assert.equal((await call('/api/projects/demo/upgrade', { cookie: member })).json.incomplete, true);
  fake.upgradeFails = false;
  assert.equal((await call('/api/projects/demo/upgrade', { method: 'POST', cookie: member, body: {} })).status, 202);
  const done = await waitProject((p) => p.status === 'running' && /Supabase upgraded/.test(p.statusMessage));
  assert.match(done.statusMessage, /v0\.8\.6/);
  assert.equal(
    (await call('/api/projects/demo/upgrade', { method: 'POST', cookie: member, body: {} })).status,
    400,
    'already up to date',
  );

  const actions = (await call('/api/audit?kind=project&limit=50', { cookie: admin })).json.entries.map(
    (e: any) => e.action,
  );
  for (const a of ['project.upgrade.start', 'project.upgrade', 'project.upgrade.failed'])
    assert.ok(actions.includes(a), a);
});

test('edge functions: deploy, list, secrets, JWT switch, MCP tools, delete', async () => {
  const st0 = (await call('/api/projects/demo/functions', { cookie: member })).json;
  assert.equal(st0.enabled, false);
  assert.equal(st0.baseUrl, 'https://demo.example.com/functions/v1');
  assert.equal(
    (await call('/api/projects/demo/functions/hello', { method: 'PUT', cookie: member, body: {} })).status,
    400,
    'files required',
  );
  const dep = await call('/api/projects/demo/functions/hello', {
    method: 'PUT',
    cookie: member,
    body: { files: [{ name: 'index.ts', content: 'Deno.serve(() => new Response("hi"))' }] },
  });
  assert.equal(dep.status, 200, dep.text);
  assert.equal(dep.json.version, 1);
  assert.equal(dep.json.projectVerifyJwt, true, 'JWT checks on by default');
  const st = (await call('/api/projects/demo/functions', { cookie: member })).json;
  assert.deepEqual(
    st.functions.map((f: { slug: string }) => f.slug),
    ['hello'],
  );
  assert.equal((await call('/api/projects/demo/functions/hello', { cookie: member })).json.files[0].name, 'index.ts');
  assert.equal((await call('/api/projects/adminproj/functions', { cookie: member })).status, 404);

  assert.deepEqual(
    (
      await call('/api/projects/demo/functions-secrets', {
        method: 'PUT',
        cookie: member,
        body: { set: { STRIPE_KEY: 'sk_test' } },
      })
    ).json.names,
    ['STRIPE_KEY'],
  );
  assert.equal(
    (
      await call('/api/projects/demo/functions-verify-jwt', {
        method: 'PUT',
        cookie: member,
        body: { verifyJwt: false },
      })
    ).status,
    200,
  );
  assert.equal(fake.verifyJwt, false);

  // MCP: Supabase's own tool names.
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'fn' } })).json.token;
  const names = (await mcp(tok, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  for (const n of [
    'supabase_list_functions',
    'supabase_get_function',
    'supabase_deploy_function',
    'supabase_set_function_secrets',
  ])
    assert.ok(names.includes(n), n);
  const list = await mcp(tok, 'tools/call', { name: 'supabase_list_functions', arguments: { project: 'demo' } });
  assert.match(JSON.stringify(list.json), /hello/);
  const md = await mcp(tok, 'tools/call', {
    name: 'supabase_deploy_function',
    arguments: {
      project: 'demo',
      name: 'webhook',
      entrypoint: 'index.ts',
      files: [{ name: 'index.ts', content: 'Deno.serve(() => new Response("ok"))' }],
    },
  });
  assert.doesNotMatch(JSON.stringify(md.json), /isError":true/, JSON.stringify(md.json).slice(0, 400));
  assert.ok(fakeFns.has('webhook'));
  const audits = (await call('/api/audit?kind=mcp,functions&limit=50', { cookie: admin })).json.entries.map(
    (e: { action: string }) => e.action,
  );
  assert.ok(audits.includes('mcp.functions.deploy') && audits.includes('functions.deploy'));

  assert.equal((await call('/api/projects/demo/functions/webhook', { method: 'DELETE', cookie: member })).status, 200);
  assert.equal((await call('/api/projects/demo/functions/hello', { method: 'DELETE', cookie: member })).status, 200);
  assert.equal(fakeFns.size, 0);
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
});

test('backup settings: target, schedule, per-item frequency', async () => {
  const g0 = (await call('/api/backup-settings', { cookie: admin })).json;
  assert.equal(g0.settings.frequency, 'daily');
  assert.ok(g0.items.some((i: { key: string }) => i.key === 'project:demo'));
  assert.equal((await call('/api/backup-settings', { cookie: member })).status, 403);
  assert.equal(
    (await call('/api/backup-settings', { method: 'PUT', cookie: admin, body: { time: '25:00' } })).status,
    400,
  );
  const put = await call('/api/backup-settings', {
    method: 'PUT',
    cookie: admin,
    body: { time: '03:15', frequency: '12h', hangar: true, items: { 'project:demo': 'off' } },
  });
  assert.equal(put.status, 200, put.text);
  const g = (await call('/api/backup-settings', { cookie: admin })).json;
  assert.equal(g.settings.time, '03:15');
  const demo = g.items.find((i: { key: string }) => i.key === 'project:demo');
  assert.equal(demo.override, 'off');
  assert.equal(demo.frequency, 'off');
  await call('/api/backup-settings', {
    method: 'PUT',
    cookie: admin,
    body: { ...g.settings, items: { 'project:demo': 'default' } },
  });
  assert.equal(
    (await call('/api/backup-settings', { cookie: admin })).json.items.find(
      (i: { key: string }) => i.key === 'project:demo',
    ).override,
    null,
  );

  assert.equal(
    (await call('/api/backup-target/test', { method: 'POST', cookie: admin, body: { bucket: 'b' } })).json.ok,
    true,
  );
  const t = await call('/api/backup-target', {
    method: 'PUT',
    cookie: admin,
    body: { provider: 'r2', bucket: 'hangar-yedek', endpoint: 'https://x.r2.cloudflarestorage.com' },
  });
  assert.equal(t.status, 200, t.text);
  assert.equal((await call('/api/backup-settings', { cookie: admin })).json.target.bucket, 'hangar-yedek');
});

test('shared SMTP: save, password hidden, apply to a project', async () => {
  assert.equal((await call('/api/smtp', { cookie: member })).status, 403);
  assert.equal((await call('/api/smtp', { cookie: admin })).json.configured, false);
  assert.equal(
    (await call('/api/smtp', { method: 'PUT', cookie: admin, body: { host: 'nope', port: 587, from: 'a@b.co' } }))
      .status,
    400,
  );
  const body = {
    host: 'smtp.resend.com',
    port: 587,
    user: 'resend',
    pass: 're_secret_value',
    from: 'no-reply@example.com',
    senderName: 'Example',
    autoApply: true,
    notify: false,
  };
  const s = await call('/api/smtp', { method: 'PUT', cookie: admin, body });
  assert.equal(s.status, 200, s.text);
  assert.equal(s.json.hasPass, true);
  assert.doesNotMatch(s.text, /re_secret_value/);
  // Saving again without the password keeps it.
  await call('/api/smtp', { method: 'PUT', cookie: admin, body: { ...body, pass: '' } });
  assert.equal((await call('/api/smtp', { cookie: admin })).json.hasPass, true);
  assert.equal(
    (await call('/api/smtp', { method: 'PUT', cookie: admin, body: { ...body, host: 'SMTP.Resend.com', pass: '' } }))
      .json.hasPass,
    true,
    'host case does not matter',
  );
  // A new host, port or user without a password drops the stored one.
  for (const change of [{ host: 'smtp.attacker.example' }, { port: 2525 }, { user: 'other' }]) {
    await call('/api/smtp', { method: 'PUT', cookie: admin, body });
    const r = await call('/api/smtp', { method: 'PUT', cookie: admin, body: { ...body, ...change, pass: '' } });
    assert.equal(r.json.hasPass, false, JSON.stringify(change));
  }
  await call('/api/smtp', { method: 'PUT', cookie: admin, body });
  const before = settingsCalls.length;
  const a = await call('/api/smtp/apply', { method: 'POST', cookie: admin, body: { slugs: ['demo'] } });
  assert.deepEqual(a.json.done, ['demo'], a.text);
  const sent = settingsCalls.slice(before).find((x) => x.slug === 'demo')!;
  assert.equal(sent.values.SMTP_HOST, 'smtp.resend.com');
  assert.equal(sent.values.SMTP_PASS, 're_secret_value');
  assert.equal(sent.values.SMTP_ADMIN_EMAIL, 'no-reply@example.com');
  assert.equal((await call('/api/smtp', { method: 'DELETE', cookie: admin })).status, 200);
});

test('copy a project', async () => {
  const r = await call('/api/projects/demo/clone', {
    method: 'POST',
    cookie: member,
    body: { name: 'Demo kopya', slug: 'demo-kopya', domain: 'demo-kopya.example.com' },
  });
  assert.equal(r.status, 202, r.text);
  for (
    let i = 0;
    i < 50 && (await call('/api/projects/demo-kopya', { cookie: member })).json.project.status !== 'running';
    i++
  )
    await new Promise((x) => setTimeout(x, 100));
  const p = (await call('/api/projects/demo-kopya', { cookie: member })).json.project;
  assert.equal(p.status, 'running');
  assert.match(p.statusMessage ?? p.status_message ?? '', /^Copied from Demo: /);
  assert.equal(
    (
      await call('/api/projects/demo/clone', {
        method: 'POST',
        cookie: member,
        body: { name: 'x', slug: 'demo-kopya' },
      })
    ).status,
    400,
    'slug taken',
  );
  await call('/api/projects/demo-kopya', { method: 'DELETE', cookie: member, body: { confirm: 'demo-kopya' } });
});

test('migration: token, import from supabase.com, export, MCP tools and prompts', async () => {
  assert.equal((await call('/api/migrate', { cookie: member })).status, 403);
  assert.equal((await call('/api/migrate', { cookie: admin })).json.hasToken, false);
  assert.equal(
    (await call('/api/migrate/token', { method: 'PUT', cookie: admin, body: { token: 'nope' } })).status,
    400,
  );
  assert.equal(
    (
      await call('/api/migrate/token', {
        method: 'PUT',
        cookie: admin,
        body: { token: 'sbp_badtoken_0123456789abcdef' },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call('/api/migrate/token', {
        method: 'PUT',
        cookie: admin,
        body: { token: 'sbp_goodtoken_0123456789abcdef' },
      })
    ).status,
    200,
  );
  const st = (await call('/api/migrate', { cookie: admin })).json;
  assert.equal(st.projects[0].ref, CLOUD_REF);
  assert.doesNotMatch(JSON.stringify(st), /goodtoken/);

  assert.equal(
    (await call('/api/migrate/import', { method: 'POST', cookie: admin, body: { ref: CLOUD_REF } })).status,
    400,
    'password required',
  );
  fake.cloudFunctions = true;
  const imp = await call('/api/migrate/import', {
    method: 'POST',
    cookie: admin,
    body: { ref: CLOUD_REF, dbPassword: 'pw', slug: 'cloud-app', domain: 'cloud-app.example.com' },
  });
  assert.equal(imp.status, 202, imp.text);
  let job = imp.json.job;
  for (let i = 0; i < 100 && job.status === 'running'; i++) {
    await new Promise((x) => setTimeout(x, 100));
    job = (await call(`/api/migrate/jobs/${job.id}`, { cookie: admin })).json.job;
  }
  // One SQL error in the load: it ran to the end, but it is not a clean move.
  assert.equal(job.status, 'partial', JSON.stringify(job.steps));
  assert.match(job.todo[0], /finished with warnings/);
  assert.equal(job.steps.at(-1).text, 'Move finished with warnings.');
  const dump = migrationCalls.find((c) => c.url.endsWith('/dump'))!;
  assert.equal(dump.body.endpoint.host, 'aws-0-eu-central-1.pooler.supabase.com');
  assert.equal(dump.body.endpoint.port, 5432, 'session pooler');
  assert.equal(dump.body.address, `${CLOUD_REF}.supabase.co`);
  // What the comparison with the source found is in the to-do list.
  const todo = job.todo.join('\n');
  assert.match(todo, /2 permissions more and 0 fewer/);
  assert.match(todo, /Vault secrets by hand.*api_key/);
  assert.match(todo, /switched off.*nightly/);
  assert.match(todo, /old project's address.*public\.call_old/);
  assert.deepEqual(migrationCalls.find((c) => c.url.endsWith('/load'))!.body.endpoint, { project: 'cloud-app' });
  // Its files come under the temporary folder of an older upload.
  const hello = fakeFns.get('hello')!;
  assert.deepEqual(
    hello.files.map((f: { name: string }) => f.name),
    ['hello/index.ts', '_shared/cors.ts'],
  );
  assert.match(todo, /Deploy these Edge Functions yourself.*lost/);
  fakeFns.delete('hello');
  fake.cloudFunctions = false;
  const auth = settingsCalls.filter((x) => x.slug === 'cloud-app').at(-1)!.values;
  assert.equal(auth.SITE_URL, 'https://app.example.org');
  assert.equal(auth.GOOGLE_CLIENT_ID, 'gid,gid-ios,gid-android');
  assert.equal(auth.GOOGLE_ENABLED, 'false', 'no secret yet, so off');
  assert.equal(auth.APPLE_ENABLED, 'true', 'no secret there either: works as it is');
  assert.ok(!job.todo.some((t: string) => /Apple/.test(t)));
  assert.equal(auth.ENABLE_MANUAL_LINKING, 'true');
  assert.equal(auth.EXTERNAL_SKIP_NONCE_CHECK, 'true');
  assert.equal(auth.MAILER_OTP_EXP, '3600');
  assert.equal(auth.RATE_LIMIT_VERIFY, '60');
  assert.equal('RATE_LIMIT_EMAIL_SENT' in auth, false, 'the limit of supabase.com’s own mail server stays there');
  // E-mail templates come along; one with a mistake is left out and noted.
  assert.deepEqual(mailStores['cloud-app'], {
    confirmation: { subject: 'Welcome to Example', body: '<p>{{ .Token }}</p>' },
    identity_linked: { body: '<p>{{ .Provider }}</p>', enabled: true },
  });
  assert.ok(job.todo.some((t: string) => /"recovery" was not taken over/.test(t)));
  assert.ok(job.todo.some((t: string) => /STRIPE_KEY/.test(t)));
  assert.ok(job.todo.some((t: string) => /Google/.test(t)));

  // Export the imported project back; the cloud target reports empty.
  fake.migrationLoad = {
    ...compared,
    errors: 0,
    sample: [],
    missing: { ...compared.missing, secrets: [] },
    grants: { extra: 0, missing: 0, sample: [] },
  };
  fakeSecrets.set('STRIPE_KEY', 'sk_live_x');
  const exp = await call('/api/migrate/export', {
    method: 'POST',
    cookie: admin,
    body: { project: 'cloud-app', ref: CLOUD_REF, dbPassword: 'pw' },
  });
  assert.equal(exp.status, 202, exp.text);
  job = exp.json.job;
  for (let i = 0; i < 100 && job.status === 'running'; i++) {
    await new Promise((x) => setTimeout(x, 100));
    job = (await call(`/api/migrate/jobs/${job.id}`, { cookie: admin })).json.job;
  }
  assert.equal(job.status, 'done', JSON.stringify(job.steps));
  const secrets = cloudCalls.find((c) => c.method === 'POST' && c.url.endsWith('/secrets'))!;
  assert.deepEqual(secrets.body, [{ name: 'STRIPE_KEY', value: 'sk_live_x' }]);
  const patch = cloudCalls.find((c) => c.method === 'PATCH' && c.url.endsWith('/config/auth'))!;
  assert.equal(patch.body.site_url, 'value-of-SITE_URL');
  assert.equal('jwt_exp' in patch.body, false, 'non-numeric values are skipped');
  // The notice is on there already, so only the texts are sent.
  const mails = cloudCalls.filter((c) => c.method === 'PATCH' && c.url.endsWith('/config/auth')).at(-1)!.body;
  assert.deepEqual(mails, {
    mailer_subjects_confirmation: 'Welcome to Example',
    mailer_templates_confirmation_content: '<p>{{ .Token }}</p>',
    mailer_templates_identity_linked_notification_content: '<p>{{ .Provider }}</p>',
  });
  fakeSecrets.clear();

  // A load that dies half-way (psql killed) fails the move; it is never "done".
  fake.migrationLoad = 'killed';
  const killed = await call('/api/migrate/export', {
    method: 'POST',
    cookie: admin,
    body: { project: 'cloud-app', ref: CLOUD_REF, dbPassword: 'pw' },
  });
  assert.equal(killed.status, 202, killed.text);
  job = killed.json.job;
  for (let i = 0; i < 100 && job.status === 'running'; i++) {
    await new Promise((x) => setTimeout(x, 100));
    job = (await call(`/api/migrate/jobs/${job.id}`, { cookie: admin })).json.job;
  }
  assert.equal(job.status, 'failed', JSON.stringify(job.steps));
  assert.match(job.error, /did not finish/);
  // An older Hangar on the server does not compare: not a clean move either.
  fake.migrationLoad = { errors: 0, sample: [] };
  job = (
    await call('/api/migrate/export', {
      method: 'POST',
      cookie: admin,
      body: { project: 'cloud-app', ref: CLOUD_REF, dbPassword: 'pw' },
    })
  ).json.job;
  for (let i = 0; i < 100 && job.status === 'running'; i++) {
    await new Promise((x) => setTimeout(x, 100));
    job = (await call(`/api/migrate/jobs/${job.id}`, { cookie: admin })).json.job;
  }
  assert.equal(job.status, 'partial', JSON.stringify(job.steps));
  assert.ok(job.todo.some((t: string) => /Update Hangar on the project's server/.test(t)));
  fake.migrationLoad = { errors: 1, sample: ['ERROR:  role "x" already exists'], ...compared };

  // MCP: admin token sees the migration tools and the prompts.
  const tok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'mig' } })).json.token;
  const init = await mcp(tok, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 't', version: '1' },
  });
  assert.ok(init.json.result.capabilities.prompts, JSON.stringify(init.json).slice(0, 300));
  const names = (await mcp(tok, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
  for (const n of [
    'supabase_cloud_list_projects',
    'supabase_cloud_import',
    'supabase_cloud_export',
    'supabase_cloud_move_status',
  ])
    assert.ok(names.includes(n), n);
  const prompts = (await mcp(tok, 'prompts/list')).json.result.prompts.map((p: { name: string }) => p.name);
  assert.deepEqual(prompts, ['move_from_supabase', 'move_to_supabase']);
  const got = (await mcp(tok, 'prompts/get', { name: 'move_to_supabase', arguments: { project: 'cloud-app' } })).json
    .result;
  assert.match(got.messages[0].content.text, /"cloud-app"/);
  assert.match(got.messages[0].content.text, /panel\.example\.com\/migrate/);
  const listed = await mcp(tok, 'tools/call', { name: 'supabase_cloud_list_projects', arguments: {} });
  assert.match(JSON.stringify(listed.json), new RegExp(CLOUD_REF));
  const status = await mcp(tok, 'tools/call', { name: 'supabase_cloud_move_status', arguments: {} });
  assert.match(JSON.stringify(status.json), /cloud-app/);
  // Member tokens do not.
  const mt = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'm' } })).json.token;
  assert.ok(
    !(await mcp(mt, 'tools/list')).json.result.tools.some((t: { name: string }) =>
      t.name.startsWith('supabase_cloud_'),
    ),
  );
  for (const c of [admin, member])
    for (const t of (await call('/api/mcp/tokens', { cookie: c })).json.tokens)
      await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: c });

  await call('/api/projects/cloud-app', { method: 'DELETE', cookie: admin, body: { confirm: 'cloud-app' } });
  assert.equal((await call('/api/migrate/token', { method: 'DELETE', cookie: admin })).status, 200);
});
