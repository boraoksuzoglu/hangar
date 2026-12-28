// Server-side admin commands, run inside the core container:
//   docker exec hangar-core-1 node apps/server/src/cli.ts <command>
//
//   token create <user-email|admin> <name> <file> [--scope project:<slug>,app:<slug>,service:<slug>,group:<slug>] [--read-only]
//       Writes a new MCP token to <file> (mode 600). The token is never printed.
//   token revoke <user-email|admin> <name>
//   project create <user-email|admin> <name> <slug> [domain]   (waits until ready)
//   project delete <user-email|admin> <slug> [--no-backup]       (waits until gone)
//   project upgrade <user-email|admin> <slug> [--no-backup]     (Supabase version upgrade; waits)
//   project upgrade-check admin                                 (which projects have an upgrade)
//   backup run <user-email|admin> <slug>
//   backup nightly admin          (all projects + the registry, like the nightly job)
//   backup restore <user-email|admin> <source> <name> <slug> [domain] [--keep-keys]
//       Reads the age private key from stdin; it is not stored anywhere.
//   domain add|remove <user-email|admin> <slug> <domain>
//   domain primary <user-email|admin> <slug> <domain> [--drop-old]
//   app create <user-email|admin> <slug> <repo-url> [--branch b] [--root dir] [--supabase project] [--services a,b]   (waits for the first deploy)
//   app deploy|delete <user-email|admin> <slug>
//   app rollback <user-email|admin> <slug> <deployment-id>
//   service create <user-email|admin> <template> <slug> [domain]   (postgres, mariadb, mongodb, redis, wordpress, umami, uptime-kuma, plausible; waits)
//   service delete <user-email|admin> <slug> [--no-backup]
//   service backup <user-email|admin> <slug>
//   service restore <user-email|admin> <slug> <source>   (age private key on stdin; replaces the service's data)
//   backup verify <user>          (age private key on stdin; checks the newest backups, waits)
//   pitr enable|disable|status <user> <slug>
//   pitr restore <user> <slug> <ISO-time|latest> <new-name> <new-slug> [archive-period]   (age private key on stdin; waits)
//   dr apply [--at <date/time>]    (used by ./hangar restore-all; age private key on stdin)
//   dr pending                     (waiting | applying | no: whether a restore-all's dr apply is still to run)
//   user reset-2fa <user-email>    (removes TOTP, passkeys, recovery codes; signs the user out)
//   vpn import admin [--published name:port:vpn-port,…]   (used by ./hangar vpn import: this server's wg0.conf on
//       stdin; keys are never printed. Not started yet)
//   vpn start|forget admin         (starts what was imported; forget: takes the import back)
//   status                         (every project, app and service: server and state; used by ./hangar status)

import fs from 'node:fs';
import { db, kvGet, type User } from './lib/db.ts';
import { createToken } from './mcp/server.ts';
import {
  addDomain,
  createProject,
  deleteProject,
  getProject,
  removeDomain,
  setPrimaryDomain,
  waitForJob,
} from './supabase/projects.ts';
import { backupProject, restoreFromBackup, runNightly } from './backups/backups.ts';
import { createApp, deleteApp, enqueueDeploy, getApp } from './apps/apps.ts';
import { resetTwoFactor } from './users/security.ts';
import { startUpgrade, upgradePlan } from './supabase/upgrades.ts';
import * as svc from './services/services.ts';

const [group, cmd, who, ...rest] = process.argv.slice(2);
// --name value options; bare --flags are booleans.
const VALUE_OPTS = ['--project', '--scope', '--branch', '--root', '--supabase', '--services', '--published'];
const opts: Record<string, string> = {};
const flags = new Set<string>();
const args: string[] = [];
for (let i = 0; i < rest.length; i++) {
  if (VALUE_OPTS.includes(rest[i])) {
    // Without its value an option would count as not given: a token without its limit, say.
    const v = rest[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${rest[i]} needs a value`);
    opts[rest[i]] = v;
    i++;
  } else if (rest[i].startsWith('--')) flags.add(rest[i]);
  else args.push(rest[i]);
}
const projectSlug = opts['--project'];

async function waitDeploy(slug: string) {
  for (let i = 0; i < 1800; i++) {
    const a = getApp(slug);
    const d =
      a &&
      (db.prepare('SELECT status, error FROM deployments WHERE app_id = ? ORDER BY id DESC LIMIT 1').get(a.id) as
        { status: string; error: string } | undefined);
    if (d && !['queued', 'building'].includes(d.status)) return { app: getApp(slug)!, d };
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('deploy timed out');
}

function findUser(w: string | undefined): User {
  const row = (
    w === 'admin'
      ? db.prepare(`SELECT id, email, role FROM users WHERE role = 'admin' ORDER BY id LIMIT 1`).get()
      : db.prepare('SELECT id, email, role FROM users WHERE email = ?').get(w ?? '')
  ) as User | undefined;
  if (!row) throw new Error(`user not found: ${w}`);
  return row;
}

// ./hangar status: what the registry knows, without asking any agent (fast, works while one is down).
function status() {
  const rows = db
    .prepare(
      `SELECT 1 AS o, 'supabase' AS kind, x.slug, x.status, s.name AS server FROM projects x LEFT JOIN servers s ON s.id = x.server_id
       UNION ALL SELECT 2, 'app', x.slug, x.status, s.name FROM apps x LEFT JOIN servers s ON s.id = x.server_id
       UNION ALL SELECT 3, 'service:' || x.template, x.slug, x.status, s.name FROM services x LEFT JOIN servers s ON s.id = x.server_id
       ORDER BY 1, 3`,
    )
    .all() as { kind: string; slug: string; status: string; server: string | null }[];
  if (!rows.length) return console.log('No projects, apps or services yet.');
  const main = kvGet('server.main.name') || 'main';
  const table = [
    ['KIND', 'NAME', 'SERVER', 'STATUS'],
    ...rows.map((r) => [r.kind, r.slug, r.server ?? main, r.status]),
  ];
  const w = [0, 1, 2].map((i) => Math.max(...table.map((r) => r[i].length)));
  for (const r of table) console.log(r.map((c, i) => (i < 3 ? c.padEnd(w[i]) : c)).join('  '));
}

async function main() {
  if (group === 'status') return status();
  if (group === 'dr' && cmd === 'pending') {
    // ./hangar restore-all --resume, after the install ended (agent dr.ts done).
    const { restoreAllState } = await import('./system/recover.ts');
    console.log(restoreAllState(db) ?? 'no');
    return;
  }
  if (group === 'dr' && cmd === 'apply') {
    // ./hangar restore-all, after the old registry is in place.
    let identity = '';
    for await (const chunk of process.stdin) identity += chunk;
    const { restoreAll } = await import('./backups/dr.ts');
    // dr apply [--at <YYYY-MM-DD/HHMMSSZ>]
    const argv = process.argv.slice(4);
    const at = argv[0] === '--at' ? argv[1] : undefined;
    const r = await restoreAll(identity, (l) => console.log(`[restore-all] ${l}`), { at });
    if (r.failed) process.exitCode = 1;
    return;
  }
  const user = findUser(who);
  if (group === 'token' && cmd === 'create') {
    const [name, file] = args;
    if (!name || !file) throw new Error('usage: token create <user> <name> <file>');
    if (projectSlug && opts['--scope']) throw new Error('give --scope or --project, not both');
    const token = createToken(user, {
      name,
      projectSlug,
      scope: opts['--scope']?.split(',').map((x) => x.trim()),
      readOnly: flags.has('--read-only'),
    });
    fs.writeFileSync(file, token, { mode: 0o600 });
    console.log(`token "${name}" written to ${file} (600)`);
  } else if (group === 'token' && cmd === 'revoke') {
    const r = db.prepare('DELETE FROM mcp_tokens WHERE user_id = ? AND name = ?').run(user.id, args[0] ?? '');
    console.log(`revoked ${r.changes} token(s) named "${args[0]}"`);
  } else if (group === 'project' && cmd === 'create') {
    const [name, slug, domain] = args;
    await createProject(user, { name, slug, domain });
    await waitForJob(slug);
    const p = getProject(slug);
    console.log(`project ${slug}: ${p?.status} ${p?.status_message ?? ''}`);
    if (p?.status !== 'running') process.exitCode = 1;
  } else if (group === 'project' && cmd === 'delete') {
    const p = getProject(args[0] ?? '');
    if (!p) throw new Error('project not found');
    await deleteProject(user, p, p.slug, { skipBackup: flags.has('--no-backup') });
    await waitForJob(p.slug);
    // Still in the registry: the delete failed (its status message says why).
    const left = getProject(p.slug);
    console.log(left ? `project ${p.slug}: ${left.status} ${left.status_message ?? ''}` : `project ${p.slug} deleted`);
    if (left) process.exitCode = 1;
  } else if (group === 'project' && cmd === 'upgrade') {
    const p = getProject(args[0] ?? '');
    if (!p) throw new Error('project not found');
    await startUpgrade(user, p, { skipBackup: flags.has('--no-backup') });
    await waitForJob(p.slug);
    const after = getProject(p.slug);
    console.log(`project ${p.slug}: ${after?.status} ${after?.status_message ?? ''}`);
    // The success text of upgrades.ts ("Supabase upgraded: …").
    if (!/upgraded/i.test(after?.status_message ?? '')) process.exitCode = 1;
  } else if (group === 'project' && cmd === 'upgrade-check') {
    for (const p of db.prepare('SELECT * FROM projects ORDER BY slug').all() as any[]) {
      const u = await upgradePlan(p).catch((e) => ({ error: (e as Error).message }) as any);
      if (u.error) console.log(`${p.slug}: ${u.error}`);
      else
        console.log(
          `${p.slug}: ${u.upToDate ? 'up to date' : `upgrade ${u.current?.date ?? 'unknown'} -> ${u.available.date}`}${u.blocked ? ` (blocked: ${u.blocked})` : ''}` +
            (u.changes.length
              ? `\n  ${u.changes.map((c: any) => `${c.service}: ${c.from} -> ${c.to}`).join('\n  ')}`
              : ''),
        );
    }
  } else if (group === 'domain' && ['add', 'remove', 'primary'].includes(cmd ?? '')) {
    const p = getProject(args[0] ?? '');
    if (!p) throw new Error('project not found');
    if (cmd === 'add') await addDomain(user, p, args[1]);
    else if (cmd === 'remove') await removeDomain(user, p, args[1] ?? '');
    else await setPrimaryDomain(user, p, args[1], !flags.has('--drop-old'));
    console.log(`domain ${cmd} ${args[1]}: ok`);
  } else if (group === 'vpn') {
    if (user.role !== 'admin') throw new Error('for admins only');
    const vpn = await import('./vpn/vpn.ts');
    if (cmd === 'import') {
      let conf = '';
      for await (const chunk of process.stdin) conf += chunk;
      const published = (opts['--published'] ?? '')
        .split(',')
        .filter(Boolean)
        .map((x) => x.split(':'))
        .map(([name, port, vpnPort]) => ({ name, port: Number(port), vpnPort: Number(vpnPort) }));
      const r = vpn.importVpn(user, { conf, published });
      console.log(
        `${r.devices} device(s), internet through this server: ${r.internet ? 'yes' : 'no'}` +
          (r.extraPort ? `, also on UDP port ${r.extraPort}` : ''),
      );
      if (r.left.length) console.log(`not taken over (Hangar has rules of its own): ${r.left.join(', ')}`);
    } else {
      const mine = vpn.listVpns().find((v) => v.server === null && !v.active);
      if (!mine) throw new Error('no imported WireGuard is waiting on this server');
      if (cmd === 'start') await vpn.startVpn(user, mine.id);
      else if (cmd === 'forget') await vpn.deleteVpn(user, mine.id);
      else throw new Error('usage: vpn import|start|forget admin');
      console.log(`vpn ${cmd}: ok`);
    }
  } else if (group === 'user' && cmd === 'reset-2fa') {
    resetTwoFactor(null, user);
    console.log(`2-step login reset for ${user.email}; they can sign in with their password and set it up again.`);
  } else if (group === 'app' && cmd === 'create') {
    const [slug, repoUrl] = args;
    await createApp(user, {
      name: slug,
      slug,
      repoUrl,
      branch: opts['--branch'],
      rootDir: opts['--root'],
      supabaseProject: opts['--supabase'],
      services: opts['--services'] ? opts['--services'].split(',') : undefined,
    });
    const { app, d } = await waitDeploy(slug);
    console.log(
      `app ${slug}: ${app.status} (deploy ${d.status}) ${app.domain ? `https://${app.domain}` : ''} ${d.error}`,
    );
    if (d.status !== 'live') process.exitCode = 1;
  } else if (group === 'app' && cmd === 'deploy') {
    const a = getApp(args[0] ?? '');
    if (!a) throw new Error('app not found');
    enqueueDeploy(a, 'manual', user.id);
    const { app, d } = await waitDeploy(a.slug);
    console.log(`app ${a.slug}: ${app.status} (deploy ${d.status}) ${d.error}`);
    if (d.status !== 'live') process.exitCode = 1;
  } else if (group === 'app' && cmd === 'rollback') {
    const a = getApp(args[0] ?? '');
    if (!a) throw new Error('app not found');
    enqueueDeploy(a, 'rollback', user.id, Number(args[1]));
    const { app, d } = await waitDeploy(a.slug);
    console.log(`app ${a.slug}: ${app.status} (rollback ${d.status}) ${d.error}`);
    if (d.status !== 'live') process.exitCode = 1;
  } else if (group === 'app' && cmd === 'delete') {
    const a = getApp(args[0] ?? '');
    if (!a) throw new Error('app not found');
    await deleteApp(user, a, a.slug, { skipBackup: flags.has('--no-backup') });
    console.log(`app ${a.slug} deleted`);
  } else if (group === 'app' && (cmd === 'backup' || cmd === 'restore')) {
    // Its persistent folders. restore: <app> <source>, the private key on stdin.
    const a = getApp(args[0] ?? '');
    if (!a) throw new Error('app not found');
    const f = await import('./apps/folders.ts');
    if (cmd === 'backup') {
      const b = await f.backupFolders(a, 'manual', user.id);
      if (!b) throw new Error('this app has no persistent folder with data yet');
      console.log(`backup: ${b.status} ${b.prefix ?? ''} ${b.bytes} bytes ${b.message}`);
      if (b.status !== 'ok') process.exitCode = 1;
    } else {
      let identity = '';
      for await (const chunk of process.stdin) identity += chunk;
      const r = await f.restoreFolders(user, a, { source: args[1], identity });
      console.log(
        `app ${a.slug}: restored ${r.restored.join(', ')}${r.left.length ? `; not in the backup: ${r.left.join(', ')}` : ''}`,
      );
    }
  } else if (group === 'backup' && cmd === 'verify') {
    let identity = '';
    for await (const chunk of process.stdin) identity += chunk;
    const v = await import('./backups/verify.ts');
    await v.startVerification(user, identity);
    while (v.verifyView().running) await new Promise((r) => setTimeout(r, 2000));
    for (const r of v.verifyView().results)
      console.log(
        `verify ${r.key}: ${r.ok ? 'ok' : 'FAILED'} ${r.checks.map((c) => `${c.name}=${c.ok ? 'ok' : 'x'} (${c.detail})`).join('; ')}`,
      );
    if (v.verifyView().results.some((r) => !r.ok)) process.exitCode = 1;
  } else if (group === 'pitr') {
    const p = getProject(args[0] ?? '');
    if (!p) throw new Error('project not found');
    const pitr = await import('./backups/pitr.ts');
    if (cmd === 'enable' || cmd === 'disable')
      console.log(JSON.stringify(await pitr.setPitr(user, p, cmd === 'enable')));
    else if (cmd === 'status') console.log(JSON.stringify(await pitr.pitrStatus(p)));
    else if (cmd === 'restore') {
      let identity = '';
      for await (const chunk of process.stdin) identity += chunk;
      const [, time, name, slug, generation] = args;
      await pitr.pitrRestore(user, p, {
        ...(time === 'latest' ? { latest: true } : { time }),
        generation,
        identity,
        name,
        slug,
        domain: undefined,
      });
      await waitForJob(slug);
      const n = getProject(slug);
      console.log(`pitr restore ${slug}: ${n?.status} ${n?.status_message}`);
      if (n?.status !== 'running') process.exitCode = 1;
    }
  } else if (group === 'backup' && cmd === 'nightly') {
    const r = await runNightly();
    for (const f of r.failures) console.log(`FAILED ${f}`);
    for (const w of r.warnings) console.log(`warning: ${w}`);
    console.log(`backup nightly: ${r.ran} run, ${r.failures.length} failed, ${r.warnings.length} warnings`);
    if (r.failures.length) process.exitCode = 1;
  } else if (group === 'backup' && cmd === 'run') {
    const r = await backupProject(args[0] ?? '', 'manual', user.id);
    console.log(`backup ${args[0]}: ${r.status} ${r.prefix ?? ''} ${r.bytes} bytes ${r.message}`);
    if (r.status !== 'ok') process.exitCode = 1;
  } else if (group === 'backup' && cmd === 'restore') {
    const [source, name, slug, domain] = args;
    let identity = '';
    for await (const chunk of process.stdin) identity += chunk;
    await restoreFromBackup(user, { source, name, slug, domain, keepKeys: flags.has('--keep-keys'), identity });
    // Drop the private key from memory as soon as it is no longer needed.
    // eslint-disable-next-line no-useless-assignment
    identity = '';
    await waitForJob(slug);
    const p = getProject(slug);
    console.log(`project ${slug}: ${p?.status} ${p?.status_message ?? ''}`);
    if (p?.status !== 'running') process.exitCode = 1;
  } else if (group === 'service' && cmd === 'create') {
    const [template, slug, domain] = args;
    await svc.createService(user, { template, slug, domain });
    await svc.waitForService(slug);
    const s = svc.getService(slug);
    console.log(`service ${slug}: ${s?.status} ${s?.status_message ?? ''}`);
    if (s?.status !== 'running') process.exitCode = 1;
  } else if (group === 'service' && cmd === 'delete') {
    const s = svc.getService(args[0] ?? '');
    if (!s) throw new Error('service not found');
    await svc.deleteService(user, s, s.slug, { skipBackup: flags.has('--no-backup') });
    await svc.waitForService(s.slug);
    // Still in the registry: the delete failed (its status message says why).
    const left = svc.getService(s.slug);
    console.log(left ? `service ${s.slug}: ${left.status} ${left.status_message}` : `service ${s.slug} deleted`);
    if (left) process.exitCode = 1;
  } else if (group === 'service' && cmd === 'backup') {
    const b = await svc.backupService(args[0] ?? '', 'manual', user.id);
    console.log(`backup: ${b.status} ${b.prefix ?? ''} ${b.bytes} bytes ${b.message}`);
    if (b.status !== 'ok') process.exitCode = 1;
  } else if (group === 'service' && cmd === 'restore') {
    const s = svc.getService(args[0] ?? '');
    if (!s) throw new Error('service not found');
    let identity = '';
    for await (const chunk of process.stdin) identity += chunk;
    await svc.restoreService(user, s, { source: args[1], identity });
    // Drop the private key from memory as soon as it is no longer needed.
    // eslint-disable-next-line no-useless-assignment
    identity = '';
    await svc.waitForService(s.slug);
    const after = svc.getService(s.slug);
    console.log(`service ${s.slug}: ${after?.status} ${after?.status_message ?? ''}`);
    if (after?.status !== 'running') process.exitCode = 1;
  } else {
    console.log(
      fs
        .readFileSync(new URL(import.meta.url), 'utf8')
        .split('\n')
        .slice(1, 30)
        .join('\n'),
    );
    process.exitCode = 2;
  }
}

main().catch((e) => {
  console.error(`error: ${e.message}`);
  process.exit(1);
});
