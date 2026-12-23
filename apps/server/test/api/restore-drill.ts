// Restore drills.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs';
import { call, waitFor, mcp } from './harness.ts';
import { admin, member } from './sign-in.ts';
import { agentCalls, fake, dir, GITHUB_PORT, drillCalls, hookCalls, folderVerifies } from './state.ts';

test('restore drill: guards, key handling, report, cancel, history, monthly schedule, MCP', async () => {
  const view = async () => (await call('/api/restore-drill', { cookie: admin })).json;
  const done = () => waitFor(async () => !(await view()).running, 20_000);
  const run = (body: Record<string, unknown>) =>
    call('/api/restore-drill/run', { method: 'POST', cookie: admin, body });
  assert.equal((await call('/api/restore-drill', { cookie: member })).status, 403);
  assert.equal((await call('/api/restore-drill/run', { method: 'POST', cookie: member, body: {} })).status, 403);
  const v0 = await view();
  assert.equal(v0.monthly, false);
  assert.equal(v0.hasKey, false);
  assert.equal(v0.last, null);
  assert.equal(v0.running, null);
  assert.equal(v0.runbookUrl, 'https://hangar.borao.dev/docs/disaster-recovery');
  // Monthly runs need a key kept on the server; a run needs a key.
  assert.equal(
    (await call('/api/restore-drill/settings', { method: 'PUT', cookie: admin, body: { monthly: true } })).status,
    400,
  );
  const KEY = 'AGE-SECRET-KEY-1DRILLTESTKEYQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ';
  // Without backup storage: said first, before any key is asked for.
  for (const body of [{}, { identity: KEY }]) {
    const nc = await run(body);
    assert.equal(nc.status, 400);
    assert.equal(nc.json.code, 'BACKUPS_NOT_CONFIGURED');
  }
  // "Back up all now" without storage: refused once, nothing is attempted.
  const before = agentCalls.length;
  const nn = await call('/api/backups/run-nightly', { method: 'POST', cookie: admin });
  assert.equal(nn.status, 409);
  assert.equal(nn.json.code, 'BACKUPS_NOT_CONFIGURED');
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(
    agentCalls.slice(before).filter((x) => /backup/.test(x) && !x.endsWith(' /backup/status')),
    [],
  );

  // Backups of everything there is, an app added after the registry backup,
  // and a channel for the backup events.
  fake.backupConfigured = true;
  assert.equal((await run({})).json.code, 'DRILL_KEY_REQUIRED');
  const wdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  const P = '2026-12-10/003000Z';
  const ins = wdb.prepare(
    `INSERT INTO backups (project_slug, prefix, status, trigger, bytes, finished_at) VALUES (?, ?, 'ok', 'nightly', 5000, datetime('now'))`,
  );
  ins.run('_hangar', `_hangar/${P}`);
  const projects = (
    wdb.prepare(`SELECT slug FROM projects WHERE status IN ('running', 'stopped', 'error')`).all() as { slug: string }[]
  ).map((r) => r.slug);
  const services = (
    wdb.prepare(`SELECT slug FROM services WHERE status IN ('running', 'stopped', 'error')`).all() as { slug: string }[]
  ).map((r) => r.slug);
  for (const p of projects) ins.run(p, `${p}/${P}`);
  for (const sv of services) ins.run(`svc:${sv}`, `_services/${sv}/${P}`);
  assert.ok(projects.includes('demo'));
  wdb
    .prepare(
      `INSERT INTO apps (slug, name, repo_url, port_a, port_b, status) VALUES ('drillnew', 'Drill New', '', 61901, 61902, 'new')`,
    )
    .run();
  // Two apps with persistent folders: one backed up, one deployed without a
  // backup of them. A backup from before the app is not its own.
  wdb
    .prepare(
      `INSERT INTO apps (slug, name, repo_url, port_a, port_b, status, folders, live_deployment_id) VALUES
         ('drillkeep', 'Drill Keep', 'acme/keep', 61903, 61904, 'live', '["/data"]', 1),
         ('drillgap', 'Drill Gap', 'acme/gap', 61905, 61906, 'live', '["/data"]', 1)`,
    )
    .run();
  ins.run('app:drillkeep', `_apps/drillkeep/${P}`);
  wdb
    .prepare(
      `INSERT INTO backups (project_slug, prefix, status, trigger, bytes, started_at) VALUES ('app:drillgap', '_apps/drillgap/2025-01-01/003000Z', 'ok', 'nightly', 1, '2025-01-01 00:30:00')`,
    )
    .run();
  const ch = await call('/api/notifications/channels', {
    method: 'POST',
    cookie: admin,
    body: {
      type: 'webhook',
      name: 'Drill',
      config: { url: `http://127.0.0.1:${GITHUB_PORT}/hooks/drill` },
      events: ['backup_failed', 'backup_ok'],
    },
  });
  assert.equal(ch.status, 200, ch.text);

  // Not enough disk on a server: refused before anything starts there.
  fake.drillDiskOk = false;
  drillCalls.length = 0;
  const full = await run({ identity: KEY });
  assert.equal(full.status, 409);
  assert.equal(full.json.code, 'DRILL_PREFLIGHT_FAILED');
  assert.match(full.json.params.detail, /free on disk/);
  assert.ok(drillCalls.some((c) => c.url === '/drill/preflight'));
  assert.ok(!drillCalls.some((c) => c.url === '/drill/begin'));
  assert.equal((await view()).running, null);
  fake.drillDiskOk = true;

  // A run with a pasted key; items wait at the gate.
  let open!: () => void;
  fake.drillGate = new Promise<void>((r) => (open = r));
  drillCalls.length = 0;
  const start = await run({ identity: KEY });
  assert.equal(start.status, 202, start.text);
  assert.ok(start.json.running);
  const pre = drillCalls.find((c) => c.url === '/drill/preflight')!.body;
  assert.ok(pre.items.some((i: { kind: string; bytes: number }) => i.kind === 'project' && i.bytes === 5000));
  // One drill at a time, and no verification alongside it.
  const twice = await run({ identity: KEY });
  assert.equal(twice.status, 409);
  assert.equal(twice.json.code, 'DRILL_ALREADY_RUNNING');
  const vr = await call('/api/backup-verify/run', { method: 'POST', cookie: admin, body: { identity: KEY } });
  assert.equal(vr.status, 409);
  assert.equal(vr.json.code, 'VERIFY_DRILL_RUNNING');
  await waitFor(() => drillCalls.some((c) => c.url === '/drill/registry'));
  const reg = drillCalls.find((c) => c.url === '/drill/registry')!.body;
  // The key goes to the agent for this run only.
  assert.equal(reg.identity, KEY);
  assert.equal(reg.source, `_hangar/${P}`);
  assert.equal(
    reg.live.counts.projects,
    projects.length +
      (
        wdb.prepare(`SELECT count(*) AS n FROM projects WHERE status NOT IN ('running', 'stopped', 'error')`).get() as {
          n: number;
        }
      ).n,
  );
  assert.ok(reg.live.apps.some((a: { slug: string; repo: boolean }) => a.slug === 'drillnew' && a.repo === false));
  const prog = (await view()).running;
  assert.equal(prog.done, 0);
  assert.equal(prog.total, 1 + projects.length + services.length + reg.live.apps.length);
  assert.match(prog.current, /Hangar registry/);
  open();
  fake.drillGate = null;
  await done();
  const rep = (await view()).last;
  const item = (k: string) => rep.items.find((i: { key: string }) => i.key === k);
  assert.equal(rep.keySource, 'pasted');
  assert.equal(rep.trigger, 'manual');
  assert.equal(rep.by, 'admin@example.com');
  assert.equal(rep.level, 'error');
  assert.equal(item('registry').level, 'ok');
  assert.equal(item('registry').ranOn, item('registry').server);
  assert.equal(item('project:demo').level, 'ok');
  assert.equal(item('project:demo').source, `demo/${P}`);
  assert.deepEqual(item('project:demo').durations, { downloadMs: 1200, decryptMs: 300, restoreMs: 4500 });
  assert.equal(item('app:drillnew').level, 'error');
  assert.match(item('app:drillnew').checks[0].detail, /not in the Hangar backup/);
  const itemCalls = drillCalls.filter((c) => c.url === '/drill/item');
  assert.equal(itemCalls.length, projects.length + services.length + 1);
  // Persistent folders: opened next to the check that the app can be rebuilt.
  assert.deepEqual(itemCalls.find((c) => c.body.item.kind === 'app')!.body.item, {
    kind: 'app',
    slug: 'drillkeep',
    source: `_apps/drillkeep/${P}`,
    live: true,
  });
  assert.ok(pre.items.some((i: { kind: string; bytes: number }) => i.kind === 'app' && i.bytes === 5000));
  const names = (k: string) => item(k).checks.map((c: { name: string }) => c.name);
  assert.ok(names('app:drillkeep').includes('source') && names('app:drillkeep').includes('database'));
  assert.equal(item('app:drillkeep').durations.restoreMs, 4500);
  assert.equal(item('app:drillgap').level, 'error');
  assert.match(JSON.stringify(item('app:drillgap').checks), /the files in its persistent folders/);
  assert.ok(itemCalls.every((c) => c.body.identity === KEY && c.body.item.live === true && c.body.id === rep.id));
  assert.equal(drillCalls.filter((c) => c.url === '/drill/begin').length, 1);
  assert.equal(drillCalls.filter((c) => c.url === '/drill/end').length, 1);
  assert.ok(rep.estimate.totalMs > 0);
  assert.equal(rep.estimate.servers[0].main, true);
  assert.match(rep.summary, /Estimated total restore time: ~/);
  assert.equal(rep.space[0].free, 80e9);
  // A failed drill goes to the backup channels.
  await waitFor(() =>
    hookCalls.some((h) => h.path === '/hooks/drill' && /Restore drill: \d+ errors?/.test(JSON.stringify(h.body))),
  );

  // The pasted key is not kept anywhere: not in the registry, the audit log,
  // the database files or the API.
  const rdb = new DatabaseSync(path.join(dir, 'hangar.db'), { readOnly: true, timeout: 10_000 });
  assert.equal(
    (rdb.prepare(`SELECT count(*) AS n FROM kv WHERE value LIKE '%DRILLTESTKEY%'`).get() as { n: number }).n,
    0,
  );
  assert.equal(
    (
      rdb
        .prepare(`SELECT count(*) AS n FROM audit WHERE detail LIKE '%DRILLTESTKEY%' OR target LIKE '%DRILLTESTKEY%'`)
        .get() as { n: number }
    ).n,
    0,
  );
  assert.ok(
    (rdb.prepare(`SELECT count(*) AS n FROM audit WHERE action = 'backup.drill'`).get() as { n: number }).n >= 1,
  );
  rdb.close();
  for (const f of ['hangar.db', 'hangar.db-wal'])
    if (fs.existsSync(path.join(dir, f))) assert.ok(!fs.readFileSync(path.join(dir, f)).includes('DRILLTESTKEY'), f);
  const after = await call('/api/restore-drill', { cookie: admin });
  assert.doesNotMatch(after.text, /DRILLTESTKEY/);
  assert.equal(after.json.hasKey, false);

  // Verification opens them too (and not the backup of the earlier app of that name).
  const vrun = await call('/api/backup-verify/run', { method: 'POST', cookie: admin, body: { identity: KEY } });
  assert.equal(vrun.status, 202, vrun.text);
  const verified = async () => (await call('/api/backup-verify', { cookie: admin })).json;
  await waitFor(async () => !(await verified()).running, 20_000);
  assert.deepEqual(folderVerifies, [{ source: `_apps/drillkeep/${P}`, identity: KEY }]);
  const vres = (await verified()).results.find((x: { key: string }) => x.key === 'app:drillkeep');
  assert.deepEqual([vres.kind, vres.ok], ['app', true]);

  // Cancel: the item in progress is stopped, the rest skipped.
  wdb.prepare(`DELETE FROM apps WHERE slug LIKE 'drill%'`).run();
  fake.drillGate = new Promise<void>((r) => (open = r));
  drillCalls.length = 0;
  assert.equal((await run({ identity: KEY })).status, 202);
  await waitFor(() => drillCalls.some((c) => c.url === '/drill/registry'));
  const cn = await call('/api/restore-drill/cancel', { method: 'POST', cookie: admin });
  assert.equal(cn.status, 200, cn.text);
  assert.equal(cn.json.running.cancelling, true);
  assert.deepEqual(drillCalls.find((c) => c.url === '/drill/cancel')!.body, { id: cn.json.running.id });
  open();
  fake.drillGate = null;
  await done();
  const cr = (await view()).last;
  assert.equal(cr.level, 'cancelled');
  assert.ok(cr.items.some((i: { level: string }) => i.level === 'skipped'));
  assert.equal(drillCalls.filter((c) => c.url === '/drill/item').length, 0);
  assert.ok(drillCalls.some((c) => c.url === '/drill/end'));
  assert.equal((await call('/api/restore-drill/cancel', { method: 'POST', cookie: admin })).status, 409);

  // History: newest first, at most 10 kept; one report by id.
  for (let i = 0; i < 9; i++) {
    assert.equal((await run({ identity: KEY })).status, 202);
    await done();
  }
  const hv = await view();
  assert.equal(hv.history.length, 10);
  assert.equal(hv.keepReports, 10);
  assert.ok(['ok', 'warn'].includes(hv.history[0].level), hv.history[0].summary);
  assert.equal(hv.history.at(-1).id, cr.id);
  assert.ok(!hv.history.some((h: { id: string }) => h.id === rep.id), 'the oldest report dropped');
  assert.equal((await call(`/api/restore-drill/reports/${cr.id}`, { cookie: admin })).json.report.level, 'cancelled');
  assert.equal((await call('/api/restore-drill/reports/nope', { cookie: admin })).status, 404);

  // The key kept for the weekly verification: monthly runs allowed, MCP can start one.
  const KEY2 = 'AGE-SECRET-KEY-1STOREDDRILLKEYQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ';
  assert.equal(
    (
      await call('/api/backup-verify/settings', {
        method: 'PUT',
        cookie: admin,
        body: { weekly: true, identity: KEY2 },
      })
    ).status,
    200,
  );
  assert.equal((await view()).hasKey, true);
  const mon = await call('/api/restore-drill/settings', { method: 'PUT', cookie: admin, body: { monthly: true } });
  assert.equal(mon.status, 200, mon.text);
  assert.equal(mon.json.monthly, true);
  assert.ok(Date.parse(mon.json.nextMonthly) > Date.now());
  const atok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'drill' } })).json.token;
  const tool = async (args: Record<string, unknown>) =>
    (await mcp(atok, 'tools/call', { name: 'hangar_restore_drill', arguments: args })).json.result;
  const mr = JSON.parse((await tool({})).content[0].text);
  assert.equal(mr.monthly, true);
  assert.equal(mr.last.id, hv.history[0].id);
  drillCalls.length = 0;
  const ms = await tool({ action: 'start' });
  assert.ok(!ms.isError, JSON.stringify(ms));
  await done();
  const mrep = (await view()).last;
  assert.equal(mrep.trigger, 'mcp');
  assert.equal(mrep.keySource, 'stored');
  assert.equal(drillCalls.find((c) => c.url === '/drill/registry')!.body.identity, KEY2);
  // (The cancelled one is now the 11th: dropped.)
  assert.equal(
    JSON.parse((await tool({ action: 'report', report_id: mrep.id })).content[0].text).report.trigger,
    'mcp',
  );
  assert.ok((await tool({ action: 'report', report_id: cr.id })).isError);
  // Members do not get the tool.
  const mtok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'drill-m' } })).json
    .token;
  assert.ok(
    !(await mcp(mtok, 'tools/list')).json.result.tools.some((t: { name: string }) => t.name === 'hangar_restore_drill'),
  );
  // Without the stored key: no monthly run, MCP cannot start one.
  assert.equal(
    (
      await call('/api/backup-verify/settings', {
        method: 'PUT',
        cookie: admin,
        body: { weekly: false, removeKey: true },
      })
    ).status,
    200,
  );
  const nk = await view();
  assert.equal(nk.hasKey, false);
  assert.equal(nk.nextMonthly, null);
  assert.equal(
    (await call('/api/restore-drill/settings', { method: 'PUT', cookie: admin, body: { monthly: true } })).status,
    400,
  );
  const ns = await tool({ action: 'start' });
  assert.ok(ns.isError);
  assert.match(ns.content[0].text, /No backup key/);
  assert.equal(
    (await call('/api/restore-drill/settings', { method: 'PUT', cookie: admin, body: { monthly: false } })).json
      .monthly,
    false,
  );

  for (const t of (await call('/api/mcp/tokens', { cookie: admin })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: admin });
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens.filter(
    (x: { name: string }) => x.name === 'drill-m',
  ))
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
  await call(`/api/notifications/channels/${ch.json.channel.id}`, { method: 'DELETE', cookie: admin });
  wdb.prepare(`DELETE FROM backups WHERE prefix LIKE ?`).run(`%/${P}`);
  wdb.close();
  fake.backupConfigured = false;
});
