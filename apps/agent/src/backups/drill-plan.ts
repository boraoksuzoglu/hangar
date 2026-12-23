// Restore drill: the pure parts, shared by the
// agent (agent backups/drill.ts) and the core (server backups/drill.ts). No Docker, no files:
// throwaway names, the disk space a drill needs, comparisons of what a backup
// holds with what is live, the recovery time estimate and the monthly slot.

export type Level = 'ok' | 'warn' | 'error';
export type DrillCheck = { name: string; level: Level; detail: string };
export type Durations = { downloadMs: number; decryptMs: number; restoreMs: number };
export type ItemKind = 'registry' | 'project' | 'service' | 'app';

const RANK: Record<Level, number> = { ok: 0, warn: 1, error: 2 };
export const worst = (levels: Level[]): Level => levels.reduce<Level>((a, b) => (RANK[b] > RANK[a] ? b : a), 'ok');
export const levelOf = (checks: DrillCheck[]): Level => (checks.length ? worst(checks.map((c) => c.level)) : 'error');

// ---------------- throwaway names ----------------

// Everything a drill creates (containers, volumes) is named
// hangar-drill-<id>-<n>-<what> and labelled hangar.drill=<id>, so a sweep
// finds and removes exactly that, and nothing else.
export const DRILL_ID_RE = /^[0-9a-f]{8}$/;
export const DRILL_NAME_RE = /^hangar-drill-[0-9a-f]{8}-\d{1,4}-[a-z]{2,8}$/;
export const DRILL_LABEL = 'hangar.drill';

export function drillName(id: string, n: number, what: string): string {
  if (!DRILL_ID_RE.test(id)) throw new Error('invalid drill id');
  if (!Number.isInteger(n) || n < 0 || n > 9999) throw new Error('invalid drill item number');
  if (!/^[a-z]{2,8}$/.test(what)) throw new Error('invalid drill resource kind');
  return `hangar-drill-${id}-${n}-${what}`;
}

export const isDrillName = (name: string) => DRILL_NAME_RE.test(name);

// Names from `docker ps`/`docker volume ls` output that a sweep may remove:
// only drill names, optionally only of one drill.
export function sweepable(lines: string, id?: string): string[] {
  return lines
    .split('\n')
    .map((l) => l.trim().replace(/^\//, ''))
    .filter((n) => isDrillName(n) && (!id || n.startsWith(`hangar-drill-${id}-`)));
}

// ---------------- disk space ----------------

export type SpaceItem = { kind: ItemKind; bytes: number };
const GB = 1024 ** 3;
const MB = 1024 ** 2;
// Per item: the encrypted download, the decrypted copy and what it becomes
// once restored (a pg_dump -Fc grows a few times in Postgres; an empty
// Supabase database alone is a few hundred MB).
const EXPAND: Record<SpaceItem['kind'], number> = { registry: 1, project: 4, service: 4, app: 1 };
const BASE: Record<SpaceItem['kind'], number> = {
  registry: 10 * MB,
  project: 600 * MB,
  service: 200 * MB,
  app: 10 * MB,
};

export function itemNeed(item: SpaceItem): number {
  const b = Math.max(0, item.bytes || 0);
  return Math.ceil(b + b + b * EXPAND[item.kind] + BASE[item.kind]);
}

// Items run one after the other and each is removed before the next one, so
// the peak is the largest item. What must stay free for the live resources:
// 2 GB or 5 % of the disk, whichever is larger.
export function spaceCheck(free: number, total: number, items: SpaceItem[]) {
  const needed = items.length ? Math.max(...items.map(itemNeed)) : 0;
  const reserve = Math.max(2 * GB, Math.round(total * 0.05));
  return { needed, reserve, free, ok: free - needed >= reserve };
}

export const fmtBytes = (b: number) =>
  b >= GB ? `${(b / GB).toFixed(1)} GB` : `${Math.max(0, Math.round(b / MB))} MB`;

// ---------------- row counts ----------------

// Restored counts against the counts written into the backup's manifest
// (must match: writes during the backup move a count a little) and against
// the live database now (the largest tables; drift is expected, a big drop
// either way is flagged).
/** "name<TAB>count" lines (MariaDB) as counts per table. */
export const tabCounts = (text: string): Record<string, number> =>
  Object.fromEntries(
    text
      .split('\n')
      .map((l) => l.split('\t'))
      .filter((x) => x.length === 2)
      .map(([t, n]) => [t, Number(n)]),
  );

export function compareCounts(
  restored: Record<string, number>,
  atBackup: Record<string, number> | null,
  live: Record<string, number> | null,
): DrillCheck[] {
  const out: DrillCheck[] = [];
  const tables = Object.keys(restored).length;
  const rows = Object.values(restored).reduce((a, b) => a + Number(b), 0);
  if (atBackup) {
    const diffs = Object.entries(atBackup)
      .filter(([t, n]) => {
        const g = Number(restored[t] ?? -1);
        return g < 0 || Math.abs(g - Number(n)) > Math.max(5, Number(n) * 0.01);
      })
      .map(([t, n]) => `${t}: ${n} in the backup, ${restored[t] ?? 'none'} restored`);
    out.push(
      diffs.length
        ? { name: 'row counts', level: 'error', detail: `do not match the backup: ${diffs.slice(0, 6).join('; ')}` }
        : {
            name: 'row counts',
            level: 'ok',
            detail: `${tables} tables, ${rows} rows; same as counted when the backup was taken`,
          },
    );
  } else
    out.push({
      name: 'row counts',
      level: tables ? 'ok' : 'warn',
      detail: tables ? `${tables} tables, ${rows} rows restored` : 'the restored database has no tables',
    });
  if (live) {
    const top = Object.entries(live)
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .slice(0, 10);
    const notes: string[] = [];
    for (const [t, nLive] of top) {
      const l = Number(nLive);
      const r = restored[t];
      if (r === undefined) {
        if (l > 0) notes.push(`${t}: ${l} live, table missing from the backup`);
        continue;
      }
      const rr = Number(r);
      if (l - rr > 100 && rr < l * 0.5) notes.push(`${t}: ${rr} in the backup, ${l} live (the backup falls short)`);
      else if (rr - l > 100 && l < rr * 0.5)
        notes.push(`${t}: ${rr} in the backup, ${l} live (possibly deleted since)`);
    }
    out.push(
      notes.length
        ? { name: 'compared with live', level: 'warn', detail: notes.join('; ') }
        : {
            name: 'compared with live',
            level: 'ok',
            detail: top.length
              ? `the ${top.length} largest tables are close (differences match the changes since the backup)`
              : 'no tables live',
          },
    );
  }
  return out;
}

export function compareKeys(restored: number, live: number | null): DrillCheck {
  if (live === null) return { name: 'keys', level: restored > 0 ? 'ok' : 'warn', detail: `${restored} keys restored` };
  if (restored === 0 && live > 0)
    return {
      name: 'keys',
      level: 'warn',
      detail: `the backup is empty, ${live} keys live (was Redis empty when the backup was taken?)`,
    };
  if (live - restored > 100 && restored < live * 0.5)
    return {
      name: 'keys',
      level: 'warn',
      detail: `${restored} keys in the backup, ${live} live (the backup falls short)`,
    };
  if (restored - live > 100 && live < restored * 0.5)
    return {
      name: 'keys',
      level: 'warn',
      detail: `${restored} keys in the backup, ${live} live (possibly deleted or expired since)`,
    };
  return { name: 'keys', level: 'ok', detail: `${restored} keys restored, ${live} live` };
}

/**
 * A persistent folder unpacked from its backup. `live`: files there now, asked
 * only when the backup has none (null: unknown, or not on this server).
 */
export function folderCheck(folder: string, files: number, bytes: number, live: number | null): DrillCheck {
  if (files > 0)
    return {
      name: folder,
      level: 'ok',
      detail: `${files} file${files === 1 ? '' : 's'} restored${bytes >= MB ? ` (${fmtBytes(bytes)})` : ''}`,
    };
  if (live) return { name: folder, level: 'warn', detail: `the backup has no files, ${live} are there now` };
  return { name: folder, level: 'ok', detail: `no files in the backup${live === 0 ? ', and none there now' : ''}` };
}

// "db0:keys=12,expires=0,avg_ttl=0" lines of INFO keyspace -> total keys.
export function keyspaceKeys(info: string): number {
  let n = 0;
  for (const m of info.matchAll(/^db\d+:keys=(\d+)/gm)) n += Number(m[1]);
  return n;
}

// ---------------- the registry ----------------

type Stmt = { all: (...a: any[]) => unknown[]; get: (...a: any[]) => unknown };
export type Db = { prepare: (sql: string) => Stmt };

export type AppSummary = {
  slug: string;
  server: string | null;
  repo: boolean;
  branch: string;
  github: boolean;
  domain: string | null;
  routes: number;
  secretFiles: number;
};
export type RegistrySummary = {
  schemaVersion: number;
  counts: Record<string, number>;
  projects: string[];
  services: { slug: string; template: string; server: string | null }[];
  apps: AppSummary[];
};

export const COUNT_LABELS: Record<string, string> = {
  users: 'users',
  projects: 'projects',
  apps: 'apps',
  services: 'services',
  servers: 'servers',
  groups: 'groups',
  addresses: 'addresses',
  channels: 'notification channels',
  secretFiles: 'secret files',
};

// What a registry (live or from a backup) holds. Older registries lack
// tables and columns: those count as 0.
export function registrySummary(db: Db): RegistrySummary {
  const tables = new Set(
    (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((r) => r.name),
  );
  const cols = (t: string) =>
    new Set((db.prepare(`SELECT name FROM pragma_table_info(?)`).all(t) as { name: string }[]).map((r) => r.name));
  const n = (sql: string, t: string) => (tables.has(t) ? Number((db.prepare(sql).get() as { n: number }).n) : 0);
  const count = (t: string) => n(`SELECT count(*) AS n FROM ${t}`, t);
  const withDomain = (t: string) =>
    tables.has(t) && cols(t).has('domain')
      ? n(`SELECT count(*) AS n FROM ${t} WHERE domain IS NOT NULL AND domain != ''`, t)
      : 0;
  const serverNames = new Map<number, string>(
    tables.has('servers')
      ? (db.prepare('SELECT id, name FROM servers').all() as { id: number; name: string }[]).map((r) => [r.id, r.name])
      : [],
  );
  const serverOf = (t: string) => (tables.has(t) && cols(t).has('server_id') ? 'server_id' : 'NULL');
  const version = tables.has('schema_version')
    ? Number((db.prepare('SELECT version FROM schema_version').get() as { version: number } | undefined)?.version ?? 0)
    : 0;
  const addresses =
    withDomain('projects') +
    withDomain('apps') +
    withDomain('services') +
    ['project_domains', 'app_domains', 'app_routes', 'redirects', 'resource_redirects'].reduce(
      (a, t) => a + count(t),
      0,
    );
  const projects = tables.has('projects')
    ? (db.prepare('SELECT slug FROM projects ORDER BY slug').all() as { slug: string }[]).map((r) => r.slug)
    : [];
  const services = tables.has('services')
    ? (
        db.prepare(`SELECT slug, template, ${serverOf('services')} AS server_id FROM services ORDER BY slug`).all() as {
          slug: string;
          template: string;
          server_id: number | null;
        }[]
      ).map((r) => ({
        slug: r.slug,
        template: r.template,
        server: r.server_id ? (serverNames.get(r.server_id) ?? `#${r.server_id}`) : null,
      }))
    : [];
  const ac = tables.has('apps') ? cols('apps') : new Set<string>();
  const secretPerApp = new Map<number, number>(
    tables.has('app_secret_files')
      ? (
          db.prepare('SELECT app_id, count(*) AS n FROM app_secret_files GROUP BY app_id').all() as {
            app_id: number;
            n: number;
          }[]
        ).map((r) => [r.app_id, Number(r.n)])
      : [],
  );
  const routesPerApp = new Map<number, number>(
    tables.has('app_routes')
      ? (
          db.prepare('SELECT app_id, count(*) AS n FROM app_routes GROUP BY app_id').all() as {
            app_id: number;
            n: number;
          }[]
        ).map((r) => [r.app_id, Number(r.n)])
      : [],
  );
  const apps = tables.has('apps')
    ? (
        db
          .prepare(
            `SELECT id, slug, repo_url, branch, domain, ${ac.has('github_installation_id') ? 'github_installation_id' : 'NULL'} AS gh, ${serverOf('apps')} AS server_id FROM apps ORDER BY slug`,
          )
          .all() as {
          id: number;
          slug: string;
          repo_url: string;
          branch: string;
          domain: string | null;
          gh: number | null;
          server_id: number | null;
        }[]
      ).map((r) => ({
        slug: r.slug,
        server: r.server_id ? (serverNames.get(r.server_id) ?? `#${r.server_id}`) : null,
        repo: !!r.repo_url,
        branch: r.branch,
        github: !!r.gh,
        domain: r.domain || null,
        routes: routesPerApp.get(r.id) ?? 0,
        secretFiles: secretPerApp.get(r.id) ?? 0,
      }))
    : [];
  return {
    schemaVersion: version,
    counts: {
      users: count('users'),
      projects: projects.length,
      apps: apps.length,
      services: services.length,
      servers: count('servers'),
      groups: count('groups'),
      addresses,
      channels: count('notify_channels'),
      secretFiles: count('app_secret_files'),
    },
    projects,
    services,
    apps,
  };
}

const hoursSince = (iso: string | null, now: Date) => (iso ? (now.getTime() - Date.parse(iso)) / 3600_000 : null);
export function ageText(h: number) {
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min`;
  if (h < 48) return `${Math.round(h)} h`;
  return `${Math.round(h / 24)} days`;
}

// The registry from the backup against the live one. A backup older than
// recent changes is expected: differences are warnings, with the age.
export function compareRegistry(
  backup: RegistrySummary,
  live: RegistrySummary,
  backupAt: string | null,
  now = new Date(),
): DrillCheck[] {
  const out: DrillCheck[] = [];
  const h = hoursSince(backupAt, now);
  out.push(
    h === null
      ? { name: 'age', level: 'warn', detail: 'the time of the backup is unknown' }
      : { name: 'age', level: h > 7 * 24 ? 'error' : h > 36 ? 'warn' : 'ok', detail: `taken ${ageText(h)} ago` },
  );
  if (backup.schemaVersion > live.schemaVersion)
    out.push({
      name: 'schema',
      level: 'error',
      detail: `backup v${backup.schemaVersion}, this Hangar v${live.schemaVersion}: taken by a newer version, this one cannot open it`,
    });
  else
    out.push({
      name: 'schema',
      level: 'ok',
      detail:
        backup.schemaVersion === live.schemaVersion
          ? `v${backup.schemaVersion}, the same`
          : `backup v${backup.schemaVersion}, upgraded to v${live.schemaVersion} when restored`,
    });
  const diffs = Object.keys(COUNT_LABELS)
    .filter((k) => (backup.counts[k] ?? 0) !== (live.counts[k] ?? 0))
    .map((k) => `${COUNT_LABELS[k]} ${backup.counts[k] ?? 0} → ${live.counts[k] ?? 0}`);
  const summary = Object.keys(COUNT_LABELS)
    .filter((k) => ['users', 'projects', 'apps', 'services'].includes(k))
    .map((k) => `${backup.counts[k] ?? 0} ${COUNT_LABELS[k]}`)
    .join(', ');
  out.push(
    diffs.length
      ? {
          name: 'record counts',
          level: 'warn',
          detail: `changed since the backup (backup → now): ${diffs.join('; ')}`,
        }
      : { name: 'record counts', level: 'ok', detail: `same as live: ${summary}` },
  );
  const names = (s: RegistrySummary) => ({
    project: new Set(s.projects),
    app: new Set(s.apps.map((a) => a.slug)),
    service: new Set(s.services.map((x) => x.slug)),
  });
  const b = names(backup);
  const l = names(live);
  const label = { project: 'project', app: 'app', service: 'service' } as const;
  const missing: string[] = [];
  const gone: string[] = [];
  for (const k of ['project', 'app', 'service'] as const) {
    for (const s of l[k]) if (!b[k].has(s)) missing.push(`${label[k]} ${s}`);
    for (const s of b[k]) if (!l[k].has(s)) gone.push(`${label[k]} ${s}`);
  }
  if (missing.length)
    out.push({
      name: 'not in the backup',
      level: 'warn',
      detail: `added after the backup, not brought back by this registry backup: ${missing.join(', ')}`,
    });
  if (gone.length)
    out.push({
      name: 'no longer live',
      level: 'ok',
      detail: `in the backup, gone now (they reappear if it is restored): ${gone.join(', ')}`,
    });
  return out;
}

// Files the registry backup must hold for an app (paths in the tarball).
export const appEnvPaths = (slug: string, server: string | null) =>
  server ? [`servers/${server}/apps/${slug}/env`] : [`apps/${slug}/env`];
export const appSourcePaths = (slug: string, server: string | null) =>
  server ? [`servers/${server}/apps/${slug}/source`] : [`apps/${slug}/source`];
export const serviceEnvPaths = (slug: string, server: string | null) =>
  server ? [`servers/${server}/services/${slug}/.env`] : [`services/${slug}/.env`];

// ---------------- uploaded code on joined servers ----------------

// An upload app's code on a joined server is not in the registry tarball:
// that server's agent encrypts and uploads it itself (apps/source-backup.ts), next
// to the registry backup it belongs to:
//   _hangar/<YYYY-MM-DD>/<HHMMSS>Z/servers/<server>/apps/<slug>/source.tar.age
// Old registry backups simply have none.
export const REGISTRY_PREFIX_RE = /^_hangar\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/;
const SERVER_RE = '[a-z0-9][a-z0-9-]{0,30}';
const APP_RE = '[a-z][a-z0-9-]{1,30}[a-z0-9]';
const SOURCE_OBJECT_RE = new RegExp(`^servers\\/(${SERVER_RE})\\/apps\\/(${APP_RE})\\/source\\.tar\\.age$`);

/** The object of an app's uploaded code, relative to its registry backup's prefix. */
export const appSourceObject = (server: string, slug: string) => `servers/${server}/apps/${slug}/source.tar.age`;

/**
 * Object paths of one registry backup (relative to its prefix) -> the paths
 * appChecks looks for (servers/<server>/apps/<slug>/source), as if the code
 * were in the tarball.
 */
export function sourceMarkers(objects: string[]): string[] {
  return objects
    .map((p) => SOURCE_OBJECT_RE.exec(p))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => `servers/${m[1]}/apps/${m[2]}/source`)
    .sort();
}

/**
 * A recursive listing of _hangar/ (paths relative to it) -> for each app of
 * this server, the keys of its uploaded code, newest first (at most `max`:
 * an older copy is the fallback if the newest one does not open). Only
 * backups that were finished (their hangar.tar.age is there) count.
 */
export function appSourceKeys(paths: string[], server: string, max = 3): Record<string, string[]> {
  const done = new Set(
    paths.map((p) => /^(\d{4}-\d{2}-\d{2}\/\d{6}Z)\/hangar\.tar\.age$/.exec(p)?.[1]).filter(Boolean),
  );
  const out: Record<string, string[]> = {};
  for (const p of [...paths].sort().reverse()) {
    const m = /^(\d{4}-\d{2}-\d{2}\/\d{6}Z)\/(.+)$/.exec(p);
    const s = m && done.has(m[1]) ? SOURCE_OBJECT_RE.exec(m[2]) : null;
    if (!m || !s || s[1] !== server) continue;
    const list = (out[s[2]] ??= []);
    if (list.length < max) list.push(`_hangar/${p}`);
  }
  return out;
}

/** Is this the key of an app's uploaded code in a registry backup (and that app's)? */
export function isAppSourceKey(key: string, slug: string): boolean {
  const m = /^(_hangar\/\d{4}-\d{2}-\d{2}\/\d{6}Z)\/(.+)$/.exec(key);
  const s = m ? SOURCE_OBJECT_RE.exec(m[2]) : null;
  return !!s && s[2] === slug;
}

// Can this app be deployed again from what the registry backup holds?
// (The code comes from Git or the stored upload; the backup of an app's
// persistent folders is opened by the agent, drill.ts.)
// `liveEnv`: whether the app has environment variables now (null: unknown).
// An app without any (a static site, say) needs no env file in the backup.
export function appChecks(
  app: AppSummary | null,
  files: string[],
  live: AppSummary | null,
  liveEnv: boolean | null = null,
): DrillCheck[] {
  const has = new Set(files);
  if (!app)
    return [
      {
        name: 'registry',
        level: 'error',
        detail: 'not in the Hangar backup (added after it); it cannot be rebuilt until the next Hangar backup',
      },
    ];
  const out: DrillCheck[] = [];
  if (app.repo) {
    if (app.github && !has.has('data/github-app.json'))
      out.push({
        name: 'source',
        level: 'error',
        detail: `Git (${app.branch}), but the GitHub App credentials are not in the backup: a private repository cannot be pulled`,
      });
    else
      out.push({
        name: 'source',
        level: 'ok',
        detail: `Git repository, branch ${app.branch}${app.github ? ' (through the GitHub App)' : ''}`,
      });
  } else if (appSourcePaths(app.slug, app.server).some((p) => has.has(p)))
    out.push({ name: 'source', level: 'ok', detail: 'the uploaded code is in the backup' });
  else
    out.push({
      name: 'source',
      level: 'warn',
      detail: app.server
        ? `the uploaded code is not in this backup (was ${app.server} disconnected during the backup?); if that server is lost, the code from an older backup is used, and without one the code must be uploaded again`
        : 'the uploaded code is not in the backup; if the server is lost, the code must be uploaded again',
    });
  out.push(
    appEnvPaths(app.slug, app.server).some((p) => has.has(p))
      ? { name: 'environment variables', level: 'ok', detail: 'the env file is in the backup' }
      : liveEnv === false
        ? { name: 'environment variables', level: 'ok', detail: 'no environment variables, none needed' }
        : {
            name: 'environment variables',
            level: 'warn',
            detail: app.server
              ? `the env file is not in the backup (was ${app.server} disconnected during the backup?)`
              : 'the env file is not in the backup',
          },
  );
  if (app.secretFiles)
    out.push(
      has.has('data/secret.key')
        ? {
            name: 'secret files',
            level: 'ok',
            detail: `${app.secretFiles} files, encrypted; their key is in the backup`,
          }
        : {
            name: 'secret files',
            level: 'error',
            detail: `${app.secretFiles} files, but the encryption key (data/secret.key) is not in the backup: they cannot be opened`,
          },
    );
  const where = app.domain ? app.domain : app.routes ? `${app.routes} paths` : '';
  const liveWhere = live ? (live.domain ? live.domain : live.routes ? `${live.routes} paths` : '') : where;
  if (live && liveWhere !== where)
    out.push({
      name: 'address',
      level: 'warn',
      detail: `${where || 'no address'} in the backup, ${liveWhere || 'no address'} now`,
    });
  else out.push({ name: 'address', level: 'ok', detail: where || 'no address' });
  return out;
}

export function serviceEnvCheck(slug: string, server: string | null, files: string[]): DrillCheck {
  const ok = serviceEnvPaths(slug, server).some((p) => files.includes(p));
  return ok
    ? {
        name: 'passwords',
        level: 'ok',
        detail: "the service's .env file is in the registry backup (rebuilt with the old passwords)",
      }
    : {
        name: 'passwords',
        level: 'warn',
        detail:
          "the service's .env file is not in the registry backup: it is rebuilt with new passwords, and the linked apps must be updated",
      };
}

// ---------------- recovery time ----------------

// Measured per item (download + decrypt + restore) plus what a real
// recovery adds around it: a new server with Hangar, starting every
// Supabase stack, creating services, building apps (their last build time),
// DNS and certificates.
export const OVERHEAD = {
  mainSetupMs: 20 * 60_000,
  nodeSetupMs: 10 * 60_000,
  projectStartMs: 4 * 60_000,
  serviceStartMs: 60_000,
  appBuildMs: 3 * 60_000,
  dnsMs: 10 * 60_000,
};

export type EstimateServer = {
  name: string;
  main: boolean;
  items: { kind: ItemKind; ms: number }[];
  appBuildMs: (number | null)[];
};
export function estimateRecovery(servers: EstimateServer[]) {
  const out = servers.map((s) => {
    const data = s.items.reduce(
      (a, i) =>
        a +
        i.ms +
        (i.kind === 'project' ? OVERHEAD.projectStartMs : i.kind === 'service' ? OVERHEAD.serviceStartMs : 0),
      0,
    );
    const apps = s.appBuildMs.reduce<number>((a, b) => a + (b && b > 0 ? b : OVERHEAD.appBuildMs), 0);
    const setup = (s.main ? OVERHEAD.mainSetupMs : OVERHEAD.nodeSetupMs) + OVERHEAD.dnsMs;
    return { name: s.name, main: s.main, ms: setup + data + apps, setupMs: setup, dataMs: data, appsMs: apps };
  });
  return { totalMs: out.reduce((a, s) => a + s.ms, 0), servers: out };
}

export function durText(ms: number) {
  const m = Math.round(ms / 60_000);
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} s`;
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

// ---------------- monthly schedule ----------------

// The first Sunday of the month, 04:00 UTC (after the nightly backups and
// the Saturday verification).
function firstSunday(y: number, m: number) {
  const d = new Date(Date.UTC(y, m, 1, 4, 0));
  d.setUTCDate(1 + ((7 - d.getUTCDay()) % 7));
  return d;
}

export function monthlySlot(now: Date): Date {
  const cur = firstSunday(now.getUTCFullYear(), now.getUTCMonth());
  return cur.getTime() <= now.getTime() ? cur : firstSunday(now.getUTCFullYear(), now.getUTCMonth() - 1);
}

export function nextMonthly(now: Date): Date {
  const cur = firstSunday(now.getUTCFullYear(), now.getUTCMonth());
  return cur.getTime() > now.getTime() ? cur : firstSunday(now.getUTCFullYear(), now.getUTCMonth() + 1);
}

// Due when no drill started since the latest slot.
export const monthlyDue = (now: Date, lastStarted: string | null) =>
  !lastStarted || Date.parse(lastStarted) < monthlySlot(now).getTime();
