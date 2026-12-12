// Moving an app, a service or a Supabase project to another server.
//
// - App: its env (and, for upload apps, its source) is copied to the target,
//   it is built and started there, then the domain follows (proxy + DNS) and
//   the old copy is removed. The old container keeps serving until the new
//   one is live; if the build fails the app stays where it was.
// - Service / Supabase project: a fresh backup on the old server is restored
//   on the target (the backup is encrypted; restoring needs the backup's
//   private key, which Hangar never keeps), then the address follows and the
//   old copy is removed. Writes made after that backup are not carried over,
//   so the old copy is stopped right after the backup. Apps that use a moved
//   service move with it (they must share a server).

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { audit, db, type Project, type User } from './db.ts';
import { config } from './config.ts';
import {
  HttpError,
  allocatePort,
  publicUrl,
  setStatus as setProjectStatus,
  syncProxy,
  getProject,
} from './projects.ts';
import * as A from './apps.ts';
import * as S from './services.ts';
import * as nodes from './nodes.ts';
import * as quota from './quotas.ts';

const label = (id: number | null) => nodes.serverName(id) ?? nodes.mainLabel();
const moving = new Set<string>();

function target(input: unknown, current: number | null) {
  const t = nodes.resolveServer(input);
  if ((t ?? null) === (current ?? null)) throw new HttpError(400, 'Zaten o sunucuda.');
  if (current && !nodes.isOnline(current))
    throw new HttpError(409, `"${label(current)}" sunucusu bağlı değil. Taşımak için sunucunun bağlı olması gerekir.`);
  return t;
}

function once(key: string) {
  if (moving.has(key)) throw new HttpError(409, 'Bu taşıma zaten sürüyor.');
  moving.add(key);
  return () => moving.delete(key);
}

// ---------------- apps ----------------

export async function moveApp(user: User, a: A.App, input: { server?: unknown }) {
  const to = target(input.server, a.server_id ?? null);
  const from = a.server_id ?? null;
  // Only to servers the owner may use (their quota).
  await quota.enforce(user, a.owner_id, { kind: 'app', slug: a.slug, server: to });
  // Linked services have to be there already (or move them: they take their apps along).
  for (const slug of JSON.parse(a.services || '[]') as string[]) {
    const s = S.getService(slug);
    if (s && (s.server_id ?? null) !== to)
      throw new HttpError(
        400,
        `Bu uygulama ${label(s.server_id ?? null)} sunucusundaki "${slug}" servisini kullanıyor. Servisi taşı; uygulama onunla birlikte taşınır.`,
      );
  }
  if (to && a.supabase_project) {
    const p = getProject(a.supabase_project);
    if (p && !p.domain && (p.server_id ?? null) !== to)
      throw new HttpError(400, 'Bağlı Supabase projesinin alan adı yok; uygulama projeyle aynı sunucuda kalmalı.');
  }
  // A catch-all app needs a target server without one.
  catchAllFree(a, to);
  const done = once(`app:${a.slug}`);
  try {
    // Env and source to the target first (both servers are reachable now).
    const { values } = await nodes.agentOn<{ values: Record<string, string> }>(from, 'GET', `/apps/${a.slug}/env`);
    await nodes.agentOn(to, 'PUT', `/apps/${a.slug}/env`, { values });
    if (!a.repo_url) await copySource(a.slug, from, to);
    const portA = await allocatePort([], to);
    const portB = await allocatePort([portA], to);
    db.prepare('UPDATE apps SET server_id = ?, port_a = ?, port_b = ? WHERE id = ?').run(to, portA, portB, a.id);
    followRouteHosts(a.id, to);
    audit(user.id, 'app.move', a.slug, `${label(from)} → ${label(to)}`);
    const d = A.enqueueDeploy(A.getApp(a.slug)!, 'manual', user.id, undefined, { skipQuota: true });
    // When the new copy is live, the old one goes; if it fails, back.
    void (async () => {
      try {
        const status = await waitDeploy(d.id);
        if (status === 'live') {
          await nodes
            .agentOn(from, 'DELETE', `/apps/${a.slug}`)
            .catch((e) => console.error(`move ${a.slug}: old copy: ${e.message}`));
        } else {
          db.prepare('UPDATE apps SET server_id = ?, port_a = ?, port_b = ? WHERE id = ?').run(
            from,
            a.port_a,
            a.port_b,
            a.id,
          );
          followRouteHosts(a.id, from);
          await nodes.agentOn(to, 'DELETE', `/apps/${a.slug}`).catch(() => {});
          await syncProxy().catch(() => {});
        }
      } finally {
        done();
      }
    })();
    return { deploymentId: d.id, from: label(from), to: label(to) };
  } catch (e) {
    done();
    throw e;
  }
}

// Path-only hosts whose routes are all this app's move with it.
function followRouteHosts(appId: number, to: number | null) {
  db.prepare(
    'UPDATE route_hosts SET server_id = ? WHERE domain IN (SELECT domain FROM app_routes WHERE app_id = ?) AND domain NOT IN (SELECT domain FROM app_routes WHERE app_id != ?)',
  ).run(to, appId, appId);
}

function catchAllFree(a: A.App, to: number | null) {
  if (a.catch_all !== 1) return;
  const h = A.catchAllHolder(to, a.id);
  if (h) throw new HttpError(409, `"${a.slug}" tanımsız alan adlarını karşılıyor. ${A.catchAllTakenMessage(h)}`);
}

async function copySource(slug: string, from: number | null, to: number | null) {
  const r = await nodes.agentOn<{ file: string }>(from, 'POST', `/apps/${slug}/source/archive`, {}, 10 * 60_000);
  // The archive goes through the panel's data dir; a joined target downloads it from there.
  let name = r.file;
  if (from) {
    const { data } = await nodes.agentOn<{ data: string }>(from, 'POST', '/files/take', { name: r.file }, 10 * 60_000);
    name = `uploads/move-${randomBytes(6).toString('hex')}.tgz`;
    fs.mkdirSync(path.join(config.dataDir, 'uploads'), { recursive: true });
    fs.writeFileSync(path.join(config.dataDir, name), Buffer.from(data, 'base64'), { mode: 0o644 });
  }
  try {
    await nodes.agentOn(to, 'PUT', `/apps/${slug}/source/archive`, { file: name }, 15 * 60_000);
  } finally {
    fs.rmSync(path.join(config.dataDir, name), { force: true });
  }
}

async function waitDeploy(id: number) {
  for (let i = 0; i < 720; i++) {
    const r = db.prepare('SELECT status FROM deployments WHERE id = ?').get(id) as { status: string } | undefined;
    if (!r || ['live', 'failed', 'cancelled', 'superseded'].includes(r.status)) return r?.status ?? 'gone';
    await new Promise((ok) => setTimeout(ok, 5_000));
  }
  return 'timeout';
}

// ---------------- services ----------------

function identityOf(input: { identity?: unknown }) {
  if (typeof input.identity !== 'string' || !input.identity.includes('AGE-SECRET-KEY-1'))
    throw new HttpError(400, 'Taşıma için AGE-SECRET-KEY-1… ile başlayan yedek anahtarı gerekli.');
  return input.identity;
}

async function backupsOn() {
  const { backupStatus } = await import('./backups.ts');
  if (!(await backupStatus()).configured)
    throw new HttpError(409, 'Taşıma yedekler üzerinden yapılır. Önce yedeklemeyi ayarla: Ayarlar → Yedekler.');
}

export async function moveService(user: User, s: S.Service, input: { server?: unknown; identity?: unknown }) {
  const to = target(input.server, s.server_id ?? null);
  const from = s.server_id ?? null;
  await quota.enforce(user, s.owner_id, { kind: 'service', slug: s.slug, server: to });
  const identity = identityOf(input);
  await backupsOn();
  if (s.status !== 'running') throw new HttpError(409, 'Servis çalışır durumda olmalı.');
  const t = (await S.templates()).find((x) => x.id === s.template);
  if (!t) throw new HttpError(400, 'Bilinmeyen servis türü.');
  const apps = (db.prepare('SELECT * FROM apps').all() as A.App[]).filter((a) =>
    (JSON.parse(a.services || '[]') as string[]).includes(s.slug),
  );
  for (const a of apps) catchAllFree(a, to);
  const done = once(`service:${s.slug}`);
  audit(user.id, 'service.move', s.slug, `${label(from)} → ${label(to)}`);
  S.setStatus(s.id, 'restoring', `${label(to)} sunucusuna taşınıyor…`);
  void (async () => {
    try {
      // Same size and settings on the target (services made before sizes:
      // the preset that fits their memory limit).
      const cur = await S.sizeOf(s).catch(() => ({ size: null, mode: null, memory: null }));
      const b = await S.backupService(s.slug, 'manual', user.id);
      if (b.status !== 'ok' || !b.prefix) throw new Error(`Yedek alınamadı: ${b.message}`);
      await nodes.agentOn(from, 'POST', `/services/${s.slug}/actions/stop`, undefined, 10 * 60_000).catch(() => {});
      const port = await allocatePort([], to);
      const memory = cur.memory ?? t.memory;
      const size = cur.size ?? undefined;
      const mode = cur.mode ?? undefined;
      await nodes.agentOn(
        to,
        'POST',
        `/services/${s.slug}`,
        {
          template: t.id,
          port,
          memory,
          size,
          mode,
          ...(s.cpus ? { cpus: String(s.cpus) } : {}),
          url: s.domain ? `https://${s.domain}` : `http://127.0.0.1:${port}`,
        },
        30 * 60_000,
      );
      await nodes.agentOn(to, 'POST', `/services/${s.slug}/restore`, { source: b.prefix, identity }, 6 * 3600_000);
      db.prepare('UPDATE services SET server_id = ?, port = ? WHERE id = ?').run(to, port, s.id);
      S.setStatus(s.id, 'running', `${label(from)} → ${label(to)} taşındı.`);
      await syncProxy().catch(() => {});
      await nodes
        .agentOn(from, 'DELETE', `/services/${s.slug}`, { confirm: s.slug }, 10 * 60_000)
        .catch((e) => console.error(`move ${s.slug}: old copy: ${e.message}`));
      // Its apps follow (they reach it over a Docker network on the same server).
      for (const a of apps)
        await moveApp(user, A.getApp(a.slug)!, { server: to ?? 'main' }).catch((e) =>
          console.error(`move ${a.slug}: ${e.message}`),
        );
    } catch (e) {
      // The old copy is still there: start it again.
      await nodes.agentOn(from, 'POST', `/services/${s.slug}/actions/start`, undefined, 10 * 60_000).catch(() => {});
      await nodes.agentOn(to, 'DELETE', `/services/${s.slug}`, { confirm: s.slug }, 10 * 60_000).catch(() => {});
      S.setStatus(s.id, 'running', `Taşıma başarısız, servis yerinde kaldı: ${(e as Error).message}`);
    } finally {
      done();
    }
  })();
  return { from: label(from), to: label(to), apps: apps.map((a) => a.slug) };
}

// ---------------- Supabase projects ----------------

export async function moveProject(user: User, p: Project, input: { server?: unknown; identity?: unknown }) {
  const to = target(input.server, p.server_id ?? null);
  const from = p.server_id ?? null;
  await quota.enforce(user, p.owner_id, { kind: 'project', slug: p.slug, server: to });
  const identity = identityOf(input);
  await backupsOn();
  if (p.status !== 'running') throw new HttpError(409, 'Proje çalışır durumda olmalı.');
  if (!p.domain) throw new HttpError(400, 'Alan adı olmayan bir proje taşınamaz.');
  const done = once(`project:${p.slug}`);
  audit(user.id, 'project.move', p.slug, `${label(from)} → ${label(to)}`);
  setProjectStatus(p.id, 'restoring', `${label(to)} sunucusuna taşınıyor…`);
  void (async () => {
    const { backupProject } = await import('./backups.ts');
    try {
      const b = await backupProject(p.slug, 'manual', user.id);
      if (b.status !== 'ok' || !b.prefix) throw new Error(`Yedek alınamadı: ${b.message}`);
      await nodes.agentOn(from, 'POST', `/projects/${p.slug}/actions/stop`, undefined, 10 * 60_000).catch(() => {});
      const gwPort = await allocatePort([], to);
      const r = await nodes.agentOn<{ report: string[] }>(
        to,
        'POST',
        `/projects/${p.slug}/restore`,
        { source: b.prefix, identity, gwPort, publicUrl: publicUrl(p), keepKeys: true },
        6 * 3600_000,
      );
      const extra = (
        db.prepare('SELECT domain FROM project_domains WHERE project_id = ?').all(p.id) as { domain: string }[]
      ).map((x) => x.domain);
      if (extra.length)
        await nodes.agentOn(to, 'PUT', `/projects/${p.slug}/domains`, { publicUrl: publicUrl(p), extraHosts: extra });
      db.prepare('UPDATE projects SET server_id = ?, gw_port = ? WHERE id = ?').run(to, gwPort, p.id);
      setProjectStatus(p.id, 'running', `${label(from)} → ${label(to)} taşındı. ${r.report.join('; ')}`);
      await syncProxy().catch(() => {});
      await nodes
        .agentOn(from, 'DELETE', `/projects/${p.slug}`, { confirm: p.slug }, 10 * 60_000)
        .catch((e) => console.error(`move ${p.slug}: old copy: ${e.message}`));
    } catch (e) {
      await nodes.agentOn(from, 'POST', `/projects/${p.slug}/actions/start`, undefined, 10 * 60_000).catch(() => {});
      await nodes.agentOn(to, 'DELETE', `/projects/${p.slug}`, { confirm: p.slug }, 10 * 60_000).catch(() => {});
      setProjectStatus(p.id, 'running', `Taşıma başarısız, proje yerinde kaldı: ${(e as Error).message}`);
    } finally {
      done();
    }
  })();
  return { from: label(from), to: label(to) };
}
