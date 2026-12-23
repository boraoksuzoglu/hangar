// Checks what someone sets on an app.

import { config } from '../lib/config.ts';
import { db, type User } from '../lib/db.ts';
import { validateLinks } from '../services/services.ts';
import { HttpError } from '../lib/errors.ts';
import { canAccess, checkDomain, getProject } from '../supabase/projects.ts';
import * as quota from '../users/quotas.ts';
import { isPort } from '../../../agent/src/lib/patterns.ts';
import { type App } from './app.ts';

const BUILD_TYPES = ['auto', 'dockerfile', 'node', 'php', 'static'];

// ---------------- validation ----------------

export type AppInput = {
  server?: unknown;
  name?: unknown;
  slug?: unknown;
  repoUrl?: unknown;
  branch?: unknown;
  rootDir?: unknown;
  outputDir?: unknown;
  buildType?: unknown;
  containerPort?: unknown;
  memory?: unknown;
  healthPath?: unknown;
  domain?: unknown;
  supabaseProject?: unknown;
  supabaseSecret?: unknown;
  autoDeploy?: unknown;
  services?: unknown;
  cleanUrls?: unknown;
  spa?: unknown;
  redirectDomains?: unknown;
  watchPaths?: unknown;
  proxyTimeout?: unknown;
  deployStrategy?: unknown;
  deployAfterChecks?: unknown;
  requiredChecks?: unknown;
  catchAll?: unknown;
  cpus?: unknown;
  releaseCommand?: unknown;
  folders?: unknown;
  address?: unknown;
};

export function str(v: unknown) {
  return typeof v === 'string' ? v.trim() : '';
}

// `server`: where a new app goes (an existing one: its own server). `adopt`
// is set when the new main domain is a path-only host the app takes over.
export async function validateSettings(
  user: User,
  input: AppInput,
  current?: App,
  server: number | null = current?.server_id ?? null,
  adopt?: { host: string | null },
) {
  const out: Partial<App> = {};
  if (input.services !== undefined) out.services = JSON.stringify(await validateLinks(user, input.services));
  if (input.name !== undefined) {
    const name = str(input.name);
    if (!name || name.length > 60) throw new HttpError(400, 'NAME_LENGTH');
    out.name = name;
  }
  if (input.repoUrl !== undefined && !str(input.repoUrl)) {
    // No repo: an upload app (its files are sent to Hangar).
    out.repo_url = '';
    out.github_repo = null;
  } else if (input.repoUrl !== undefined) {
    let url = str(input.repoUrl).replace(/\/+$/, '');
    if (/^[\w.-]+\/[\w.-]+$/.test(url)) url = `https://github.com/${url}`;
    if (!/^https:\/\/[^\s'"@]+$/.test(url)) throw new HttpError(400, 'APP_REPO_URL_INVALID');
    url = url.replace(/\.git$/, '');
    out.repo_url = url;
    // GitHub repos: push webhooks and (for private repos) installation tokens.
    const gm = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)$/i.exec(url);
    out.github_repo = gm ? gm[1] : null;
  }
  if (input.branch !== undefined) {
    const b = str(input.branch) || 'main';
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(b) || b.startsWith('-')) throw new HttpError(400, 'APP_BRANCH_INVALID');
    out.branch = b;
  }
  for (const [k, col] of [
    ['rootDir', 'root_dir'],
    ['outputDir', 'output_dir'],
  ] as const) {
    if (input[k] === undefined) continue;
    const d = str(input[k]).replace(/^\/+|\/+$/g, '');
    if (d && (!/^[A-Za-z0-9._/-]+$/.test(d) || d.split('/').includes('..')))
      throw new HttpError(400, 'APP_DIRECTORY_INVALID');
    out[col] = d;
  }
  if (input.buildType !== undefined) {
    const t = str(input.buildType) || 'auto';
    if (!BUILD_TYPES.includes(t)) throw new HttpError(400, 'APP_BUILD_TYPE_INVALID');
    out.build_type = t as App['build_type'];
  }
  if (input.containerPort !== undefined) {
    const v = input.containerPort === null || input.containerPort === '' ? null : Number(input.containerPort);
    if (v !== null && !isPort(v)) throw new HttpError(400, 'PORT_INVALID');
    out.container_port = v;
  }
  if (input.memory !== undefined) {
    const m = str(input.memory) || '512m';
    if (!/^\d+[mg]$/.test(m)) throw new HttpError(400, 'MEMORY_FORMAT_INVALID');
    const mb = m.endsWith('g') ? Number(m.slice(0, -1)) * 1024 : Number(m.slice(0, -1));
    if (mb < 64 || mb > 8192) throw new HttpError(400, 'APP_MEMORY_RANGE');
    out.memory = m;
  }
  if (input.cpus !== undefined) out.cpus = quota.parseCpus(input.cpus);
  if (input.healthPath !== undefined) {
    const h = str(input.healthPath) || '/';
    if (!/^\/[^\s]*$/.test(h)) throw new HttpError(400, 'APP_HEALTH_PATH_INVALID');
    out.health_path = h;
  }
  if (input.supabaseProject !== undefined) {
    const s = str(input.supabaseProject);
    if (s) {
      const p = getProject(s);
      if (!p || !canAccess(user, p)) throw new HttpError(400, 'APP_SUPABASE_PROJECT_NOT_FOUND');
    }
    out.supabase_project = s || null;
  }
  if (input.supabaseSecret !== undefined) out.supabase_secret = input.supabaseSecret === true ? 1 : 0;
  if (input.cleanUrls !== undefined) out.clean_urls = input.cleanUrls === false ? 0 : 1;
  if (input.spa !== undefined) {
    const v = input.spa === true ? 'on' : input.spa === false ? 'off' : str(input.spa) || 'auto';
    if (!['auto', 'on', 'off'].includes(v)) throw new HttpError(400, 'APP_SPA_MODE_INVALID');
    out.spa = v as App['spa'];
  }
  if (input.autoDeploy !== undefined) out.auto_deploy = input.autoDeploy === false ? 0 : 1;
  if (input.watchPaths !== undefined)
    out.watch_paths = JSON.stringify((await import('./watch-paths.ts')).parseWatchPaths(input.watchPaths));
  if (input.proxyTimeout !== undefined)
    out.proxy_timeout_s = (await import('./path-routes.ts')).parseTimeout(input.proxyTimeout, null);
  if (input.deployStrategy !== undefined) {
    if (input.deployStrategy !== 'overlap' && input.deployStrategy !== 'single')
      throw new HttpError(400, 'APP_DEPLOY_STRATEGY_INVALID');
    out.deploy_strategy = input.deployStrategy;
  }
  if (input.folders !== undefined)
    out.folders = JSON.stringify((await import('./folders.ts')).parseFolders(input.folders));
  if (input.releaseCommand !== undefined) {
    const c = str(input.releaseCommand);
    if (c.length > 4000 || /[\r\n\0]/.test(c)) throw new HttpError(400, 'APP_RELEASE_COMMAND_INVALID');
    out.release_command = c;
  }
  if (input.deployAfterChecks !== undefined) out.deploy_after_checks = input.deployAfterChecks === true ? 1 : 0;
  if (input.requiredChecks !== undefined)
    out.required_checks = JSON.stringify((await import('./checks.ts')).parseRequiredChecks(input.requiredChecks));
  if (input.catchAll !== undefined) {
    if (typeof input.catchAll !== 'boolean') throw new HttpError(400, 'APP_CATCH_ALL_INVALID');
    out.catch_all = input.catchAll ? 1 : 0;
  }
  if (input.domain !== undefined) {
    let d = str(input.domain).toLowerCase().replace(/\.$/, '');
    if (d && !d.includes('.') && config.domainSuffix) d = `${d}.${config.domainSuffix}`;
    if (!d) out.domain = null;
    // One of the app's own redirect domains may become the main one, and so
    // may a path-only host on the app's server (its routes join the app's site).
    else if (d !== current?.domain) {
      if (current && redirectDomains(current).includes(d)) out.domain = checkDomainFormat(d);
      else if ((await import('./path-routes.ts')).adoptable(user, d, { id: current?.id ?? 0, server_id: server })) {
        out.domain = checkDomainFormat(d);
        if (adopt) adopt.host = d;
      } else out.domain = checkDomain(d);
    }
  }
  // The catch-all answers with the main domain's certificate: it needs one.
  const catchAll = out.catch_all ?? current?.catch_all ?? 0;
  if (catchAll === 1 && !('domain' in out ? out.domain : current?.domain))
    throw new HttpError(400, current?.catch_all === 1 ? 'APP_CATCH_ALL_DOMAIN_LOCKED' : 'APP_CATCH_ALL_NEEDS_DOMAIN');
  return out;
}

// ---------------- catch-all ----------------

/** The app of this server (null = main) that gets host names no other site serves. */
export function catchAllHolder(
  server: number | null,
  exceptAppId?: number,
): Pick<App, 'id' | 'slug' | 'name'> | undefined {
  return db
    .prepare('SELECT id, slug, name FROM apps WHERE catch_all = 1 AND IFNULL(server_id, 0) = ? AND id != ?')
    .get(server ?? 0, exceptAppId ?? 0) as Pick<App, 'id' | 'slug' | 'name'> | undefined;
}

/** The 409 for a server whose catch-all another app already holds. */
export function catchAllTakenError(h: Pick<App, 'slug' | 'name'>) {
  return new HttpError(409, 'APP_CATCH_ALL_TAKEN', { holderName: h.name, holderSlug: h.slug });
}

export function checkCatchAllFree(server: number | null, exceptAppId?: number) {
  const h = catchAllHolder(server, exceptAppId);
  if (h) throw catchAllTakenError(h);
}

// ---------------- redirect domains ----------------

// Extra names that answer with a 301 to the app's main domain (same path and
// query), e.g. www.example.com -> example.com. Each gets its own certificate
// and DNS record like any other domain.
const MAX_REDIRECT_DOMAINS = 10;

export function redirectDomains(a: Pick<App, 'id'>): string[] {
  return (
    db.prepare('SELECT domain FROM app_domains WHERE app_id = ? ORDER BY domain').all(a.id) as { domain: string }[]
  ).map((r) => r.domain);
}

function checkDomainFormat(d: string) {
  if (!/^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d))
    throw new HttpError(400, 'DOMAIN_INVALID');
  return d;
}

export function parseRedirectDomains(raw: unknown, main: string | null, current?: App): string[] | undefined {
  if (raw === undefined) return undefined;
  // A list, or text: comma/space separated, or a JSON array (some MCP clients send arrays as JSON text).
  let list: unknown = raw;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (t.startsWith('[')) {
      try {
        list = JSON.parse(t);
      } catch {
        throw new HttpError(400, 'APP_REDIRECT_DOMAINS_NOT_LIST');
      }
    } else list = t ? t.split(/[\s,]+/) : [];
  }
  if (!Array.isArray(list)) throw new HttpError(400, 'APP_REDIRECT_DOMAINS_NOT_LIST');
  const own = current ? redirectDomains(current) : [];
  const out: string[] = [];
  for (const x of list) {
    let d = str(x).toLowerCase().replace(/\.$/, '');
    if (!d) continue;
    if (!d.includes('.') && config.domainSuffix) d = `${d}.${config.domainSuffix}`;
    if (d === main) throw new HttpError(400, 'APP_REDIRECT_DOMAIN_IS_MAIN');
    if (out.includes(d)) continue;
    // Its own names (the current main one too, when they are swapped) are free.
    if (own.includes(d) || d === current?.domain) checkDomainFormat(d);
    else checkDomain(d);
    out.push(d);
  }
  if (out.length > MAX_REDIRECT_DOMAINS)
    throw new HttpError(400, 'APP_REDIRECT_DOMAINS_TOO_MANY', { max: MAX_REDIRECT_DOMAINS });
  if (out.length && !main) throw new HttpError(400, 'APP_REDIRECT_NEEDS_DOMAIN');
  return out;
}

export function setRedirectDomains(appId: number, list: string[]) {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM app_domains WHERE app_id = ?').run(appId);
    for (const d of list) db.prepare('INSERT INTO app_domains (domain, app_id) VALUES (?, ?)').run(d, appId);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
