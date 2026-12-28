// Hangar agent: the only Hangar process with Docker access. It runs a small
// JSON API on a unix socket that only the core container can reach, and
// exposes a fixed set of operations (no generic Docker access).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { backupFolders, deleteFolder, listFolderBackups, listFolders, restoreFolders } from './apps/folders.ts';
import { startConfig } from './lib/config.ts';
import {
  AgentError,
  action,
  createProject,
  destroyProject,
  listProjects,
  logs,
  portFree,
  readValues,
  setDomains,
  stats,
  status,
  writeSettings,
  features,
  setFeatures,
  migrateFeatures,
  reapMeta,
  projectDir,
} from './supabase/projects.ts';
import { checkBucket, dropDiskFiles, moveStorage, storageView } from './supabase/storage-bucket.ts';
import { checkFileTypes } from './supabase/storage-files.ts';
import { markOrigin, receiptOf, requireOrigin, requireReceipt, verifyOrigin } from './lib/receipts.ts';
import { confirmWithdrawn, siteStatus, syncSites, type Site } from './proxy/nginx.ts';
import { caddyStatus, caddyWithdrawn, syncCaddy } from './proxy/caddy.ts';
import { executeSql, generateTypes, lints } from './supabase/sql.ts';
import {
  backupConfigFile,
  writeBackupConfigFile,
  backupFile,
  backupHangar,
  backupProject,
  backupStatus,
  backupTarget,
  listBackups,
  listBackupSlugs,
  restoreProject,
  setBackupTarget,
  sweepStaging,
  testBackupTarget,
} from './backups/backup.ts';
import { forgetServerEnv, keptServerEnv, putBackEnvFiles, readEnvFiles } from './backups/env-files.ts';
import { hostMetrics, managedContainers, systemOverview } from './system/host.ts';
import { stopBuilder } from './apps/apps.ts';
import { upgradePlan, upgradeProject } from './supabase/upgrade.ts';
import { cloneProject } from './supabase/clone.ts';
import { verifyFoldersBackup, verifyProjectBackup, verifyServiceBackup } from './backups/verify.ts';
import { backupAppSources, restoreAppSources, serverRestoreFromBackup } from './apps/source-backup.ts';
import {
  drillBegin,
  drillCancel,
  drillEnd,
  drillItem,
  drillPreflight,
  drillRegistry,
  drillSweep,
} from './backups/drill.ts';
import { getLimits, setLimits } from './supabase/limits.ts';
import { cleanLogs } from './system/log-retention.ts';
import { mailTemplates, writeMailTemplates } from './supabase/mail-templates.ts';
import { resourceDisk } from './system/disk.ts';
import { projectSizes, readRequests } from './system/stats.ts';
import { runJob, syncWorkers, workerLogs, workerStatus } from './apps/jobs.ts';
import { deleteSource, getArchive, listSource, putArchive, readSource, writeSource } from './apps/source.ts';
import { applyDiff, planDiff } from './supabase/schema-diff.ts';
import { digests } from './apps/base-images.ts';
import {
  disablePitr,
  enablePitr,
  pitrBaseBackup,
  pitrBeforeDelete,
  pitrRestore,
  pitrStatus,
  pitrTick,
} from './backups/pitr.ts';
import { checkEndpoint, cleanMigration, dumpDatabase, loadDatabase, sweepMigrations } from './supabase/migrate.ts';
import { secretValues } from './supabase/functions.ts';
import {
  deleteFunction,
  deployFunction,
  functionLogs,
  functionsStatus,
  getFunction,
  setSecrets,
  setVerifyJwt,
} from './supabase/functions.ts';
import {
  applyUpdate,
  checkUpdates,
  cleanup,
  diskUsage,
  nodeUpdate,
  sourceBundle,
  updateLog,
  versionInfo,
} from './system/maintenance.ts';
import { connectPanel, followPanel, panelLinked, panelLinkState, takeFile } from './servers/node.ts';
import { probe } from './servers/uptime.ts';
import { startPanelWatch, writeAlertSettings } from './servers/watch.ts';
import {
  backupService,
  createService,
  deleteService,
  listServiceBackups,
  listServices,
  listTemplates,
  restoreService,
  serviceAction,
  serviceConnection,
  serviceDir,
  serviceLogs,
  serviceStatus,
  setServicePublic,
  setServiceSize,
  setServiceUrl,
  leftoverRestoreCopies,
} from './services/services.ts';
import { listSecretFiles, writeSecretFiles } from './apps/secret-files.ts';
import {
  activate,
  appAction,
  appDir,
  appLogs,
  buildLog,
  deleteApp,
  deployApp,
  prepareStatic,
  readAppEnv,
  runImage,
  writeAppEnv,
} from './apps/apps.ts';
import { log, publicDetail, routeResult } from './lib/log.ts';
import {
  failoverCheck,
  failoverGroups,
  failoverPair,
  failoverStatus,
  failoverUnpair,
  makeCopy,
  protectApp,
  removeCopy,
  startFailover,
  unprotectApp,
} from './failover/failover.ts';
import {
  exportService,
  makeServiceCopy,
  protectService,
  removeServiceCopy,
  unprotectService,
} from './failover/services.ts';
import {
  exportProject,
  makeProjectCopy,
  projectCopyVersion,
  protectProject,
  removeProjectCopy,
  unprotectProject,
} from './failover/projects.ts';
import { exportCerts, importCerts } from './failover/certs.ts';
import { rehearseCopies } from './failover/rehearse.ts';
import { makePanelCopy, protectPanel, removePanelCopy, unprotectPanel } from './failover/panel.ts';
import { guardCall } from './failover/local.ts';
import { putVpn, removeVpn, startVpn, vpnContainers, vpnStatus } from './vpn/vpn.ts';

// Validated configuration; an empty HANGAR_AGENT_TOKEN (or any invalid
// value) stops the agent here with the list of problems.
const CONFIG = startConfig();
const SOCKET = CONFIG.agentSocket;
const TOKEN = CONFIG.agentToken;
const PROXY_MODE = CONFIG.proxyMode;

type Handler = (p: Record<string, string>, body: any, url: URL) => Promise<unknown>;
const routes: { method: string; pattern: string; re: RegExp; keys: string[]; fn: Handler }[] = [];
function route(method: string, pattern: string, fn: Handler) {
  const keys: string[] = [];
  const re = new RegExp('^' + pattern.replace(/:([a-z]+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
  routes.push({ method, pattern, re, keys, fn });
}

// panel: a joined server's link to the panel (null otherwise); see link-check.ts.
route('GET', '/health', async () => ({ ok: true, proxyMode: PROXY_MODE, panel: panelLinkState() }));
route('GET', '/projects', async () => ({ projects: await listProjects() }));
route('GET', '/stats', async () => stats());
route('GET', '/system', async () => systemOverview());
route('GET', '/system/host', async () => hostMetrics());
route('GET', '/containers', async () => ({ containers: await managedContainers() }));
route('GET', '/ports/:port', async (p) => ({ free: await portFree(Number(p.port)) }));
route('POST', '/projects/:slug', async (p, b) => createProject(p.slug, b));
route('GET', '/projects/:slug/features', async (p) => features(p.slug));
route('GET', '/projects/:slug/storage', async (p) => storageView(p.slug));
route('POST', '/projects/:slug/storage/check', async (p, b) => {
  await checkBucket(p.slug, b ?? {}); // its answer has the keys
  return { ok: true };
});
route('POST', '/projects/:slug/storage/move', async (p, b) => moveStorage(p.slug, b?.bucket ? b : null));
route('DELETE', '/projects/:slug/storage/disk', async (p) => dropDiskFiles(p.slug));
route('PUT', '/projects/:slug/features', async (p, b) => setFeatures(p.slug, b ?? {}));
route('GET', '/projects/:slug', async (p) => status(p.slug));
route('DELETE', '/projects/:slug', async (p, b) => {
  // A move's cleanup removes only its own copy (receipts.ts): checked first.
  if (b?.receipt !== undefined) await requireReceipt(projectDir(p.slug), receiptOf(b.receipt));
  // The original a move kept: only the one carrying that move's mark.
  if (b?.origin !== undefined) await requireOrigin(projectDir(p.slug), receiptOf(b.origin));
  // WAL still waiting for point-in-time recovery is uploaded first (or the
  // delete is refused), unless the caller gives it up (discardWal).
  if (b?.confirm === p.slug) await pitrBeforeDelete(p.slug, b?.discardWal === true);
  return destroyProject(p.slug, b?.confirm, b?.receipt);
});
route('POST', '/projects/:slug/actions/:act', async (p) => action(p.slug, p.act));
route('POST', '/projects/:slug/values', async (p, b) => readValues(p.slug, b?.keys ?? []));
route('PATCH', '/projects/:slug/settings', async (p, b) => writeSettings(p.slug, b?.values ?? {}));
route('GET', '/projects/:slug/mail-templates', async (p) => mailTemplates(p.slug));
route('PUT', '/projects/:slug/mail-templates', async (p, b) => writeMailTemplates(p.slug, b?.templates));
route('PUT', '/projects/:slug/domains', async (p, b) => setDomains(p.slug, b?.publicUrl, b?.extraHosts));
route('GET', '/projects/:slug/logs/:service', async (p, _b, u) => ({
  text: await logs(
    p.slug,
    p.service,
    Number(u.searchParams.get('lines') ?? 200),
    u.searchParams.get('since') ?? '',
    u.searchParams.get('until') ?? '',
  ),
}));
route('POST', '/projects/:slug/sql', async (p, b) => executeSql(p.slug, b ?? {}));
route('GET', '/projects/:slug/types', async (p, _b, u) =>
  generateTypes(p.slug, (u.searchParams.get('schemas') ?? '').split(',').filter(Boolean)),
);
route('GET', '/projects/:slug/lints', async (p) => lints(p.slug));
route('GET', '/projects/:slug/functions', async (p) => functionsStatus(p.slug));
route('GET', '/projects/:slug/functions-logs', async (p, _b, u) =>
  functionLogs(p.slug, Number(u.searchParams.get('lines') ?? 300)),
);
route('PUT', '/projects/:slug/functions-secrets', async (p, b) => setSecrets(p.slug, b ?? {}));
route('PUT', '/projects/:slug/functions-verify-jwt', async (p, b) => setVerifyJwt(p.slug, b?.verifyJwt === true));
route('GET', '/projects/:slug/functions/:name', async (p) => getFunction(p.slug, p.name));
route('PUT', '/projects/:slug/functions/:name', async (p, b) => deployFunction(p.slug, p.name, b ?? {}));
route('DELETE', '/projects/:slug/functions/:name', async (p) => deleteFunction(p.slug, p.name));
route('POST', '/images/digests', async (_p, b) => digests(b ?? {}));
route('POST', '/projects/:slug/schema-diff', async (p, b) => planDiff(p.slug, b?.source ?? ''));
route('POST', '/schema-diff/:id/apply', async (p, b) => applyDiff(p.id, b ?? {}));
route('GET', '/apps/:slug/source', async (p, _b, u) => listSource(p.slug, u.searchParams.get('prefix') ?? ''));
route('POST', '/apps/:slug/source/read', async (p, b) => readSource(p.slug, b?.paths));
route('PUT', '/apps/:slug/source', async (p, b) => writeSource(p.slug, b ?? {}));
route('PUT', '/apps/:slug/source/archive', async (p, b) => putArchive(p.slug, b ?? {}));
route('POST', '/apps/:slug/source/archive', async (p) => getArchive(p.slug));
route('DELETE', '/apps/:slug/source', async (p) => deleteSource(p.slug));
route('POST', '/apps/:slug/jobs/run', async (p, b) => runJob(p.slug, b ?? {}));
route('PUT', '/apps/:slug/workers', async (p, b) => syncWorkers(p.slug, b ?? {}));
route('GET', '/apps/:slug/workers', async (p) => workerStatus(p.slug));
route('GET', '/apps/:slug/workers/:name/logs', async (p, _b, q) =>
  workerLogs(p.slug, p.name, Number(q.searchParams.get('lines') ?? 200)),
);
route('POST', '/stats/requests', async () => readRequests());
route('GET', '/projects/:slug/sizes', async (p) => projectSizes(p.slug));
route('GET', '/projects/:slug/limits', async (p) => getLimits(p.slug));
route('PUT', '/projects/:slug/limits', async (p, b) => setLimits(p.slug, b ?? {}));
route('GET', '/projects/:slug/pitr', async (p) => pitrStatus(p.slug));
route('PUT', '/projects/:slug/pitr', async (p, b) => (b?.enabled ? enablePitr(p.slug) : disablePitr(p.slug)));
route('POST', '/projects/:slug/pitr/base', async (p) => pitrBaseBackup(p.slug));
route('POST', '/projects/:slug/pitr/restore', async (p, b) => pitrRestore(p.slug, b?.target ?? '', b ?? {}));
route('POST', '/backup/verify', async (_p, b) => verifyProjectBackup(b ?? {}));
route('POST', '/service-backup/verify', async (_p, b) => verifyServiceBackup(b ?? {}));
route('POST', '/app-backup/verify', async (_p, b) => verifyFoldersBackup(b ?? {}));
// Restore drill (drill.ts): throwaway restores of the newest backups.
route('POST', '/drill/preflight', async (_p, b) => drillPreflight(b ?? {}));
route('POST', '/drill/begin', async (_p, b) => drillBegin(b ?? {}));
route('POST', '/drill/registry', async (_p, b) => drillRegistry(b ?? {}));
route('POST', '/drill/item', async (_p, b) => drillItem(b ?? {}));
route('POST', '/drill/cancel', async (_p, b) => drillCancel(b ?? {}));
route('POST', '/drill/end', async (_p, b) => drillEnd(b ?? {}));
route('POST', '/drill/sweep', async () => drillSweep());
route('POST', '/migrations/check', async (_p, b) => checkEndpoint(b?.endpoint));
route('POST', '/migrations/:id/dump', async (p, b) => dumpDatabase(p.id, b?.endpoint, b?.address));
route('POST', '/migrations/:id/load', async (p, b) => loadDatabase(p.id, b?.endpoint));
route('DELETE', '/migrations/:id', async (p) => cleanMigration(p.id));
route('GET', '/projects/:slug/functions-secrets/values', async (p) => secretValues(p.slug));
route('POST', '/projects/:slug/clone', async (p, b) => cloneProject(p.slug, b?.target ?? '', b ?? {}));
route('GET', '/projects/:slug/upgrade', async (p) => upgradePlan(p.slug));
route('POST', '/projects/:slug/upgrade', async (p) => upgradeProject(p.slug));
route('GET', '/upgrades', async () => {
  const out: Record<
    string,
    { upToDate: boolean; blocked: string | null; current: string | null; incomplete: boolean }
  > = {};
  for (const slug of await listProjects()) {
    try {
      const u = await upgradePlan(slug);
      out[slug] = {
        upToDate: u.upToDate,
        blocked: u.blocked,
        current: u.current?.version ?? u.current?.date ?? null,
        incomplete: u.incomplete,
      };
    } catch {}
  }
  return out;
});
route('PUT', '/proxy/sites', async (_p, b) => {
  const sites = (b?.sites ?? []) as Site[];
  if (PROXY_MODE === 'nginx') return syncSites(sites);
  if (PROXY_MODE === 'caddy') return syncCaddy(sites);
  return { skipped: `proxy mode ${PROXY_MODE}` };
});
route('GET', '/proxy/status', async () => (PROXY_MODE === 'caddy' ? caddyStatus() : siteStatus()));
// After a sync without them: returns once the proxy no longer serves these
// domains (nginx applies a list later, through its host helper), else fails.
route('POST', '/proxy/withdrawn', async (_p, b) => {
  const domains = Array.isArray(b?.domains) ? (b.domains as unknown[]).map(String) : [];
  if (PROXY_MODE === 'nginx') return confirmWithdrawn(domains);
  if (PROXY_MODE === 'caddy') return caddyWithdrawn(domains);
  return { confirmed: true, skipped: `proxy mode ${PROXY_MODE}` };
});
route('GET', '/backup/status', async () => backupStatus());
route('GET', '/backup/target', async () => backupTarget());
route('GET', '/backup/target/file', async () => backupConfigFile());
route('PUT', '/backup/target/file', async (_p, b) => writeBackupConfigFile(b ?? {}));
route('PUT', '/backup/target', async (_p, b) => setBackupTarget(b ?? {}));
route('POST', '/backup/target/test', async (_p, b) => testBackupTarget(b ?? {}));
route('POST', '/backup/hangar', async (_p, b) => backupHangar(b ?? {}));
// Env files of a joined server's apps and services (registry backup) and,
// after restore-all, putting them back where they belong.
route('POST', '/backup/env-files', async (_p, b) => readEnvFiles(b ?? {}));
route('GET', '/restore/server-env', async () => keptServerEnv());
route('POST', '/restore/server-env/forget', async (_p, b) => forgetServerEnv(b ?? {}));
route('PUT', '/restore/env-files', async (_p, b) => putBackEnvFiles(b ?? {}));
// A lost joined server: its env files from the registry backup (needs the
// key) and where its upload apps' newest code is in the bucket.
route('POST', '/restore/server-env/from-backup', async (_p, b) => serverRestoreFromBackup(b ?? {}));
// Upload apps' code on a joined server (apps/source-backup.ts): uploaded by this
// server next to the registry backup, put back when the server is rebuilt.
route('POST', '/backup/app-sources', async (_p, b) => backupAppSources(b ?? {}));
route('POST', '/restore/app-sources', async (_p, b) => restoreAppSources(b ?? {}));
route('POST', '/projects/:slug/backup', async (p) => backupProject(p.slug));
route('GET', '/backups', async () => listBackupSlugs());
route('GET', '/backups/:slug', async (p) => listBackups(p.slug));
route('POST', '/backup-file', async (_p, b) => backupFile(b?.path ?? '', b?.name ?? ''));
route('POST', '/projects/:slug/restore', async (p, b) => restoreProject(p.slug, b ?? {}));
route('POST', '/builder/stop', async () => stopBuilder());
route('GET', '/maintenance/disk', async () => diskUsage());
// Disk use per project / app / service (the panel's soft disk quota).
route('GET', '/disk/usage', async () => resourceDisk());
route('POST', '/maintenance/cleanup', async () => cleanup());
route('POST', '/maintenance/logs', async (_p, b) => cleanLogs(b ?? {}));
route('GET', '/hangar/version', async () => versionInfo());
route('POST', '/hangar/update-check', async (_p, b) => checkUpdates(b ?? {}));
route('POST', '/hangar/update', async (_p, b) => applyUpdate(b ?? {}));
route('POST', '/hangar/source-bundle', async () => sourceBundle());
route('POST', '/files/take', async (_p, b) => takeFile(b ?? {}));
route('POST', '/uptime/probe', async (_p, b) => probe(b ?? {}));
// A request to a project's gateway on this server's localhost (the panel
// reaches projects on joined servers this way, e.g. to test a function).
route('POST', '/projects/:slug/gateway', async (_p, b) => {
  const port = Number(b?.port);
  const path = String(b?.path ?? '');
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !path.startsWith('/') || path.startsWith('//'))
    throw new AgentError(400, 'invalid request');
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: String(b?.method ?? 'GET'),
    headers: (b?.headers ?? {}) as Record<string, string>,
    body: typeof b?.body === 'string' ? b.body : undefined,
    signal: AbortSignal.timeout(60_000),
  }).catch((e) => {
    throw new AgentError(502, `gateway unreachable: ${(e as Error).message}`);
  });
  const data = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers),
    body: data.subarray(0, 1024 * 1024).toString('base64'),
  };
});
route('POST', '/hangar/node-update', async () => nodeUpdate());
route('PUT', '/alerts/settings', async (_p, b) => writeAlertSettings(b ?? {}));
route('GET', '/hangar/update-log', async () => updateLog());
route('GET', '/service-templates', async () => ({ templates: await listTemplates() }));
route('GET', '/services', async () => ({ services: await listServices() }));
route('POST', '/services/:slug', async (p, b) => createService(p.slug, b ?? {}));
route('GET', '/services/:slug', async (p) => serviceStatus(p.slug));
route('DELETE', '/services/:slug', async (p, b) => deleteService(p.slug, b?.confirm, b?.receipt, b?.origin));
route('POST', '/services/:slug/actions/:act', async (p) => serviceAction(p.slug, p.act));
route('GET', '/services/:slug/connection', async (p) => serviceConnection(p.slug));
route('PUT', '/services/:slug/public', async (p, b) => setServicePublic(p.slug, b?.public === true));
route('PUT', '/services/:slug/url', async (p, b) => setServiceUrl(p.slug, b?.url ?? ''));
route('PUT', '/services/:slug/size', async (p, b) => setServiceSize(p.slug, b ?? {}));
route('GET', '/services/:slug/logs/:service', async (p, _b, u) =>
  serviceLogs(p.slug, p.service, Number(u.searchParams.get('lines') ?? 200)),
);
route('POST', '/services/:slug/backup', async (p, b) => backupService(p.slug, { freeze: b?.freeze === true }));
route('GET', '/service-backups/:slug', async (p) => listServiceBackups(p.slug));
route('POST', '/services/:slug/restore', async (p, b) => restoreService(p.slug, b ?? {}));
route('POST', '/apps/:slug/deploy', async (p, b) => deployApp(p.slug, b ?? {}));
route('POST', '/apps/:slug/run-image', async (p, b) => runImage(p.slug, b ?? {}));
route('POST', '/apps/:slug/activate', async (p, b) =>
  activate(p.slug, b?.container ?? '', b?.keepImages ?? [], b?.keepSites, b?.deploy),
);
// Failover (optional): failover.ts.
route('GET', '/failover', async () => failoverStatus());
route('POST', '/failover/check', async (_p, b) => failoverCheck(b ?? {}));
route('PUT', '/failover', async (_p, b) => failoverPair(b ?? {}));
route('DELETE', '/failover', async () => failoverUnpair());
route('PUT', '/failover/groups', async (_p, b) => failoverGroups(b ?? {}));
route('POST', '/failover/switch', async (_p, b) => {
  const done = guardCall('POST', '/switch', { group: String(b?.group ?? '') }, 5 * 60_000);
  if (b?.wait !== false) return done;
  // The panel itself moves: whoever asks is stopped by it. A refusal comes at once.
  done.catch((e) => log.error('failover', `the switch: ${(e as Error).message}`));
  return Promise.race([done, new Promise((ok) => setTimeout(ok, 3_000, { ok: true }))]);
});
route('POST', '/failover/release', async (_p, b) =>
  guardCall('POST', '/release', { group: String(b?.group ?? '') }, 60_000),
);
route('POST', '/failover/retire', async () => guardCall('POST', '/retire', {}, 60_000));
route('POST', '/failover/hold', async (_p, b) => guardCall('POST', '/hold', { ms: Number(b?.ms) || 0 }, 60_000));
route('PUT', '/failover/apps/:slug', async (p, b) => protectApp(p.slug, b ?? {}));
route('DELETE', '/failover/apps/:slug', async (p) => unprotectApp(p.slug));
route('PUT', '/failover/services/:slug', async (p) => protectService(p.slug));
route('GET', '/failover/services/:slug', async (p) => exportService(p.slug));
route('DELETE', '/failover/services/:slug', async (p) => unprotectService(p.slug));
route('PUT', '/failover/service-copies/:slug', async (p, b) => makeServiceCopy(p.slug, b));
route('DELETE', '/failover/service-copies/:slug', async (p) => removeServiceCopy(p.slug));
route('PUT', '/failover/projects/:slug', async (p) => protectProject(p.slug));
route('GET', '/failover/projects/:slug', async (p) => exportProject(p.slug));
route('GET', '/failover/projects/:slug/version', async (p) => projectCopyVersion(p.slug));
route('DELETE', '/failover/projects/:slug', async (p) => unprotectProject(p.slug));
route('PUT', '/failover/project-copies/:slug', async (p, b) => makeProjectCopy(p.slug, b));
route('DELETE', '/failover/project-copies/:slug', async (p) => removeProjectCopy(p.slug));
route('PUT', '/failover/copies/:slug', async (p, b) => makeCopy(p.slug, b ?? {}));
route('POST', '/failover/rehearse', async (_p, b) => rehearseCopies(b ?? {}));
route('DELETE', '/failover/copies/:slug', async (p) => removeCopy(p.slug));
route('PUT', '/failover/panels/core', async (_p, b) => protectPanel(b ?? {}));
route('DELETE', '/failover/panels/core', async () => unprotectPanel());
route('PUT', '/failover/panel-copies/core', async (_p, b) => makePanelCopy(b ?? {}));
route('DELETE', '/failover/panel-copies/core', async () => removePanelCopy());
route('POST', '/failover/certs/export', async (_p, b) => exportCerts(b ?? {}));
route('PUT', '/failover/certs', async (_p, b) => importCerts(b ?? {}));
// WireGuard (optional): vpn/vpn.ts.
route('GET', '/vpn', async () => vpnStatus());
route('PUT', '/vpn', async (_p, b) => putVpn(b));
route('DELETE', '/vpn', async () => removeVpn());
route('GET', '/vpn/containers', async () => vpnContainers());
route('POST', '/apps/:slug/static/prepare', async (p, b) => prepareStatic(p.slug, String(b?.image ?? '')));
route('POST', '/apps/:slug/containers/:container/:act', async (p) => appAction(p.slug, p.act, p.container));
route('DELETE', '/apps/:slug', async (p, b) => deleteApp(p.slug, b?.receipt, b?.origin));
// A move marks the original it leaves behind before it stops it, and "start
// the original again" checks that mark before anything stops (receipts.ts).
const originDir = (kind: string, slug: string) => {
  const dir =
    kind === 'projects'
      ? projectDir(slug)
      : kind === 'services'
        ? serviceDir(slug)
        : kind === 'apps'
          ? appDir(slug)
          : null;
  if (!dir) throw new AgentError(404, 'not found');
  return dir;
};
route('PUT', '/origins/:kind/:slug', async (p, b) => markOrigin(originDir(p.kind, p.slug), b?.mark));
route('POST', '/origins/:kind/:slug/verify', async (p, b) => verifyOrigin(originDir(p.kind, p.slug), b?.mark));
route('GET', '/apps/:slug/env', async (p) => ({ values: await readAppEnv(p.slug) }));
route('GET', '/apps/:slug/folders', async (p) => listFolders(p.slug));
route('DELETE', '/apps/:slug/folders', async (p, b) => deleteFolder(p.slug, b?.path));
route('POST', '/apps/:slug/folders/backup', async (p, b) => backupFolders(p.slug, { all: b?.all === true }));
route('GET', '/apps/:slug/folders/backups', async (p) => listFolderBackups(p.slug));
route('POST', '/apps/:slug/folders/restore', async (p, b) => restoreFolders(p.slug, b ?? {}));
route('GET', '/apps/:slug/secret-files', async (p) => listSecretFiles(p.slug));
route('PUT', '/apps/:slug/secret-files', async (p, b) => writeSecretFiles(p.slug, b ?? {}));
route('PUT', '/apps/:slug/env', async (p, b) => writeAppEnv(p.slug, b?.values ?? {}, b?.receipt));
route('GET', '/apps/:slug/builds/:id/log', async (p, _b, u) =>
  buildLog(p.slug, Number(p.id), Number(u.searchParams.get('offset') ?? 0)),
);
route('GET', '/apps/:slug/containers/:container/logs', async (p, _b, u) =>
  appLogs(p.slug, p.container, Number(u.searchParams.get('lines') ?? 200)),
);

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// One request, from the unix socket or (on a joined server) from the panel.
async function dispatch(method: string, rawPath: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const url = new URL(rawPath || '/', 'http://agent');
  try {
    const r = routes.find((x) => x.method === method && x.re.test(url.pathname));
    if (!r) return { status: 404, body: { error: 'not found' } };
    const m = r.re.exec(url.pathname)!;
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    const started = Date.now();
    const out = await r.fn(params, body, url);
    // Log the operation, never bodies or results (they can hold secrets).
    if (method !== 'GET') log.info('agent', `${method} ${url.pathname} ok ${Date.now() - started}ms`);
    // The reports, warnings and check details of an operator-facing result
    // carry subprocess output as an error does: the same cleaning. Every
    // other result (env files, settings, file contents, query rows) is data
    // and leaves as it is (log.ts routeResult).
    return { status: 200, body: routeResult(method, r.pattern, out) };
  } catch (e) {
    const status = e instanceof AgentError ? e.status : 500;
    log.error('agent', `${method} ${url.pathname} -> ${status}: ${(e as Error).message}`);
    const coded = e instanceof AgentError && e.code ? { code: e.code, ...(e.params ? { params: e.params } : {}) } : {};
    // The caller gets the message without diagnostics and secrets (log.ts publicDetail).
    return { status, body: { error: publicDetail((e as Error).message), ...coded } };
  }
}

const server = http.createServer(async (req, res) => {
  const send = (code: number, data: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  try {
    if (!safeEqual(req.headers.authorization ?? '', `Bearer ${TOKEN}`)) return send(401, { error: 'unauthorized' });
    let body: unknown = undefined;
    if (req.method !== 'GET') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      body = raw ? JSON.parse(raw) : {};
    }
    const r = await dispatch(req.method ?? 'GET', req.url ?? '/', body);
    send(r.status, r.body);
  } catch (e) {
    send(400, { error: (e as Error).message });
  }
});
server.requestTimeout = 0;
server.headersTimeout = 60_000;

// PITR: ship archived WAL every minute (and the daily base backups).
if (SOCKET.startsWith('/')) setInterval(() => pitrTick().catch((e) => log.error('pitr', e.message)), 60_000).unref();

if (SOCKET.startsWith('/')) {
  fs.mkdirSync(path.dirname(SOCKET), { recursive: true });
  fs.rmSync(SOCKET, { force: true });
  server.listen(SOCKET, () => {
    // Core runs as a non-root user in this group.
    fs.chownSync(SOCKET, 0, CONFIG.socketGid);
    fs.chmodSync(SOCKET, 0o660);
    log.info('agent', `hangar agent listening on ${SOCKET} (proxy mode: ${PROXY_MODE})`);
  });
} else {
  server.listen(Number(SOCKET), '127.0.0.1', () => log.info('agent', `hangar agent listening on 127.0.0.1:${SOCKET}`));
}

// Leftovers of a restore (its downloaded objects) that was running when the agent stopped.
sweepStaging().catch((e) => log.error('backup', `staging sweep: ${e.message}`));
// Copies of a service's data that a restore left (it stopped half-way, or
// putting the copy back failed): never removed here, they may be the last
// good data. Said in the log until someone removes them.
leftoverRestoreCopies().then(
  (r) => {
    for (const [slug, vols] of Object.entries(r))
      log.warn(
        'services',
        `service ${slug}: a restore did not finish; the data from before it is kept in ${vols.join(', ')} (check the service, then remove them with docker volume rm)`,
      );
  },
  (e) => log.error('services', `pre-restore copies: ${e.message}`),
);
// Leftovers of a restore drill that was running when the agent stopped.
drillSweep().then(
  (r) =>
    r.containers + r.volumes + r.dirs &&
    log.info('drill', `leftovers removed: ${r.containers} containers, ${r.volumes} volumes, ${r.dirs} dirs`),
  (e) => log.error('drill', `sweep: ${e.message}`),
);

// Migration work dirs (plain-text dumps) whose job died with the core or this agent.
const migrationSweep = () =>
  sweepMigrations().then(
    (ids) => ids.length && log.warn('migrate', `abandoned migration work removed: ${ids.join(', ')}`),
    (e) => log.error('migrate', `migration work sweep: ${e.message}`),
  );
void migrationSweep();
setInterval(() => void migrationSweep(), 3600_000).unref();

// Projects made before Realtime became optional keep it; postgres-meta stops when idle.
setTimeout(() => void checkFileTypes(), 60_000).unref();
migrateFeatures().catch((e) => log.error('projects', `features migration: ${e.message}`));
setInterval(() => reapMeta().catch((e) => log.error('projects', `meta reaper: ${e.message}`)), 60_000).unref();

// Failover, if this server is paired: its guard keeps running.
startFailover();

// WireGuard, if it is set up here: of this version, and in the networks it needs.
startVpn();

// A joined server: take requests from the panel too.
connectPanel(dispatch, PROXY_MODE);
followPanel(dispatch, PROXY_MODE);
// ... and watch the main server from outside (alerts when it is gone).
if (CONFIG.panelUrl && CONFIG.nodeToken) startPanelWatch({ linked: panelLinked });

for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => server.close(() => process.exit(0)));
