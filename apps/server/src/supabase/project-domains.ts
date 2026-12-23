// The addresses of a project.

import { agent } from '../lib/agent.ts';
import { config } from '../lib/config.ts';
import { HttpError } from '../lib/errors.ts';
import { audit, db, type Project, type User } from '../lib/db.ts';
import * as quota from '../users/quotas.ts';
import { DOMAIN_RE } from '../../../agent/src/lib/patterns.ts';
import { getProject, publicUrl, busy, setStatus, PRIMARY_DOMAIN_TEXT } from './project.ts';
import { syncProxy } from '../domains/proxy-sites.ts';

export function domainTaken(domain: string) {
  return !!(
    db.prepare('SELECT 1 FROM projects WHERE domain = ?').get(domain) ??
    db.prepare('SELECT 1 FROM project_domains WHERE domain = ?').get(domain) ??
    db.prepare('SELECT 1 FROM apps WHERE domain = ?').get(domain) ??
    db.prepare('SELECT 1 FROM app_domains WHERE domain = ?').get(domain) ??
    db.prepare('SELECT 1 FROM services WHERE domain = ?').get(domain) ??
    db.prepare('SELECT 1 FROM route_hosts WHERE domain = ?').get(domain) ??
    db.prepare('SELECT 1 FROM resource_redirects WHERE domain = ?').get(domain) ??
    db.prepare(`SELECT 1 FROM redirects WHERE host = ? AND path_prefix = ''`).get(domain)
  );
}

export function checkDomain(raw: unknown): string {
  const domain = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/\.$/, '') : '';
  if (!DOMAIN_RE.test(domain)) throw new HttpError(400, 'DOMAIN_INVALID');
  if (domain === config.panelHost) throw new HttpError(400, 'DOMAIN_USED_BY_PANEL');
  if (config.domainBlocklist.has(domain)) throw new HttpError(400, 'DOMAIN_HAS_OTHER_DNS_RECORD');
  if (domainTaken(domain)) throw new HttpError(409, 'DOMAIN_TAKEN');
  return domain;
}

export function extraDomains(p: Project): string[] {
  return (
    db.prepare('SELECT domain FROM project_domains WHERE project_id = ? ORDER BY domain').all(p.id) as {
      domain: string;
    }[]
  ).map((r) => r.domain);
}

async function applyDomains(p: Project) {
  const fresh = getProject(p.slug)!;
  await agent('PUT', `/projects/${p.slug}/domains`, { publicUrl: publicUrl(fresh), extraHosts: extraDomains(fresh) });
  await syncProxy();
}

function guard(p: Project) {
  if (busy(p.slug)) throw new HttpError(409, 'PROJECT_BUSY');
  if (p.status !== 'running' && p.status !== 'stopped') throw new HttpError(409, 'PROJECT_NOT_READY');
}

export async function addDomain(user: User, p: Project, raw: unknown) {
  guard(p);
  const domain = checkDomain(raw);
  await quota.enforce(user, p.owner_id, { kind: 'project', slug: p.slug, domains: [domain] });
  db.prepare('INSERT INTO project_domains (domain, project_id) VALUES (?, ?)').run(domain, p.id);
  audit(user.id, 'domain.add', p.slug, domain);
  try {
    await applyDomains(p);
  } catch (e) {
    db.prepare('DELETE FROM project_domains WHERE domain = ?').run(domain);
    throw e;
  }
}

export async function removeDomain(user: User, p: Project, domain: string) {
  guard(p);
  const r = db.prepare('DELETE FROM project_domains WHERE domain = ? AND project_id = ?').run(domain, p.id);
  if (!r.changes) throw new HttpError(404, 'PROJECT_DOMAIN_NOT_FOUND');
  audit(user.id, 'domain.remove', p.slug, domain);
  await applyDomains(p);
}

// New main address. The old one stays as an additional address unless
// keepOld is false, so apps using it keep working.
export async function setPrimaryDomain(user: User, p: Project, raw: unknown, keepOld: boolean) {
  guard(p);
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/\.$/, '') : '';
  const fromExtra = db
    .prepare('SELECT 1 FROM project_domains WHERE domain = ? AND project_id = ?')
    .get(normalized, p.id);
  const domain = fromExtra ? normalized : checkDomain(raw);
  if (!fromExtra) await quota.enforce(user, p.owner_id, { kind: 'project', slug: p.slug, domains: [domain] });
  const old = p.domain;
  db.exec('BEGIN');
  try {
    if (fromExtra) db.prepare('DELETE FROM project_domains WHERE domain = ?').run(domain);
    db.prepare('UPDATE projects SET domain = ? WHERE id = ?').run(domain, p.id);
    if (old && keepOld) db.prepare('INSERT INTO project_domains (domain, project_id) VALUES (?, ?)').run(old, p.id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  audit(user.id, 'domain.primary', p.slug, `${old ?? ''} -> ${domain}`);
  setStatus(
    p.id,
    p.status,
    `${PRIMARY_DOMAIN_TEXT}${domain}. Update the callback URL at your OAuth providers: https://${domain}/auth/v1/callback`,
  );
  await applyDomains(p);
}
