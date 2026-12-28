// Dev only: a fake agent so the panel can be tried without Docker.
//   node tools/dev-fake-agent.mjs 54981
// then run the core with HANGAR_AGENT_SOCKET=54981 HANGAR_PROXY_MODE=none.
import http from 'node:http';
const port = Number(process.argv[2] ?? 54981);
const projects = new Map();
const envs = {};
const folders = {}; // slug -> persistent folders with data
const services = new Map();
const apps = new Set();
const fns = new Map(); // `${project}/${name}` -> { version, files, updated }
const fnSecrets = new Set(['STRIPE_SECRET_KEY']);
const settings = {}; // project slug -> saved .env values
const mails = {}; // project slug -> e-mail templates
const features = {}; // project slug -> components
let verifyJwt = true;
// Stable pseudo-random memory per name (dev only).
const memOf = (name, base) =>
  base * (0.6 + ((name.split('').reduce((a, c) => a + c.charCodeAt(0), 0) % 17) / 17) * 0.9);
const upgraded = new Set();
// Real template manifests, so the panel shows the real list.
import fs from 'node:fs';
import path from 'node:path';
const tplDir = new URL('../templates/services', import.meta.url).pathname;
const { sizingOf } = await import('../apps/agent/src/services/sizes.ts');
const { mailTemplateViews, mergeTemplates } = await import('../apps/agent/src/supabase/mail-templates.ts');
const { composeVolumes } = await import('../apps/agent/src/services/compose-volumes.ts');
const templates = fs
  .readdirSync(tplDir)
  .filter((d) => fs.existsSync(path.join(tplDir, d, 'service.json')))
  .map((d) => ({
    ...JSON.parse(fs.readFileSync(path.join(tplDir, d, 'service.json'), 'utf8')),
    id: d,
    ...(sizingOf(d) ?? {}),
    volumes: composeVolumes(fs.readFileSync(path.join(tplDir, d, 'compose.yml'), 'utf8')),
  }));
const workers = new Map(); // app slug -> worker names (the group canvas shows their state)
const upgradesJson = JSON.parse(
  fs.readFileSync(new URL('../templates/supabase/upstream/upgrades.json', import.meta.url), 'utf8'),
);
const svc = (studio) =>
  ['api-gw', 'auth', 'db', 'meta', 'realtime', 'rest', 'storage', ...(studio ? ['studio'] : [])].map((s) => ({
    service: s,
    state: 'running',
    health: 'healthy',
    status: 'Up 5 minutes (healthy)',
  }));
// What the core asked WireGuard to be (PUT /vpn).
let vpn = null;
http
  .createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const send = (o, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    const url = req.url;
    let m;
    if (url === '/health') return send({ ok: true, proxyMode: 'none' });
    if (url.startsWith('/ports/')) return send({ free: true });
    // Disk use per resource (soft disk quota).
    if (url === '/disk/usage')
      return send({
        bytes: Object.fromEntries([
          ...[...projects.keys()].map((k) => [`project:${k}`, memOf(k, 1.5e9)]),
          ...[...services.keys()].map((k) => [`service:${k}`, memOf(k, 4e8)]),
          ...[...apps].map((k) => [`app:${k}`, memOf(k, 3e8)]),
        ]),
        at: new Date().toISOString(),
      });
    if (url === '/projects') return send({ projects: [...projects.keys()] });
    // Which Supabase components a project runs (Yönetim → Bileşenler).
    if ((m = /^\/projects\/([^/]+)\/features$/.exec(url))) {
      const cur = (features[m[1]] ??= { auth: true, rest: true, storage: true, imgproxy: false, realtime: false });
      if (req.method === 'PUT') Object.assign(cur, body);
      return send({ ...cur, functions: false });
    }
    if (url === '/stats')
      return send({
        ...Object.fromEntries(
          [...projects.keys()].map((k) => [
            k,
            {
              memBytes: 750e6,
              cpu: 1,
              services: Object.fromEntries(svc(projects.get(k).studio).map((s) => [s.service, { memBytes: 100e6 }])),
            },
          ]),
        ),
        // Apps and services report per container too (the overview's group panel lists them).
        ...Object.fromEntries(
          [...apps].map((k) => [
            `app:${k}`,
            {
              memBytes: memOf(k, 1.2e8),
              cpu: 0.4,
              services: { [`hangar-app-${k}`]: { memBytes: memOf(k, 1.2e8), cpu: 0.4 } },
            },
          ]),
        ),
        ...Object.fromEntries(
          [...services.keys()].map((k) => [
            `svc:${k}`,
            {
              memBytes: memOf(k, 1e8),
              cpu: 0.2,
              services: { [services.get(k).template]: { memBytes: memOf(k, 1e8), cpu: 0.2 } },
            },
          ]),
        ),
      });
    if (url === '/proxy/sites' || url === '/proxy/status') return send({});
    const host = () => ({
      cpuPercent: 8 + Math.random() * 20,
      cpus: 8,
      memTotal: 16.3e9,
      memUsed: 5.6e9,
      memAvailable: 10.7e9,
      swapTotal: 4e9,
      swapUsed: 0,
      load: [1.06, 1.13, 1.24],
      uptimeSeconds: 84136,
      diskTotal: 161e9,
      diskUsed: 50.8e9,
      diskFree: 103.6e9,
    });
    if (url === '/system/host') return send(host());
    // Hangar's own updates (Ayarlar → Sistem): a checkout of example/hangar at
    // 0.2.0. This process also answers as the GitHub API for that repo: run the
    // core with HANGAR_GITHUB_API=http://127.0.0.1:<this port> to try the
    // stable channel.
    if (url.startsWith('/hangar/') || url.startsWith('/repos/example/hangar/') || url.startsWith('/maintenance/')) {
      const head = 'a1b2c3d'.padEnd(40, '0');
      const v = {
        git: true,
        src: '/opt/hangar/src',
        branch: 'main',
        commit: head,
        date: '2026-12-11T10:00:00Z',
        subject: 'Notifications: channels',
        version: '0.2.0',
        remote: 'https://github.com/example/hangar.git',
        githubRepo: 'example/hangar',
      };
      const c = (sha, subject, d) => ({
        commit: sha.padEnd(40, '0'),
        date: `2026-12-${d}T10:00:00Z`,
        author: 'Dev',
        subject,
      });
      const main = [
        c('f00d001', 'Panel: light theme', 16),
        c('f00d002', "Merge branch 'light'", 16),
        c('f00d003', 'Backups: restore drills every month', 15),
        c('f00d004', 'Panel: version in the footer', 14),
        c('f00d005', 'Fix the update log scroll', 13),
      ];
      if (url === '/hangar/version') return send(v);
      if (url === '/hangar/update-check') {
        const behind = body.tag ? [c('c0ffee1', 'Release v0.3.0', 15), ...main.slice(2)] : main;
        return send({
          ...v,
          target: {
            ref: body.tag ?? 'origin/main',
            commit: behind[0].commit,
            version: body.tag ? body.tag.slice(1) : '0.3.0',
          },
          behind,
          behindCount: behind.filter((x) => !x.subject.startsWith('Merge')).length,
          ahead: 0,
          dirty: [],
          checkedAt: new Date().toISOString(),
        });
      }
      if (url === '/hangar/update-log')
        return send({
          text: '[hangar] updating to v0.2.0 a1b2c3d Notifications: channels\n#1 building core\nHangar updated.\n[hangar] exit 0\n',
          running: false,
        });
      if (url === '/hangar/update') return send({ started: false, reason: 'dev: updates are not run' });
      if (url === '/maintenance/disk')
        return send({
          docker: [
            { type: 'Images', total: 40, active: 22, bytes: 9.1e9, reclaimable: 2.3e9 },
            { type: 'Build Cache', total: 120, active: 0, bytes: 3.2e9, reclaimable: 1.1e9 },
          ],
          disk: { total: 161e9, free: 103.6e9 },
        });
      if (url.startsWith('/repos/example/hangar/tags'))
        return send(
          ['v0.1.0', 'v0.2.0', 'v0.2.1', 'v0.3.0', 'v0.4.0-rc.1'].map((name, i) => ({
            name,
            commit: { sha: String(i).repeat(40) },
          })),
        );
      if (url.startsWith('/repos/example/hangar/releases'))
        return send([
          {
            tag_name: 'v0.2.1',
            body: '- Fixed the **update log** scrolling to the top.',
            draft: false,
            prerelease: false,
            published_at: '2026-12-13T09:00:00Z',
          },
        ]);
      if (url.startsWith('/repos/example/hangar/contents/CHANGELOG.md')) {
        const md =
          '# Changelog\n\n## [Unreleased]\n\n## [0.3.0] - 2026-12-15\n\n### Added\n\n- **Backup drills:** a monthly restore test of every backup, with a report.\n- Light theme for the panel (Ayarlar → Hesap).\n\n### Fixed\n\n- `./hangar update` keeps the proxy running. See [the docs](https://example.com/docs).\n\n## [0.2.0] - 2026-12-11\n\n- Versions and release notes.\n';
        return send({ content: Buffer.from(md).toString('base64'), encoding: 'base64' });
      }
    }
    if (url === '/system')
      return send({
        host: host(),
        groups: [
          { type: 'other', name: 'other-stack', memBytes: 2.1e9, cpu: 4.2, containers: 8 },
          { type: 'other', name: 'docker-compose', memBytes: 1.4e9, cpu: 2.1, containers: 8 },
          { type: 'hangar', name: 'Hangar', memBytes: 2.1e8, cpu: 0.4, containers: 3 },
          ...(vpn ? [{ type: 'vpn', name: 'WireGuard', memBytes: 2.4e7, cpu: 0.1, containers: 1 }] : []),
          ...[...projects.keys()].map((k) => ({
            type: 'supabase',
            name: k,
            memBytes: memOf(k, 7.6e8),
            cpu: 1.2 + (k.length % 4),
            containers: 7,
          })),
          ...[...apps].map((k) => ({
            type: 'app',
            name: k,
            memBytes: memOf(k, 1.2e8),
            cpu: 0.3 + (k.length % 3),
            containers: 1,
          })),
          ...[...services.keys()].map((k) => ({
            type: 'service',
            name: k,
            memBytes: memOf(k, services.get(k).template === 'plausible' ? 6.5e8 : 1e8),
            cpu: 0.2,
            containers: 1,
          })),
        ],
      });
    if (url === '/containers') return send({ containers: [] });
    if ((m = /^\/projects\/([^/]+)\/functions$/.exec(url))) {
      const list = [...fns.entries()]
        .filter(([k]) => k.startsWith(m[1] + '/'))
        .map(([k, f]) => ({
          slug: k.split('/')[1],
          version: f.version,
          entrypoint: 'index.ts',
          created_at: f.updated - 86400e3,
          updated_at: f.updated,
          files: f.files.length,
          bytes: f.files.reduce((a, x) => a + x.content.length, 0),
        }));
      return send({
        enabled: list.length > 0,
        runtime: { state: list.length ? 'running' : 'absent', status: 'Up' },
        verifyJwt,
        functions: list,
        secrets: [...fnSecrets],
      });
    }
    if ((m = /^\/projects\/([^/]+)\/functions\/([^/]+)$/.exec(url))) {
      const key = `${m[1]}/${decodeURIComponent(m[2])}`;
      if (req.method === 'PUT') {
        await new Promise((r) => setTimeout(r, 1200));
        const v = (fns.get(key)?.version ?? 0) + 1;
        fns.set(key, { version: v, files: body.files, updated: Date.now() });
        return send({
          slug: m[2],
          version: v,
          entrypoint: 'index.ts',
          created_at: Date.now(),
          updated_at: Date.now(),
          projectVerifyJwt: verifyJwt,
        });
      }
      if (req.method === 'DELETE') {
        fns.delete(key);
        return send({ deleted: m[2] });
      }
      const f = fns.get(key);
      if (!f) return send({ error: 'function not found' }, 404);
      return send({
        slug: m[2],
        version: f.version,
        entrypoint: 'index.ts',
        created_at: f.updated,
        updated_at: f.updated,
        files: f.files,
      });
    }
    if (/\/functions-secrets$/.test(url)) {
      for (const k of body.unset ?? []) fnSecrets.delete(k);
      for (const k of Object.keys(body.set ?? {})) fnSecrets.add(k);
      return send({ names: [...fnSecrets] });
    }
    if (/\/functions-verify-jwt$/.test(url)) {
      verifyJwt = body.verifyJwt;
      return send({ verifyJwt });
    }
    if (/\/functions-logs/.test(url))
      return send({
        text: '2026-12-09T10:00:00Z {"msg":"main function started"}\n2026-12-09T10:00:05Z POST /hello 200\n',
      });
    // WireGuard: every device after the first was here a minute ago.
    if (url === '/vpn/containers')
      return send({
        containers: [
          { name: 'shop-mongodb', ports: [27017] },
          { name: 'metrics', ports: [9090] },
        ],
      });
    if (url === '/vpn') {
      if (req.method === 'PUT') vpn = body;
      if (req.method === 'DELETE') vpn = null;
      const now = Math.floor(Date.now() / 1000);
      const peers = (vpn?.devices ?? []).slice(1).map((d) => ({
        publicKey: d.publicKey,
        handshake: now - 60,
        down: 734_003_200,
        up: 52_428_800,
      }));
      const uses = (vpn?.devices ?? []).flatMap((d, i) =>
        (vpn.targets ?? [])
          .filter((t) => d.targets.includes(t.id))
          .slice(0, 2)
          .map((t) => ({ device: d.address, address: t.address, port: t.vpnPort, ago: i * 240 })),
      );
      return send({ installed: !!vpn, running: !!vpn, peers, targets: (vpn?.targets ?? []).map((t) => t.id), uses });
    }
    if (url === '/service-templates') return send({ templates });
    if (url === '/services') return send({ services: [...services.keys()] });
    if (url === '/upgrades')
      return send(
        Object.fromEntries(
          [...projects.keys()].map((k) => [
            k,
            { upToDate: upgraded.has(k), blocked: null, current: '0.8.3', incomplete: false },
          ]),
        ),
      );
    if ((m = /^\/projects\/([^/]+)\/upgrade$/.exec(url))) {
      if (req.method === 'POST') {
        await new Promise((r) => setTimeout(r, 5000));
        upgraded.add(m[1]);
      }
      const done = upgraded.has(m[1]);
      const cur = { version: '0.8.6', commit: 'd65dacdb74d173f73839c98c09d74ddcc88a6502', date: '2026-11-30' };
      const notes = done
        ? []
        : Object.entries(upgradesJson)
            .filter(([k]) => ['0.8.4', '0.8.5', '0.8.6'].includes(k))
            .map(([k, v]) => ({
              version: k,
              breaking: v.breaking,
              requires: v.requires,
              guide: v.migration_guide_url,
            }));
      return send({
        slug: m[1],
        current: done
          ? cur
          : { version: '0.8.3', commit: 'bc27d2661edd09a5d0b8d76ce33da6d4071a756e', date: '2026-10-16' },
        available: cur,
        upToDate: done,
        incomplete: false,
        changes: done
          ? []
          : [
              ['api-gw', 'envoyproxy/envoy:v1.39.1', 'envoyproxy/envoy:v1.39.6'],
              ['auth', 'supabase/gotrue:v2.197.0', 'supabase/gotrue:v2.199.0'],
              ['realtime', 'supabase/realtime:v2.143.3', 'supabase/realtime:v2.177.1'],
              ['storage', 'supabase/storage-api:v1.81.0', 'supabase/storage-api:v1.98.7'],
              ['studio', 'supabase/studio:2026.10.12-sha-3699278', 'supabase/studio:2026.11.30-sha-2135b29'],
            ].map(([service, from, to]) => ({ service, from, to })),
        envAdded: [],
        notes,
        blocked: null,
        report: ['ok'],
      });
    }
    if ((m = /^\/services\/([^/]+)$/.exec(url))) {
      if (req.method === 'POST') {
        await new Promise((r) => setTimeout(r, 3000));
        services.set(m[1], { ...body, public: false });
      }
      if (req.method === 'DELETE') services.delete(m[1]);
      const sv = services.get(m[1]);
      const t = sv && templates.find((x) => x.id === sv.template);
      const names = t
        ? t.id === 'plausible'
          ? ['plausible', 'plausible_db', 'plausible_events_db']
          : t.id === 'wordpress'
            ? ['wordpress', 'db']
            : t.id === 'umami'
              ? ['umami', 'db']
              : [t.main]
        : [];
      return send({
        slug: m[1],
        exists: !!sv,
        containers: names.map((n) => ({
          service: n,
          state: 'running',
          health: 'healthy',
          status: 'Up 3 minutes (healthy)',
        })),
        warnings: [],
      });
    }
    if ((m = /^\/services\/([^/]+)\/connection$/.exec(url))) {
      const sv = services.get(m[1]);
      const t = templates.find((x) => x.id === sv.template);
      const env = new Map(
        Object.entries({
          ...t.defaults,
          POSTGRES_PASSWORD: 'f3a9c1d2e4b5a6978877',
          MONGO_PASSWORD: 'b1c2d3e4f5a6b7c8d9e0',
          REDIS_PASSWORD: 'c9d8e7f6a5b4c3d2e1f0',
          HANGAR_ADMIN_PASSWORD: 'a1b2c3d4e5f6a7b8c9d0e1f2',
        }),
      );
      const fill = (str, extra) => str.replace(/\$\{([A-Z0-9_]+)\}/g, (_, k) => extra[k] ?? env.get(k) ?? '');
      const port = t.tcp?.port ?? t.web?.port;
      return send({
        template: t.id,
        host: `hangar-svc-${m[1]}`,
        port,
        localPort: sv.port,
        public: sv.public,
        internalUrl: t.connection ? fill(t.connection.url, { HOST: `hangar-svc-${m[1]}`, PORT: String(port) }) : null,
        localUrl: t.connection ? fill(t.connection.url, { HOST: '127.0.0.1', PORT: String(sv.port) }) : null,
        env: t.connection?.env ?? [],
        fields: Object.fromEntries((t.connection?.fields ?? []).map((f) => [f, env.get(f) ?? ''])),
        login: t.login ? { user: t.login.user, password: env.get(t.login.passwordVar) } : null,
      });
    }
    if ((m = /^\/services\/([^/]+)\/public$/.exec(url))) {
      services.get(m[1]).public = body.public;
      return send({});
    }
    if (/^\/services\/[^/]+\/(url|actions\/.+)$/.test(url)) return send({});
    if ((m = /^\/services\/([^/]+)\/backup$/.exec(url))) {
      await new Promise((r) => setTimeout(r, 1500));
      return send({ prefix: `_services/${m[1]}/2026-12-09/010000Z`, objects: { 'db.dump.age': 52344 } });
    }
    if (url === '/backup/status') return send({ configured: true, bucket: 'demo' });
    // Stage 10 screens.
    if (url === '/maintenance/logs')
      return send({
        containers: 8,
        lines: body.days ? 12345 : 0,
        bytes: 2e6,
        otherDriver: 0,
        authEvents: 0,
        problems: [],
        at: new Date().toISOString(),
      });
    if ((m = /^\/projects\/([^/]+)\/mail-templates$/.exec(url))) {
      try {
        if (req.method === 'PUT') mails[m[1]] = mergeTemplates(mails[m[1]] ?? {}, body.templates);
      } catch (e) {
        return send({ error: e.message, code: e.code, params: e.params }, e.status);
      }
      return send(mailTemplateViews(mails[m[1]] ?? {}));
    }
    if ((m = /^\/projects\/([^/]+)\/settings$/.exec(url))) {
      settings[m[1]] = { ...settings[m[1]], ...body.values };
      return send({});
    }
    if ((m = /^\/projects\/([^/]+)\/limits$/.exec(url))) {
      globalThis.lim ??= {};
      if (req.method === 'PUT') Object.assign(globalThis.lim, body.memory ?? {}, { cpus: body.cpus });
      const defs = {
        db: '1g',
        realtime: '512m',
        storage: '384m',
        rest: '384m',
        auth: '256m',
        meta: '256m',
        'api-gw': '256m',
        studio: '768m',
        functions: '1g',
        imgproxy: '512m',
        supavisor: '512m',
      };
      return send({
        memory: Object.fromEntries(
          Object.entries(defs).map(([k, d]) => [k, { value: globalThis.lim[k] ?? '', default: d }]),
        ),
        cpus: globalThis.lim.cpus ?? '',
      });
    }
    if ((m = /^\/projects\/([^/]+)\/pitr$/.exec(url))) {
      if (req.method === 'PUT') globalThis.pitr = !!body.enabled;
      return send(
        globalThis.pitr
          ? {
              state: 'degraded',
              enabled: true,
              disabling: false,
              issues: ['backlog'],
              enabledAt: '2026-12-08T10:00:00Z',
              lastBase: '2026-12-09T03:00:00Z',
              lastShippedAt: new Date().toISOString(),
              pending: 3,
              oldestPendingAt: new Date(Date.now() - 40 * 60_000).toISOString(),
              range: { from: '2026-12-01T03:10:00Z', to: new Date().toISOString(), bases: 3 },
              windows: [
                // From before Hangar recorded identity: used only when chosen.
                {
                  generation: 'legacy',
                  from: '2026-11-20T03:10:00Z',
                  to: '2026-11-30T23:00:00Z',
                  bases: 2,
                  legacy: true,
                },
                {
                  generation: '7451234567890123456-20261201T030000Z',
                  from: '2026-12-01T03:10:00Z',
                  to: '2026-12-04T18:00:00Z',
                  bases: 1,
                },
                {
                  generation: '7451234567890123456-20261208T100000Z',
                  from: '2026-12-08T10:05:00Z',
                  to: new Date().toISOString(),
                  bases: 2,
                  current: true,
                },
              ],
              listError: null,
              localError: null,
            }
          : {
              state: 'disabled',
              enabled: false,
              disabling: false,
              issues: [],
              pending: 0,
              range: { from: null, to: null, bases: 0 },
              windows: [],
            },
      );
    }
    if (url === '/stats/requests') {
      if (globalThis.statsSent) return send({ buckets: [] });
      globalThis.statsSent = true;
      const now = Math.floor(Date.now() / 60_000) * 60;
      return send({
        buckets: [...new Set([...projects.keys(), 'shop', 'blog', 'crm'])].flatMap((k) =>
          Array.from({ length: 30 }, (_, i) => ({
            key: `project-${k}`,
            ts: now - i * 2400,
            n: 200 + Math.round(150 * Math.sin(i / 3)) + Math.round(Math.random() * 60),
            e4: Math.round(Math.random() * 12),
            e5: i % 9 === 0 ? 3 : 0,
            bytes: 90000,
            api: { rest: 150, auth: 40, storage: 25, realtime: 5 },
          })),
        ),
      });
    }
    if ((m = /^\/projects\/([^/]+)\/sizes$/.exec(url))) return send({ db: 48_300_000, storage: 212_000_000 });
    if ((m = /^\/projects\/([^/]+)\/schema-diff$/.exec(url)))
      return send({
        id: 'abcdef0123456789',
        empty: false,
        actions: 4,
        hazards: [],
        sql: 'ALTER TABLE "public"."todos" ADD COLUMN "done" boolean NOT NULL DEFAULT false;\nCREATE INDEX todos_done ON public.todos USING btree (done);\nCREATE POLICY "read all" ON "public"."todos" FOR SELECT TO PUBLIC USING (true);\nCREATE TABLE "public"."tags" ("id" integer NOT NULL, "name" text);\n',
      });
    if ((m = /^\/projects\/([^/]+)$/.exec(url))) {
      if (req.method === 'POST') {
        await new Promise((r) => setTimeout(r, 3000));
        projects.set(m[1], { studio: false });
      }
      if (req.method === 'DELETE') projects.delete(m[1]);
      return send({
        slug: m[1],
        exists: projects.has(m[1]),
        services: projects.has(m[1]) ? svc(projects.get(m[1]).studio) : [],
      });
    }
    if ((m = /^\/projects\/([^/]+)\/actions\/(.+)$/.exec(url))) {
      if (m[2] === 'studio-start') projects.get(m[1]).studio = true;
      if (m[2] === 'studio-stop') projects.get(m[1]).studio = false;
      return send({});
    }
    if ((m = /^\/projects\/([^/]+)\/values$/.exec(url)))
      return send(
        Object.fromEntries(
          body.keys.map((k) => [
            k,
            settings[m[1]]?.[k] !== undefined
              ? settings[m[1]][k]
              : /ENABLED|DISABLE|ENABLE_|SKIP_/.test(k)
                ? 'false'
                : k === 'SMTP_HOST'
                  ? 'supabase-mail'
                  : /^MAILER_OTP/.test(k)
                    ? ''
                    : k === 'JWT_EXPIRY'
                      ? '3600'
                      : /SECRET|PASS/.test(k)
                        ? ''
                        : `demo-${k.toLowerCase()}`,
          ]),
        ),
      );
    if ((m = /^\/apps\/([^/]+)\/deploy$/.exec(url))) {
      apps.add(m[1]);
      await new Promise((r) => setTimeout(r, 4000));
      const had = folders[m[1]] ?? [];
      const want = body.folders ?? [];
      folders[m[1]] = [
        ...had.map((f) => ({ ...f, used: want.includes(f.path) })),
        ...want.filter((p) => !had.some((f) => f.path === p)).map((p) => ({ path: p, bytes: 48_500_000, used: true })),
      ];
      return send({
        image: `hangar-app/${m[1]}:${body.deployId}`,
        container: `hangar-app-${m[1]}-${body.deployId}`,
        commit: 'a1b2c3d4e5f6',
        commitMessage: 'Add landing page',
        kind: m[1].includes('web')
          ? 'node:nextjs'
          : m[1].includes('landing')
            ? 'static:vite'
            : m[1].includes('shop')
              ? 'php:laravel'
              : 'node:node',
        containerPort: 3000,
      });
    }
    if ((m = /^\/apps\/([^/]+)\/workers$/.exec(url))) {
      if (req.method === 'PUT')
        workers.set(
          m[1],
          (body.workers ?? []).map((w) => w.name),
        );
      return send({
        workers: (workers.get(m[1]) ?? []).map((name) => ({ name, state: 'running', status: 'Up 2 minutes' })),
      });
    }
    if (/^\/apps\/[^/]+\/jobs\/run$/.test(url))
      return send({ code: 0, output: 'done\n', timedOut: false, durationMs: 800 });
    if (/^\/apps\/[^/]+\/(run-image|activate)$/.test(url)) return send({ container: 'x' });
    if (/^\/apps\/[^/]+\/secret-files$/.test(url))
      return send(req.method === 'PUT' ? { count: (body.files ?? []).length, hash: '' } : { files: [] });
    if (/^\/apps\/[^/]+\/containers\/[^/]+\/(stop|start|restart)$/.test(url)) return send({ ok: true });
    // A move marks its original (and checks the mark before removing or starting it).
    if (/^\/origins\/[a-z]+\/[^/]+(\/verify)?$/.test(url)) return send({ marked: body.mark, verified: body.mark });
    if ((m = /^\/apps\/([^/]+)\/folders(\/[a-z]+)?$/.exec(url))) {
      const list = (folders[m[1]] ??= []);
      if (m[2] === '/backup')
        return send({ prefix: `_apps/${m[1]}/2026-01-01/003000Z`, objects: { 'x.tar.age': 48_500_000 } });
      if (m[2] === '/backups') return send({ backups: [] });
      if (m[2] === '/restore') return send({ restored: body.folders, left: [] });
      if (req.method === 'DELETE') folders[m[1]] = list.filter((f) => f.path !== body.path);
      return send({ folders: folders[m[1]] });
    }
    if ((m = /^\/apps\/([^/]+)\/env$/.exec(url))) {
      if (req.method === 'PUT') envs[m[1]] = body.values;
      return send({ values: envs[m[1]] ?? { GREETING: 'hello' } });
    }
    if (/^\/apps\/[^/]+\/builds\/\d+\/log/.test(url)) {
      const off = Number(new URL(url, 'http://x').searchParams.get('offset') ?? 0);
      const full =
        '[hangar] cloning https://github.com/acme/web (main)\n[hangar] build: Node (Next.js, pnpm, node:22-alpine)\n#1 [internal] load build definition\n#5 DONE 12.3s\n[hangar] built in 18s\n[hangar] health check ok: GET / -> 200\n';
      return send({ text: full.slice(off), offset: full.length, size: full.length });
    }
    if (/^\/apps\/[^/]+\/containers\/[^/]+\/logs/.test(url))
      return send({ text: '2026-12-08T10:00:00Z listening on :3000\n' });
    if (req.method === 'DELETE' && /^\/apps\/[^/]+$/.test(url)) return send({});
    if (/\/logs\//.test(url)) return send({ text: '2026-12-08T10:00:00Z demo log line\n' });
    send({ error: 'not found' }, 404);
  })
  .listen(port, '127.0.0.1', () => console.log(`fake agent on ${port}`));
