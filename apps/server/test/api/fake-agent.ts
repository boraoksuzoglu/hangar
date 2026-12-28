// The fake agent: answers like apps/agent, without Docker.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { mergeTemplates, mailTemplateViews } from '../../../agent/src/supabase/mail-templates.ts';
import { type AgentError } from '../../../agent/src/supabase/projects.ts';
import {
  agentCalls,
  fake,
  mainMarks,
  mainOriginDeletes,
  bucketOnly,
  created,
  HEAD,
  hangarCalls,
  dir,
  proxySyncs,
  proxyState,
  proxyRefuses,
  proxyStaleReads,
  features,
  projectBodies,
  incomplete,
  upgraded,
  fakeFns,
  fakeSecrets,
  serviceTemplates,
  fakeServices,
  mainEnv,
  mainStaged,
  sizeCalls,
  serviceBackupBodies,
  serviceBackupFails,
  settingsCalls,
  logCleanups,
  mailStores,
  serverEnvAsks,
  serviceListFails,
  noServiceBackups,
  serviceBackupTimes,
  drillCalls,
  drillResult,
  drillItemLevel,
  hangarBackups,
  keptForgets,
  sourceWrites,
  workerSyncs,
  agentJobsRunning,
  jobRuns,
  extraBuckets,
  migrationCalls,
  appDeploys,
  fakeLogs,
  activateCalls,
  staticPrepares,
  secretFileWrites,
  containerActions,
  appEnv,
  appFolderCalls,
  appFolderData,
  folderVerifies,
  domainCalls,
  sqlCalls,
  vpnAsked,
} from './state.ts';
export const fakeAgent = http.createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  const body = raw ? JSON.parse(raw) : {};
  const url = req.url ?? '';
  agentCalls.push(`${req.method} ${url}`);
  if (fake.agentHold && fake.agentHold.call === `${req.method} ${url}`) await fake.agentHold.until;
  const send = (o: unknown, code = 200) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(o));
  };
  let m: RegExpExecArray | null;
  if (url === '/health') return send({ ok: true });
  if ((m = /^\/origins\/(apps|services|projects)\/([^/]+)$/.exec(url))) {
    mainMarks.set(`${m[1]}:${m[2]}`, body.mark);
    return send({ marked: body.mark });
  }
  if ((m = /^\/origins\/(apps|services|projects)\/([^/]+)\/verify$/.exec(url)))
    return mainMarks.get(`${m[1]}:${m[2]}`) === body.mark
      ? send({ verified: body.mark })
      : send({ error: 'this copy is not the original that move kept', code: 'MOVE_ORIGIN_MISMATCH' }, 409);
  // Removing a kept original: only the folder that carries that move's mark.
  if (req.method === 'DELETE' && body.origin !== undefined && (m = /^\/(apps|services|projects)\/([^/]+)$/.exec(url))) {
    mainOriginDeletes.push({ path: url, body });
    if (mainMarks.get(`${m[1]}:${m[2]}`) !== body.origin)
      return send({ error: 'this copy is not the original that move kept', code: 'MOVE_ORIGIN_MISMATCH' }, 409);
    mainMarks.delete(`${m[1]}:${m[2]}`);
  }
  if (url === '/vpn') {
    if (req.method === 'GET')
      return send({
        installed: !!vpnAsked.now,
        running: !!vpnAsked.now && !vpnAsked.broken,
        peers: vpnAsked.peers,
        targets: [],
        uses: vpnAsked.uses,
      });
    if (req.method === 'DELETE') vpnAsked.now = null;
    else if (body.port === 5555) return send({ error: 'in use', code: 'VPN_PORT_IN_USE', params: { port: 5555 } }, 409);
    else vpnAsked.now = body;
    return send({ installed: true, running: true, peers: [], targets: [] });
  }
  if (url === '/vpn/containers') return send({ containers: [{ name: 'other-db', ports: [27017] }] });
  if (url === '/backups') return send({ slugs: [...bucketOnly.keys()] });
  if ((m = /^\/backups\/([^/]+)$/.exec(url)) && bucketOnly.has(m[1]))
    return send({
      backups: bucketOnly.get(m[1])!.map((t) => ({
        prefix: `${m![1]}/${t}`,
        complete: true,
        objects: { 'db.dump.age': 100, 'manifest.json': 1 },
      })),
    });
  if ((m = /^\/projects\/([^/]+)\/restore$/.exec(url)) && req.method === 'POST') {
    created.add(m[1]);
    return send({ slug: m[1], report: ['database restored'], warnings: '' });
  }
  if (url === '/disk/usage') return send({ bytes: fake.disk, at: new Date().toISOString() });
  // A little slow, like a real check: concurrent creations overlap here.
  if (url.startsWith('/ports/')) return void setTimeout(() => send({ free: true }), 25);
  if (url === '/stats') return send({});
  const host = {
    cpuPercent: 12.5,
    cpus: 8,
    memTotal: 16e9,
    memUsed: 6e9,
    memAvailable: 10e9,
    swapTotal: 0,
    swapUsed: 0,
    load: [0.5, 0.4, 0.3],
    uptimeSeconds: 1000,
    diskTotal: 100e9,
    diskUsed: 30e9,
    diskFree: 70e9,
  };
  if (url === '/system/host') return send(host);
  if (fake.hangar && url.startsWith('/hangar/') && url !== '/hangar/source-bundle') {
    const v = {
      git: true,
      src: '/opt/hangar/src',
      branch: 'main',
      commit: HEAD,
      date: '2026-12-11T10:00:00Z',
      subject: 'Panel: x',
      version: '0.2.0',
      remote: `https://github.com/${fake.hangar.githubRepo}.git`,
      githubRepo: fake.hangar.githubRepo,
    };
    if (url === '/hangar/version') return send(v);
    hangarCalls.push({ path: url, body });
    const c = (n: number, subject: string) => ({
      commit: String(n).repeat(40).slice(0, 40),
      date: '2026-12-12T10:00:00Z',
      author: 'Ada',
      subject,
    });
    const behind = body.tag
      ? [c(9, `Release ${body.tag}`), c(8, 'Apps: something')]
      : [
          c(1, 'Panel: new Sistem page'),
          c(2, "Merge branch 'feature'"),
          c(3, 'Apps: faster deploys'),
          c(4, 'Fix a typo'),
          c(5, 'Panel: footer'),
        ];
    const target = {
      ref: body.tag ?? 'origin/main',
      commit: behind[0].commit,
      version: body.tag ? body.tag.slice(1) : '0.3.0',
    };
    if (url === '/hangar/update-check' && fake.hangar.fetchError) return send(fake.hangar.fetchError, 502);
    if (url === '/hangar/update-check')
      return send({
        ...v,
        target,
        behind,
        behindCount: behind.length + 70,
        ahead: 0,
        dirty: [],
        checkedAt: new Date().toISOString(),
      });
    if (url === '/hangar/update') return send({ started: true, to: behind[0], target });
  }
  if (url === '/hangar/source-bundle') {
    fs.mkdirSync(path.join(dir, 'nodes'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'nodes', 's.tgz'), 'tgz-bytes');
    return send({ file: 'nodes/s.tgz', commit: 'c'.repeat(40) });
  }
  if (url === '/system')
    return send({
      host,
      groups: [
        { type: 'other', name: 'other-stack', memBytes: 2e9, cpu: 3, containers: 8 },
        { type: 'hangar', name: 'Hangar', memBytes: 2e8, cpu: 1, containers: 2 },
      ],
    });
  if (url === '/containers') return send({ containers: [] });
  if (url === '/projects') return send({ projects: [...created] });
  if (url === '/proxy/sites') {
    proxySyncs.push(body.sites);
    const revisions: Record<string, string> = {};
    for (const site of body.sites) {
      revisions[site.domain] = (++fake.proxyRev).toString(16).padStart(16, '0');
      proxyState[site.domain] = proxyRefuses.has(site.domain)
        ? { state: 'error', message: 'nginx -t failed: unknown directive', at: new Date().toISOString() }
        : { state: 'ok', message: 'active', at: new Date().toISOString(), rev: revisions[site.domain] };
    }
    for (const site of body.sites)
      if (site.catchAll)
        proxyState[`@catch-all:${site.slug}`] = { state: 'ok', message: 'active', at: new Date().toISOString() };
    return send({ requested: body.sites.map((s: { domain: string }) => s.domain), revisions });
  }
  if (url === '/proxy/status') {
    fake.proxyStatusReads++;
    const out = { ...proxyState };
    for (const [d, n] of proxyStaleReads)
      if (n > 0) {
        proxyStaleReads.set(d, n - 1);
        out[d] = { state: 'ok', message: 'active', at: new Date().toISOString(), rev: 'ffffffffffffffff' };
      }
    return send(out);
  }
  if ((m = /^\/projects\/([^/]+)\/features$/.exec(url))) {
    if (req.method === 'PUT') features.set(m[1], body.realtime === true);
    return send({ realtime: features.get(m[1]) ?? false });
  }
  if ((m = /^\/projects\/([^/]+)\/storage(\/check|\/move|\/disk)?$/.exec(url))) {
    if (m[2] === '/check' && body.secretAccessKey === 'wrong')
      return send({ error: 'no', code: 'STORAGE_BUCKET_REFUSED', params: { detail: 'HTTP 403' } }, 400);
    if (m[2] === '/check') return send({ ok: true });
    if (m[2] === '/move') fake.filesIn = body.bucket ?? '';
    return send({ backend: fake.filesIn ? 'bucket' : 'disk', bucket: fake.filesIn, left: 0, copied: 3, missing: 0 });
  }
  if ((m = /^\/projects\/([^/]+)$/.exec(url))) {
    if (req.method === 'POST') {
      created.add(m[1]);
      features.set(m[1], body.realtime === true);
      projectBodies.push({ slug: m[1], body });
    }
    if (req.method === 'DELETE') created.delete(m[1]);
    return send({ slug: m[1], exists: true, services: fake.studioUp ? [{ service: 'studio', state: 'running' }] : [] });
  }
  if ((m = /^\/projects\/([^/]+)\/upgrade$/.exec(url))) {
    const slug = m[1];
    if (req.method === 'POST') {
      if (fake.upgradeFails === 'download')
        return send({ error: 'NOT_STARTED: docker compose pull failed: manifest unknown' }, 500);
      if (fake.upgradeFails === 'start') {
        incomplete.add(slug);
        return send({ error: 'STARTED: health check failed: storage: HTTP 502' }, 500);
      }
      incomplete.delete(slug);
      upgraded.add(slug);
    }
    const old = { version: '0.8.3', commit: 'a'.repeat(40), date: '2026-10-16' };
    const cur = { version: '0.8.6', commit: 'b'.repeat(40), date: '2026-11-30' };
    return send({
      slug,
      current: upgraded.has(slug) ? cur : old,
      available: cur,
      upToDate: upgraded.has(slug),
      incomplete: incomplete.has(slug),
      changes: upgraded.has(slug)
        ? []
        : [{ service: 'auth', from: 'supabase/gotrue:v2.190.0', to: 'supabase/gotrue:v2.199.0' }],
      envAdded: [],
      notes: upgraded.has(slug)
        ? []
        : [{ version: '0.8.5', breaking: false, requires: ['Realtime migrations are one-way.'], guide: null }],
      blocked: null,
      report: ['ok'],
    });
  }
  if (/^\/projects\/([^/]+)\/functions$/.test(url))
    return send({
      enabled: fakeFns.size > 0,
      runtime: { state: fakeFns.size ? 'running' : 'absent', status: '' },
      verifyJwt: fake.verifyJwt,
      functions: [...fakeFns.entries()].map(([slug, f]) => ({
        slug,
        version: f.version,
        entrypoint: f.entrypoint,
        verify_jwt: f.verify_jwt,
        created_at: 1,
        updated_at: 2,
        files: f.files.length,
        bytes: 10,
      })),
      secrets: [...fakeSecrets.keys()],
    });
  if ((m = /^\/projects\/([^/]+)\/functions\/([^/]+)$/.exec(url))) {
    const name = decodeURIComponent(m[2]);
    if (req.method === 'PUT') {
      if (!fakeFns.size && body.verifyJwt !== false) fake.verifyJwt = true;
      const v = (fakeFns.get(name)?.version ?? 0) + 1;
      fakeFns.set(name, {
        version: v,
        files: body.files,
        verify_jwt: body.verifyJwt,
        entrypoint: body.entrypoint ?? 'index.ts',
      });
      return send({
        slug: name,
        version: v,
        entrypoint: body.entrypoint ?? 'index.ts',
        created_at: 1,
        updated_at: 2,
        projectVerifyJwt: fake.verifyJwt,
      });
    }
    if (req.method === 'DELETE') {
      fakeFns.delete(name);
      return send({ deleted: name });
    }
    const f = fakeFns.get(name);
    if (!f) return send({ error: 'function not found' }, 404);
    return send({
      slug: name,
      version: f.version,
      entrypoint: f.entrypoint,
      created_at: 1,
      updated_at: 2,
      files: f.files,
    });
  }
  if (/\/functions-secrets$/.test(url)) {
    for (const k of body.unset ?? []) fakeSecrets.delete(k);
    for (const [k, v] of Object.entries(body.set ?? {})) fakeSecrets.set(k, v as string);
    return send({ names: [...fakeSecrets.keys()] });
  }
  if (/\/functions-verify-jwt$/.test(url)) {
    fake.verifyJwt = body.verifyJwt;
    return send({ verifyJwt: fake.verifyJwt });
  }
  if (/\/functions-logs/.test(url)) return send({ text: 'booted\n' });
  if (url === '/service-templates') return send({ templates: serviceTemplates });
  if (url === '/services') return send({ services: [...fakeServices.keys()] });
  // A service's .env (its passwords) for a move; staged ones become the .env on create.
  if (url === '/backup/env-files' && req.method === 'POST')
    return send({
      apps: {},
      services: Object.fromEntries(
        ((body.services ?? []) as string[])
          .filter((x) => fakeServices.has(x))
          .map((x) => [x, mainEnv.get(x) ?? `POSTGRES_PASSWORD=pw-${x}\nHANGAR_PORT=${fakeServices.get(x)!.port}\n`]),
      ),
    });
  if (url === '/restore/env-files' && req.method === 'PUT') {
    for (const [x, text] of Object.entries((body.services ?? {}) as Record<string, string>)) mainStaged.set(x, text);
    return send({
      apps: {},
      services: Object.fromEntries(Object.keys(body.services ?? {}).map((x) => [x, 'staged'])),
    });
  }
  if ((m = /^\/services\/([^/]+)$/.exec(url))) {
    if (req.method === 'POST' && body.restoreEnv && mainStaged.has(m[1])) {
      mainEnv.set(m[1], mainStaged.get(m[1])!);
      mainStaged.delete(m[1]);
    }
    if (req.method === 'POST')
      fakeServices.set(m[1], {
        template: body.template,
        port: body.port,
        public: false,
        url: body.url,
        size: body.size ?? null,
        mode: body.mode ?? null,
        memory: body.memory,
        cpus: body.cpus,
      });
    if (req.method === 'DELETE') fakeServices.delete(m[1]);
    const f = fakeServices.get(m[1]);
    return send({
      slug: m[1],
      exists: !!f,
      containers: [{ service: 'main', state: 'running', health: 'healthy', status: 'Up' }],
      warnings: [],
      size: f?.size ?? null,
      mode: f?.mode ?? null,
      memory: f?.memory ?? null,
    });
  }
  if ((m = /^\/services\/([^/]+)\/connection$/.exec(url))) {
    const f = fakeServices.get(m[1])!;
    const scheme = f.template === 'redis' ? 'redis' : 'postgresql';
    const t = serviceTemplates.find((x) => x.id === f.template)!;
    return send({
      template: f.template,
      host: `hangar-svc-${m[1]}`,
      port: t.tcp?.port ?? t.web?.port,
      localPort: f.port,
      public: f.public,
      internalUrl: t.connection ? `${scheme}://u:secretpw@hangar-svc-${m[1]}:${t.tcp!.port}/app` : null,
      localUrl: t.connection ? `${scheme}://u:secretpw@127.0.0.1:${f.port}/app` : null,
      env: t.connection?.env ?? [],
      fields: {},
      login: t.login ? { user: 'admin', password: 'initialpw' } : null,
    });
  }
  if ((m = /^\/services\/([^/]+)\/public$/.exec(url))) {
    fakeServices.get(m[1])!.public = body.public;
    return send({ ok: true });
  }
  if ((m = /^\/services\/([^/]+)\/size$/.exec(url))) {
    sizeCalls.push({ slug: m[1], body });
    const f = fakeServices.get(m[1])!;
    const t = serviceTemplates.find((x) => x.id === f.template)!;
    Object.assign(f, {
      size: body.size,
      mode: body.mode ?? f.mode,
      memory: `${t.sizes!.find((p) => p.id === body.size)!.mb}m`,
    });
    return send({
      slug: m[1],
      exists: true,
      containers: [{ service: 'main', state: 'running', health: 'healthy', status: 'Up' }],
      size: f.size,
      mode: f.mode,
      memory: f.memory,
    });
  }
  if ((m = /^\/services\/([^/]+)\/url$/.exec(url))) {
    fakeServices.get(m[1])!.url = body.url;
    return send({ ok: true });
  }
  if (/^\/services\/[^/]+\/actions\/start$/.test(url) && fake.svcStartFails)
    return send({ error: 'docker compose up failed: container unhealthy' }, 500);
  if (/^\/services\/[^/]+\/actions\//.test(url)) return send({ ok: true });
  if (/^\/services\/[^/]+\/restore$/.test(url)) return send({ report: ['dump.rdb: restored'] });
  if ((m = /^\/services\/([^/]+)\/backup$/.exec(url))) {
    serviceBackupBodies.push({ slug: m[1], body });
    if (serviceBackupFails.has(m[1])) return send({ error: 'storage unavailable' }, 502);
    return send({ prefix: `_services/${m[1]}/2026-12-09/010000Z`, objects: { 'db.dump.age': 1234 } });
  }
  if (url === '/projects/mvproj/backup')
    return send({ prefix: 'mvproj/2026-12-09/010000Z', objects: { 'db.dump.age': 1234 } });
  if (url === '/upgrades')
    return send(
      Object.fromEntries([...created].map((s) => [s, { upToDate: upgraded.has(s), blocked: null, current: null }])),
    );
  if ((m = /^\/projects\/([^/]+)\/actions\/(.+)$/.exec(url))) {
    if (m[2] === 'studio-start') fake.studioUp = true;
    if (m[2] === 'studio-stop') fake.studioUp = false;
    return send({ ok: true });
  }
  if (/^\/projects\/([^/]+)\/values$/.test(url))
    return send(
      Object.fromEntries(body.keys.map((k: string) => [k, k === 'SMTP_PASS' ? 'fake_mail_password' : `value-of-${k}`])),
    );
  if ((m = /^\/projects\/([^/]+)\/settings$/.exec(url))) {
    settingsCalls.push({ slug: m[1], values: body.values });
    return send({ ok: true });
  }
  if (url === '/maintenance/logs') {
    logCleanups.push(body);
    return send({ containers: 1, lines: 7, bytes: 1, otherDriver: 0, authEvents: 0, problems: [], at: 'now' });
  }
  // The agent's own checks and texts, without its files and containers.
  if ((m = /^\/projects\/([^/]+)\/mail-templates$/.exec(url))) {
    try {
      if (req.method === 'PUT') mailStores[m[1]] = mergeTemplates(mailStores[m[1]] ?? {}, body.templates);
    } catch (e) {
      const { message, code, params, status } = e as AgentError;
      return send({ error: message, code, params }, status);
    }
    return send(mailTemplateViews(mailStores[m[1]] ?? {}));
  }
  if (/^\/projects\/([^/]+)\/clone$/.test(url)) {
    created.add(body.target);
    return send({ slug: body.target, report: ['new keys', 'database copied (3 auth users)'] });
  }
  if (url === '/backup/target/file')
    return send({ content: 'BACKUP_S3_ENDPOINT=https://x.r2.cloudflarestorage.com\n' });
  if (url === '/restore/server-env/from-backup') {
    serverEnvAsks.push(body);
    return send({
      from: '_hangar/2026-12-09/010000Z',
      apps: { farapp: 'A=1\n', other: 'B=2\n' },
      services: { farsvc: 'REDIS_PASSWORD=pw\n' },
      ...(fake.serverSources ? { sources: fake.serverSources } : {}),
    });
  }
  if ((m = /^\/service-backups\/([^/]+)$/.exec(url)) && serviceListFails.has(m[1]))
    return send({ error: 'rclone: connection reset' }, 502);
  if ((m = /^\/service-backups\/([^/]+)$/.exec(url)) && noServiceBackups.has(m[1])) return send({ backups: [] });
  if ((m = /^\/service-backups\/([^/]+)$/.exec(url)) && serviceBackupTimes.has(m[1]))
    return send({
      backups: serviceBackupTimes
        .get(m[1])!
        .map((t) => ({ prefix: `_services/${m![1]}/${t}`, complete: true, objects: {} })),
    });
  if ((m = /^\/service-backups\/([^/]+)$/.exec(url)))
    return send({ backups: [{ prefix: `_services/${m[1]}/2026-12-09/010000Z`, complete: true, objects: {} }] });
  if (url === '/backup/status' && fake.backupStatusDown) return send({ error: 'agent restarting' }, 503);
  if (url === '/backup/status' && fake.backupStatusBody) return send(fake.backupStatusBody);
  if (url === '/backup/status')
    return send({
      configured: fake.backupConfigured,
      bucket: fake.backupConfigured ? 'hangar-yedek' : null,
      hasRecipient: fake.backupConfigured,
    });
  if (url.startsWith('/drill/')) {
    drillCalls.push({ url, body });
    if (url === '/drill/preflight')
      return send({
        ok: fake.drillDiskOk,
        free: fake.drillDiskOk ? 80e9 : 3e9,
        total: 100e9,
        needed: 6e9,
        reserve: 5e9,
        busy: false,
        docker: true,
        images: ['supabase/postgres:x'],
        missingImages: [],
      });
    if (url === '/drill/registry') {
      if (fake.drillGate) await fake.drillGate;
      // The backup's registry: the live one, minus an app added since.
      const summary = { ...body.live, apps: body.live.apps.filter((a: { slug: string }) => a.slug !== 'drillnew') };
      return send({
        ...drillResult('ok'),
        checks: [{ name: 'registry', level: 'ok', detail: 'opened' }],
        summary,
        files: [
          'data/registry-backup.db',
          'data/secret.key',
          'data/github-app.json',
          'hangar.env',
          'servers/node-2/services/farsvc/.env',
          ...fake.drillSourceMarkers,
        ],
      });
    }
    if (url === '/drill/item') {
      if (fake.drillGate) await fake.drillGate;
      return send(drillResult(drillItemLevel));
    }
    return send({ ok: true });
  }
  if (url === '/backup/target') {
    if (req.method === 'PUT') {
      if (!String(body.bucket ?? '').length) return send({ error: 'bucket required' }, 400);
      fake.backupTarget = {
        provider: body.provider,
        bucket: body.bucket,
        endpoint: body.endpoint,
        accessKeyId: 'AKIA…',
        hasSecret: true,
        recipient: body.recipient,
      };
    }
    return send(fake.backupTarget ?? { configured: false });
  }
  if (url === '/backup/target/test') return send({ ok: true, objects: 3 });
  if (url === '/backup/hangar') {
    hangarBackups.push(body);
    return send({ prefix: '_hangar/2026-12-09/010000Z', bytes: 1000 });
  }
  if (url === '/restore/server-env') return send(fake.keptEnv);
  if (url === '/restore/server-env/forget') {
    keptForgets.push(body);
    return send({ removed: 1 });
  }
  if ((m = /^\/apps\/([^/]+)\/source(\/archive)?$/.exec(url)) && req.method === 'PUT') {
    sourceWrites.push({ slug: m[1], body });
    if (m[2] && !fs.existsSync(path.join(dir, body.file))) return send({ error: 'upload missing' }, 400);
    return send({
      count: 3,
      bytes: 300,
      excluded: 1,
      written: (body.files ?? []).length,
      deleted: 0,
      skipped: (body.files ?? [])
        .filter((f: { path: string }) => f.path.startsWith('node_modules/'))
        .map((f: { path: string }) => f.path),
    });
  }
  if ((m = /^\/apps\/([^/]+)\/workers$/.exec(url))) {
    if (req.method === 'PUT') workerSyncs.push({ slug: m[1], body });
    return send({
      workers: (req.method === 'PUT' ? (body.workers ?? []) : []).map((w: { name: string }) => ({
        name: w.name,
        state: 'running',
        status: 'Up 1 second',
      })),
      jobs: agentJobsRunning.has(m[1]) ? [`hangar-job-${m[1]}-nightly-abc123`] : [],
    });
  }
  if (/^\/apps\/([^/]+)\/jobs\/run$/.test(url)) {
    jobRuns.push(body);
    return send({
      code: body.command.includes('fail') ? 1 : 0,
      output: `ran ${body.command}`,
      timedOut: false,
      durationMs: 5,
    });
  }
  if (/^\/projects\/([^/]+)\/limits$/.test(url)) {
    if (req.method === 'PUT') fake.limits = { ...body.memory, cpus: body.cpus };
    return send({
      memory: { db: { value: fake.limits.db ?? '', default: '1g' } },
      cpus: fake.limits.cpus ?? '',
    });
  }
  if (url === '/stats/requests') {
    const ts = Math.floor(Date.now() / 60_000) * 60;
    return send({
      buckets: [
        { key: 'project-demo', ts, n: 10, e4: 2, e5: 0, bytes: 1000, api: { rest: 7, auth: 3 } },
        ...extraBuckets.splice(0),
      ],
    });
  }
  if (/^\/projects\/([^/]+)\/sizes$/.test(url)) return send({ db: 12_000_000, storage: 3_000_000 });
  if (/^\/projects\/([^/]+)\/pitr$/.test(url)) {
    if (fake.pitrStatusFails && req.method === 'GET') return send({ error: 'agent busy' }, 500);
    if (req.method === 'PUT') fake.pitrOn = !!body.enabled;
    return send({ enabled: fake.pitrOn, pending: 0, range: { from: null, to: null, bases: 0 } });
  }
  if (url === '/images/digests')
    return send(Object.fromEntries((body.refs ?? []).map((r: string) => [r, 'sha256:new'])));
  if (url === '/migrations/check') return send({ version: '17.6' });
  if ((m = /^\/migrations\/([^/]+)\/(dump|load)$/.exec(url))) {
    migrationCalls.push({ url, body });
    if (m[2] === 'load' && fake.migrationLoad === 'killed')
      return send({ error: 'the database load did not finish: psql exited 137: Killed' }, 502);
    return send(
      m[2] === 'dump' ? { sizes: { 'roles.sql': 10, 'schema.sql': 2000, 'data.sql': 5000 } } : fake.migrationLoad,
    );
  }
  if (req.method === 'DELETE' && url.startsWith('/migrations/')) return send({ removed: true });
  if (/\/functions-secrets\/values$/.test(url)) return send(Object.fromEntries(fakeSecrets));
  if ((m = /^\/apps\/([^/]+)\/deploy$/.exec(url))) {
    appDeploys.push(body);
    // A pinned commit that the repository no longer has.
    if (body.commit && body.repoUrl.includes('gonecommit'))
      return send({ error: `git checkout ${body.commit.slice(0, 12)} failed: reference is not a tree` }, 422);
    if (body.source !== 'upload' && body.repoUrl.includes('broken'))
      return send({ error: 'build failed (see the build log)' }, 422);
    // A static build behind the proxy: files on disk, no container.
    if (body.source !== 'upload' && body.repoUrl.includes('static-site') && body.staticFiles)
      return send({
        image: `hangar-app/${m[1]}:${body.deployId}`,
        container: null,
        static: true,
        site: { spa: true, has404: false, redirects: 2, headers: 1, warnings: 0 },
        commit: 'def456',
        commitMessage: 'site',
        kind: 'static:vite',
        containerPort: null,
        baseImages: { 'caddy:2.11.9-alpine': 'sha256:x' },
      });
    return send({
      image: `hangar-app/${m[1]}:${body.deployId}`,
      container: `hangar-app-${m[1]}-${body.deployId}`,
      commit: body.commit ?? 'abc123',
      commitMessage: 'init',
      kind: 'node',
      containerPort: 3000,
      baseImages: { 'node:22-alpine': 'sha256:old' },
    });
  }
  if ((m = /^\/apps\/([^/]+)\/containers\/[^/]+\/logs/.exec(url))) return send({ text: fakeLogs[m[1]] ?? '' });
  if ((m = /^\/apps\/([^/]+)\/run-image$/.exec(url))) return send({ container: `hangar-app-${m[1]}-${body.deployId}` });
  if ((m = /^\/apps\/([^/]+)\/activate$/.exec(url))) {
    activateCalls.push({ slug: m[1], body });
    return send({ ok: true });
  }
  if ((m = /^\/apps\/([^/]+)\/static\/prepare$/.exec(url))) {
    staticPrepares.push({ slug: m[1], image: body.image });
    return send({ id: Number(body.image.split(':')[1]), extracted: true, spa: true });
  }
  if (url === '/builder/stop') return send({ stopped: true });
  if ((m = /^\/apps\/([^/]+)\/secret-files$/.exec(url))) {
    if (req.method === 'PUT') secretFileWrites.push({ slug: m[1], files: body.files });
    return send({ count: (body.files ?? []).length, hash: '' });
  }
  if ((m = /^\/apps\/([^/]+)\/containers\/[^/]+\/(stop|start|restart)$/.exec(url))) {
    containerActions.push(`${m[1]} ${m[2]}`);
    return send({ ok: true });
  }
  if ((m = /^\/apps\/([^/]+)\/env$/.exec(url))) {
    if (req.method === 'PUT') appEnv[m[1]] = body.values;
    return send({ values: appEnv[m[1]] ?? {} });
  }
  if ((m = /^\/apps\/([^/]+)\/folders(\/[a-z]+)?$/.exec(url))) {
    const what = `${req.method} ${m[2] ?? ''}`.trim();
    if (what !== 'GET') appFolderCalls.push({ slug: m[1], what, body });
    const have = appFolderData.get(m[1]) ?? [];
    if (what === 'GET') return send({ folders: have });
    if (what === 'DELETE') {
      appFolderData.set(
        m[1],
        have.filter((f) => f.path !== body.path),
      );
      return send({ deleted: body.path });
    }
    if (what === 'POST /backup') {
      if (fake.appFoldersFail === 'backup') return send({ error: 'the bucket is full' }, 502);
      const objects = Object.fromEntries(have.map((f) => [f.path, f.bytes]));
      return send({ prefix: have.length ? `_apps/${m[1]}/2026-12-20/003000Z` : null, objects });
    }
    if (what === 'GET /backups')
      return send({
        backups: have.length ? [{ prefix: `_apps/${m[1]}/2026-12-20/003000Z`, complete: true, objects: {} }] : [],
      });
    if (fake.appFoldersFail === 'restore') return send({ error: 'the backup is damaged; nothing was changed' }, 400);
    return send({ restored: body.folders, left: [] });
  }
  if (url === '/app-backup/verify') {
    folderVerifies.push(body);
    const checks = [{ name: '/data', ok: true, detail: 'opens, 3 entries' }];
    return send({ source: body.source, ok: true, checks, durationMs: 5, backupAt: null });
  }
  if (/^\/apps\/[^/]+\/builds\/\d+\/log/.test(url)) return send({ text: '[hangar] ok\n', offset: 12, size: 12 });
  if (req.method === 'DELETE' && /^\/apps\/[^/]+$/.test(url)) return send({ ok: true });
  if (/\/domains$/.test(url)) {
    domainCalls.push(body);
    return send({ ok: true });
  }
  if (/\/sql$/.test(url)) {
    if (String(body.query).includes('storage.objects')) return send({ rows: [] });
    sqlCalls.push(body);
    return send({ rows: [{ answer: 42 }] });
  }
  if (/\/lints$/.test(url))
    return send({
      rows: [
        { name: 'rls_disabled', categories: ['SECURITY'] },
        { name: 'unindexed_fk', categories: ['PERFORMANCE'] },
      ],
    });
  send({ error: 'not found' }, 404);
});
