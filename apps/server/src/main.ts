// Hangar core, the program: starts the HTTP server (http.ts) and everything that runs in the background.

import { serve } from '@hono/node-server';
import { config } from './lib/config.ts';
import { db } from './lib/db.ts';
import * as maint from './system/maintenance.ts';
import * as mig from './supabase/migrate.ts';
import * as verify from './backups/verify.ts';
import * as drill from './backups/drill.ts';
import * as uptime from './monitoring/uptime.ts';
import * as stats from './monitoring/stats.ts';
import * as jobs from './apps/jobs.ts';
import * as failover from './servers/failover.ts';
import { startVpnKeeper } from './vpn/vpn.ts';
import { startChecks } from './apps/checks.ts';
import * as appUpd from './apps/base-images.ts';
import { startAlerts } from './monitoring/alerts.ts';
import * as report from './monitoring/report.ts';
import * as quota from './users/quotas.ts';
import { ensureSetupToken } from './users/auth.ts';
import { proxyStatus, syncProxy } from './supabase/projects.ts';
import { startStudioReaper } from './supabase/studio.ts';
import { agent } from './lib/agent.ts';
import * as nodes from './servers/nodes.ts';
import { startMonitor } from './monitoring/monitor.ts';
import { startServerWatch } from './servers/watch.ts';
import { recoverDeployments } from './apps/apps.ts';
import { startBackupScheduler } from './backups/backups.ts';
import { log } from '../../agent/src/lib/log.ts';
import { every } from './lib/schedule.ts';
import { reconcileOnBoot } from './system/recover.ts';
import { app } from './http.ts';

// ---------------- start ----------------

ensureSetupToken();

const httpServer = serve({ fetch: app.fetch, hostname: config.listenHost, port: config.listenPort }, () => {
  log.info(
    'core',
    `hangar core on http://${config.listenHost}:${config.listenPort} (panel ${config.panelUrl}, proxy ${config.proxyMode})`,
  );
});

nodes.attachNodes(httpServer as import('node:http').Server);

// Joined servers follow the panel's version: a server that connects with an
// older one is updated (at most once an hour per version, so a failing build
// does not loop).
const nodeUpdates = new Map<string, number>();

// Joined servers back up their services with the main server's backup settings.
export async function pushBackupTarget(id?: number) {
  if (config.coreOn) return; // they are the main server's to change
  const { content } = await agent<{ content: string | null }>('GET', '/backup/target/file');
  if (!content) return;
  for (const s of nodes.listServers())
    if (s.online && (id === undefined || s.id === id))
      await nodes.agentOn(s.id, 'PUT', '/backup/target/file', { content }, 30_000);
}

nodes.onNodeHello(async (id, info) => {
  pushBackupTarget(id).catch((e) => log.error('core', `server ${id} backup settings: ${e.message}`));
  // Its sites (it may have restarted with a newer template, or missed a change).
  syncProxy().catch((e) => log.error('core', `proxy sync for server ${id}: ${e.message}`));
  if (config.coreOn) return; // its code comes from the main server
  const v = await maint.version().catch(() => null);
  if (!v?.commit || !info.commit || info.commit === v.commit) return;
  const key = `${id}:${v.commit}`;
  if (Date.now() - (nodeUpdates.get(key) ?? 0) < 3600_000) return;
  nodeUpdates.set(key, Date.now());
  nodes
    .agentOn(id, 'POST', '/hangar/node-update', {}, 120_000)
    .catch((e) => log.error('core', `server ${id} update: ${e.message}`));
});

nodes.onMainHello(() => {
  syncProxy().catch((e) => log.error('core', `proxy sync for the main server: ${e.message}`));
});

// Work a restart left half-done (before the schedulers look at it).
const recovered = reconcileOnBoot(db);

if (recovered.projects.length + recovered.services.length + recovered.backups + recovered.moves.length)
  log.warn(
    'core',
    `interrupted by the restart: projects [${recovered.projects.join(', ')}], services [${recovered.services.join(', ')}], ${recovered.backups} backups, moves [${recovered.moves.join(', ')}]; marked as errors`,
  );

if (recovered.restoreAll?.state === 'waiting')
  log.info(
    'core',
    `restore-all: projects [${recovered.restoreAll.projects.join(', ')}], services [${recovered.restoreAll.services.join(', ')}] wait for dr apply`,
  );

mig
  .recoverMigrations()
  .then((ids) => ids.length && log.warn('core', `interrupted by the restart: migrations [${ids.join(', ')}]`))
  .catch((e) => log.error('core', `migration recovery: ${e.message}`));

startStudioReaper().catch((e) => log.error('core', `studio reaper: ${e.message}`));

startBackupScheduler();

verify.startVerifyScheduler();

drill.startDrillScheduler();

uptime.startUptime();

stats.startStats();

jobs.startJobScheduler();

appUpd.startAppUpdates();

recoverDeployments();

startChecks();

failover.startFailover();

startVpnKeeper();

startMonitor();

startServerWatch();

maint.startMaintenance();

startAlerts();

report.startWeeklyReport();

quota.startDiskWatch();

syncProxy().catch((e) => log.error('core', `proxy sync failed: ${e.message}`));

// Retry domains that are not ready yet (DNS not set, certificate failed).
every('proxy-retry', 3 * 60_000, async () => {
  const st = await proxyStatus();
  // Errors (e.g. a failed certificate) are retried at most every 20 minutes:
  // Let's Encrypt allows only a few failed validations per hour.
  const due = Object.values(st).some(
    (s) => s.state === 'pending' || (s.state === 'error' && Date.now() - Date.parse(s.at) > 20 * 60_000),
  );
  if (due) await syncProxy();
  // Originals a move kept until its address followed (move.ts).
  await (await import('./servers/move.ts')).settleMoves();
});

// A promise nobody awaited must not take the core down with it (Node's
// default is to exit): log it and keep serving.
process.on('unhandledRejection', (reason) => log.error('core', 'unhandled rejection:', reason));

// docker stop / compose down: stop taking requests, let the ones in flight
// finish (at most 10 s), then exit.
let stopping = false;

for (const sig of ['SIGTERM', 'SIGINT'] as const)
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    log.info('core', `${sig}: shutting down`);
    setTimeout(() => process.exit(0), 10_000).unref();
    httpServer.close(() => process.exit(0));
    (httpServer as import('node:http').Server).closeIdleConnections?.();
  });
