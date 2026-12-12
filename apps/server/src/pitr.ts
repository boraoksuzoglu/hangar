// Point-in-time recovery, core side (see agent/pitr.ts): switch on/off per
// project, and make a new project from a project's state at a moment.

import { agent } from './agent.ts';
import { audit, db, type Project, type User } from './db.ts';
import {
  HttpError,
  allocatePort,
  getProject,
  publicUrl,
  setStatus,
  syncProxy,
  trackJob,
  validateNew,
} from './projects.ts';

export const pitrStatus = (p: Project) => agent('GET', `/projects/${p.slug}/pitr`, undefined, 120_000);

export async function setPitr(user: User, p: Project, enabled: boolean) {
  if (p.status !== 'running') throw new HttpError(409, 'Proje çalışmıyor.');
  const r = await agent('PUT', `/projects/${p.slug}/pitr`, { enabled }, 60 * 60_000);
  audit(user.id, enabled ? 'pitr.enable' : 'pitr.disable', p.slug);
  return r;
}

export async function pitrRestore(
  user: User,
  src: Project,
  input: { time?: unknown; identity?: unknown; name?: unknown; slug?: unknown; domain?: unknown },
) {
  const time = typeof input.time === 'string' ? new Date(input.time) : new Date(NaN);
  if (Number.isNaN(time.getTime())) throw new HttpError(400, 'Geçersiz tarih ya da saat.');
  if (time.getTime() > Date.now() + 60_000) throw new HttpError(400, 'Gelecekteki bir ana dönülemez.');
  if (typeof input.identity !== 'string' || !input.identity.includes('AGE-SECRET-KEY-1'))
    throw new HttpError(400, 'AGE-SECRET-KEY-1… ile başlayan yedek anahtarı gerekli.');
  const v = validateNew(input);
  // A new project of the original's owner (their quota), on the main server.
  const quota = await import('./quotas.ts');
  const { cpus } = await quota.enforce(user, src.owner_id ?? user.id, {
    kind: 'project',
    slug: v.slug,
    isNew: true,
    server: null,
    memMb: await quota.projectEstimateMb(src.components),
    domains: [v.domain],
    disk: true,
  });
  const port = await allocatePort();
  const id = Number(
    db
      .prepare(
        `INSERT INTO projects (slug, name, domain, gw_port, owner_id, status, status_message, components, cpus) VALUES (?, ?, ?, ?, ?, 'restoring', ?, ?, ?)`,
      )
      .run(
        v.slug,
        v.name,
        v.domain,
        port,
        src.owner_id ?? user.id,
        `${src.name} projesinin ${time.toISOString()} anındaki hali geri getiriliyor…`,
        src.components,
        cpus ?? null,
      ).lastInsertRowid,
  );
  audit(user.id, 'pitr.restore', v.slug, `${src.slug} @ ${time.toISOString()}`);
  const identity = input.identity;
  trackJob(
    v.slug,
    (async () => {
      try {
        const r = await agent<{ report: string[]; recoveredTo: string }>(
          'POST',
          `/projects/${src.slug}/pitr/restore`,
          {
            target: v.slug,
            time: time.toISOString(),
            identity,
            gwPort: port,
            publicUrl: publicUrl({ domain: v.domain, gw_port: port }),
          },
          8 * 3600_000,
        );
        setStatus(id, 'running', `${src.name} projesinin ${r.recoveredTo} anındaki hali: ${r.report.join('; ')}`);
        if (cpus)
          await agent('PUT', `/projects/${v.slug}/limits`, { cpus: String(cpus) }, 15 * 60_000).catch((e) =>
            console.error(`limits ${v.slug}: ${(e as Error).message}`),
          );
        await syncProxy().catch((e) => console.error(`proxy sync failed: ${e.message}`));
      } catch (e) {
        setStatus(id, 'error', `Geri dönüş başarısız: ${(e as Error).message}`);
      }
    })(),
  );
  return getProject(v.slug)!;
}
