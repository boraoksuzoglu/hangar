// The fake outside world: GitHub, Telegram, Cloudflare, supabase.com and webhooks.

import http from 'node:http';
import crypto from 'node:crypto';
import {
  ghCalls,
  hookCalls,
  CF_TOKEN,
  fake,
  cloudCalls,
  CLOUD_REF,
  ghKeys,
  tgUpdates,
  tgMessages,
  hangarChangelogs,
  ghForbidden,
  ghChecks,
} from './state.ts';
export const fakeGithub = http.createServer(async (req, res) => {
  const url = req.url ?? '';
  ghCalls.push(`${req.method} ${url} ${(req.headers.authorization ?? '').split(' ')[0]}`);
  const send = (o: unknown, code = 200) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(o));
  };
  if (url === '/ok') return send({ ok: true });
  // Notification channels: Discord, Slack, ntfy and webhooks land here.
  if (url.startsWith('/hooks/')) {
    let raw = '';
    for await (const c of req) raw += c;
    hookCalls.push({ path: url, body: JSON.parse(raw), headers: req.headers });
    if (url === '/hooks/broken') return send({ message: 'Unknown Webhook' }, 404);
    if (url === '/hooks/slow') await new Promise((r) => setTimeout(r, 4000));
    return url.startsWith('/hooks/discord') ? res.writeHead(204).end() : send({ ok: true });
  }
  if (url.startsWith('/client/v4/')) {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    const ok = (result: unknown, extra = {}) => send({ success: true, errors: [], result, ...extra });
    if (req.headers.authorization !== `Bearer ${CF_TOKEN}`)
      return send({ success: false, errors: [{ code: 1000, message: 'Invalid API Token' }] }, 401);
    const u = new URL(url, 'http://x');
    const p = u.pathname.replace('/client/v4', '');
    if (p === '/zones')
      return ok([{ id: 'z1', name: 'example.org', account: { name: 'Ada' } }], { result_info: { total_pages: 1 } });
    if (p === '/zones/z1/dns_records' && req.method === 'GET')
      return ok(fake.cfRecords.filter((r) => r.name === u.searchParams.get('name')));
    if (p === '/zones/z1/dns_records' && req.method === 'POST') {
      const r = { id: `r${++fake.cfSeq}`, ...body };
      fake.cfRecords.push(r);
      return ok(r);
    }
    const rm = /^\/zones\/z1\/dns_records\/(.+)$/.exec(p);
    if (rm && req.method === 'DELETE') {
      fake.cfRecords = fake.cfRecords.filter((r) => r.id !== rm[1]);
      return ok({ id: rm[1] });
    }
    if (rm && req.method === 'PATCH') {
      const r = fake.cfRecords.find((x) => x.id === rm[1])!;
      Object.assign(r, body);
      return ok(r);
    }
    return send({ success: false, errors: [{ message: 'not found' }] }, 404);
  }
  if (url.startsWith('/v1/')) {
    let raw = '';
    for await (const c of req) raw += c;
    cloudCalls.push({ method: req.method ?? 'GET', url, body: raw ? JSON.parse(raw) : null });
    if (req.headers.authorization !== 'Bearer sbp_goodtoken_0123456789abcdef')
      return send({ message: 'Unauthorized' }, 401);
    const P = `/v1/projects/${CLOUD_REF}`;
    if (url === '/v1/projects')
      return send([
        {
          id: CLOUD_REF,
          name: 'Cloud App',
          region: 'eu-central-1',
          status: 'ACTIVE_HEALTHY',
          created_at: '2026-01-01',
          database: { version: '17.6.1.054' },
        },
      ]);
    if (url === `${P}/config/database/pooler`)
      return send([
        {
          database_type: 'PRIMARY',
          db_host: 'aws-0-eu-central-1.pooler.supabase.com',
          db_port: 6543,
          db_user: `postgres.${CLOUD_REF}`,
          db_name: 'postgres',
        },
      ]);
    if (url.startsWith(`${P}/api-keys`))
      return send([
        { name: 'anon', type: 'legacy', api_key: 'anon' },
        { name: 'service_role', type: 'legacy', api_key: 'svc' },
      ]);
    const FN = {
      id: 'dac60a76-857e-4175-b90a-84c1be629e2f',
      slug: 'hello',
      name: 'hello',
      version: 9,
      status: 'ACTIVE',
    };
    const fnMeta = {
      ...FN,
      verify_jwt: true,
      entrypoint_path: `file:///tmp/user_fn_${CLOUD_REF}_${FN.id}_9/source/supabase/functions/hello/index.ts`,
    };
    if (url === `${P}/functions`) return send(fake.cloudFunctions ? [fnMeta, { ...fnMeta, slug: 'lost' }] : []);
    if (url === `${P}/functions/hello`) return send(fnMeta);
    if (url === `${P}/functions/hello/body`) {
      const file = (name: string, text: string) =>
        `--b0\r\ncontent-disposition: form-data; name="file"; filename="/tmp/user_fn_${CLOUD_REF}_${FN.id}_8/source/supabase/functions/${name}"\r\ncontent-type: text/plain\r\n\r\n${text}\r\n`;
      res.writeHead(200, { 'content-type': 'multipart/form-data; boundary=b0' });
      return void res.end(`${file('hello/index.ts', 'serve()')}${file('_shared/cors.ts', 'cors')}--b0--\r\n`);
    }
    if (url === `${P}/secrets`)
      return send(req.method === 'GET' ? [{ name: 'SUPABASE_URL' }, { name: 'STRIPE_KEY' }] : {});
    if (url === `${P}/config/auth`)
      return send(
        req.method === 'GET'
          ? {
              site_url: 'https://app.example.org',
              disable_signup: false,
              jwt_exp: 3600,
              external_google_enabled: true,
              external_google_client_id: 'gid',
              external_google_additional_client_ids: 'gid-ios,gid-android',
              external_google_skip_nonce_check: true,
              // Native sign-in only: no secret to ask for.
              external_apple_enabled: true,
              external_apple_client_id: 'com.example.app',
              external_apple_secret: '',
              security_manual_linking_enabled: true,
              mailer_otp_exp: 3600,
              mailer_otp_length: 6,
              rate_limit_verify: 60,
              rate_limit_email_sent: 2,
              mailer_subjects_confirmation: 'Welcome to Example',
              mailer_templates_confirmation_content: '<p>{{ .Token }}</p>',
              mailer_templates_recovery_content: '<a href="{{ .Nope }}">x</a>',
              mailer_notifications_identity_linked_enabled: true,
              mailer_templates_identity_linked_notification_content: '<p>{{ .Provider }}</p>',
              smtp_host: null,
            }
          : {},
      );
    if (url === `${P}/database/query`) return send([{ users: 0, tables: 0, objects: 0 }]);
    return send({ message: 'not found' }, 404);
  }
  // App JWTs must verify with the app's public key.
  const auth = req.headers.authorization ?? '';
  if (auth.startsWith('Bearer ')) {
    const [h, p, sig] = auth.slice(7).split('.');
    if (!crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), ghKeys.publicKey, Buffer.from(sig, 'base64url')))
      return send({ message: 'bad jwt' }, 401);
  }
  if (req.method === 'POST' && url === '/app-manifests/goodcode123/conversions')
    return send({
      id: 123,
      slug: 'hangar-test',
      name: 'Hangar test',
      html_url: 'https://github.com/apps/hangar-test',
      pem: ghKeys.privateKey.export({ type: 'pkcs1', format: 'pem' }),
      webhook_secret: 'whsec-test',
      client_id: 'cid',
      owner: { login: 'example-org' },
    });
  const tgm = /^\/bot(\d+:[\w-]+)\/(\w+)$/.exec(url);
  if (tgm) {
    let raw = '';
    for await (const c of req) raw += c;
    if (tgm[1] !== '123456:ABCdefGHIjklMNOpqrSTUvwxYZ0123456789')
      return send({ ok: false, description: 'Unauthorized' }, 401);
    if (tgm[2] === 'getMe') return send({ ok: true, result: { username: 'hangar_test_bot' } });
    if (tgm[2] === 'getUpdates') return send({ ok: true, result: tgUpdates });
    if (tgm[2] === 'sendMessage') {
      tgMessages.push(JSON.parse(raw));
      return send({ ok: true, result: {} });
    }
  }
  // Hangar's own repo: public (acme/hangar, no token) or private (example-org/private-site, the installation token).
  const hr = /^\/repos\/(acme\/hangar|example-org\/private-site)\/(tags|releases|contents\/CHANGELOG\.md)\?(.*)$/.exec(
    url,
  );
  if (hr) {
    if (hr[1] === 'example-org/private-site' && req.headers.authorization !== 'token ghs_testtoken')
      return send({ message: 'Not Found' }, 404);
    if (hr[2] === 'tags') return send(new URLSearchParams(hr[3]).get('page') === '1' ? fake.hangarTags : []);
    if (hr[2] === 'releases') return send(fake.hangarReleases);
    const md = hangarChangelogs[new URLSearchParams(hr[3]).get('ref') ?? ''];
    return md === undefined
      ? send({ message: 'Not Found' }, 404)
      : send({ content: Buffer.from(md).toString('base64'), encoding: 'base64' });
  }
  if (url === '/app/installations')
    return send([
      { id: 77, account: { login: 'example-org' }, repository_selection: 'selected', permissions: fake.ghInstallPerms },
    ]);
  if (url === '/app')
    return send({
      id: 123,
      slug: 'hangar-test',
      owner: { login: 'example-org', type: 'User' },
      permissions: fake.ghAppPerms,
      events: fake.ghAppPerms.checks ? ['push', 'check_run', 'check_suite', 'status'] : ['push'],
    });
  const ck = /^\/repos\/example-org\/private-site\/commits\/([0-9a-f]{40})\/(check-runs|status|check-suites)\?/.exec(
    url,
  );
  if (ck) {
    if (req.headers.authorization !== 'token ghs_testtoken') return send({ message: 'Bad credentials' }, 401);
    if (ghForbidden.has(ck[1])) return send({ message: 'Resource not accessible by integration' }, 403);
    const c = ghChecks.get(ck[1]) ?? {};
    if (ck[2] === 'check-runs') return send({ total_count: (c.runs ?? []).length, check_runs: c.runs ?? [] });
    if (ck[2] === 'check-suites') return send({ total_count: (c.suites ?? []).length, check_suites: c.suites ?? [] });
    return send({ state: 'pending', sha: ck[1], statuses: c.statuses ?? [] });
  }
  if (url === '/app/installations/77/access_tokens')
    return send({ token: 'ghs_testtoken', expires_at: new Date(Date.now() + 3600_000).toISOString() });
  if (url.startsWith('/installation/repositories'))
    return send({
      repositories: [
        {
          full_name: 'example-org/private-site',
          private: true,
          default_branch: 'main',
          pushed_at: '2026-12-08T10:00:00Z',
        },
      ],
    });
  if (url.startsWith('/repos/example-org/private-site/branches')) return send([{ name: 'main' }, { name: 'dev' }]);
  send({ message: 'not found' }, 404);
});
