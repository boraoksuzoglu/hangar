// Point-in-time recovery, core side (see agent backups/pitr.ts): switch on/off per
// project, and make a new project from a project's state at a moment, or
// (latest: true, asked for explicitly) at the newest state its archive
// reaches.

import { agent } from '../lib/agent.ts';
import { audit, db, type Project, type User } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import {
  allocatePort,
  getProject,
  publicUrl,
  setStatus,
  syncProxy,
  trackJob,
  validateNew,
} from '../supabase/projects.ts';
import { log } from '../../../agent/src/lib/log.ts';

export const pitrStatus = (p: Project) => agent('GET', `/projects/${p.slug}/pitr`, undefined, 120_000);

export async function setPitr(user: User, p: Project, enabled: boolean) {
  // Its settings are in the data of both servers, and the copy only follows what is written to it.
  (await import('../servers/failover.ts')).projectNotProtected(p);
  if (p.status !== 'running') throw new HttpError(409, 'PROJECT_NOT_RUNNING');
  const r = await agent('PUT', `/projects/${p.slug}/pitr`, { enabled }, 60 * 60_000);
  audit(user.id, enabled ? 'pitr.enable' : 'pitr.disable', p.slug);
  // A move that kept the original until PITR runs here can finish now.
  if (enabled)
    void import('../servers/move.ts')
      .then((m) => m.settleMoves())
      .catch((e) => log.error('pitr', `settle moves: ${(e as Error).message}`));
  return r;
}

// Recovery runs to the millisecond (the agent keeps the fraction of a
// second); a finer time is refused rather than silently cut to an earlier
// moment, which would leave out the commits in between.
const SUB_MS = /[T ]\d{2}:\d{2}:\d{2}\.\d{3}(\d+)/;
// An archive period (generation) as the agent names it: "legacy" or "<system id>-<YYYYMMDDTHHMMSSZ>".
const GENERATION = /^(?:legacy|[0-9]{1,20}-[0-9]{8}T[0-9]{6}Z)$/;

export async function pitrRestore(
  user: User,
  src: Project,
  input: {
    time?: unknown;
    latest?: unknown;
    generation?: unknown;
    identity?: unknown;
    name?: unknown;
    slug?: unknown;
    domain?: unknown;
  },
) {
  const latest = input.latest === true;
  const time = latest ? null : typeof input.time === 'string' ? new Date(input.time) : new Date(NaN);
  if (time && Number.isNaN(time.getTime())) throw new HttpError(400, 'PITR_TIME_INVALID');
  if (time && /[1-9]/.test(SUB_MS.exec(String(input.time))?.[1] ?? '')) throw new HttpError(400, 'PITR_TIME_PRECISION');
  if (time && time.getTime() > Date.now() + 60_000) throw new HttpError(400, 'PITR_TIME_IN_FUTURE');
  const generation = input.generation === undefined || input.generation === '' ? undefined : input.generation;
  if (generation !== undefined && (typeof generation !== 'string' || !GENERATION.test(generation)))
    throw new HttpError(400, 'PITR_GENERATION_INVALID');
  const moment = `${time ? `as it was at ${time.toISOString()}` : 'as of its newest archived state'}${generation ? ` (archive period ${generation})` : ''}`;
  if (typeof input.identity !== 'string' || !input.identity.includes('AGE-SECRET-KEY-1'))
    throw new HttpError(400, 'BACKUP_KEY_REQUIRED');
  const v = validateNew(input);
  // A new project of the original's owner (their quota), on the original's
  // server: that server's agent has the WAL and makes the copy, so its
  // quota, its ports and the registry row all name that server.
  const server = src.server_id ?? null;
  const quota = await import('../users/quotas.ts');
  const { cpus } = await quota.enforce(user, src.owner_id ?? user.id, {
    kind: 'project',
    slug: v.slug,
    isNew: true,
    server,
    memMb: await quota.projectEstimateMb(src.components),
    domains: [v.domain],
    disk: true,
  });
  const port = await allocatePort([], server);
  const id = Number(
    db
      .prepare(
        `INSERT INTO projects (slug, name, domain, gw_port, owner_id, status, status_message, server_id, components, cpus) VALUES (?, ?, ?, ?, ?, 'restoring', ?, ?, ?, ?)`,
      )
      .run(
        v.slug,
        v.name,
        v.domain,
        port,
        src.owner_id ?? user.id,
        `Restoring ${src.name} ${moment}…`,
        server,
        src.components,
        cpus ?? null,
      ).lastInsertRowid,
  );
  audit(
    user.id,
    'pitr.restore',
    v.slug,
    `${src.slug} @ ${time ? time.toISOString() : 'latest'}${generation ? ` from ${generation}` : ''}`,
  );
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
            ...(time ? { time: time.toISOString() } : { latest: true }),
            ...(generation ? { generation } : {}),
            identity,
            gwPort: port,
            publicUrl: publicUrl({ domain: v.domain, gw_port: port }),
          },
          8 * 3600_000,
        );
        setStatus(id, 'running', `${src.name} as it was at ${r.recoveredTo}: ${r.report.join('; ')}`);
        if (cpus)
          await agent('PUT', `/projects/${v.slug}/limits`, { cpus: String(cpus) }, 15 * 60_000).catch((e) =>
            log.error('pitr', `limits ${v.slug}: ${(e as Error).message}`),
          );
        await syncProxy().catch((e) => log.error('pitr', `proxy sync failed: ${e.message}`));
      } catch (e) {
        setStatus(id, 'error', `Point-in-time restore failed: ${(e as Error).message}`);
      }
    })(),
  );
  return getProject(v.slug)!;
}
