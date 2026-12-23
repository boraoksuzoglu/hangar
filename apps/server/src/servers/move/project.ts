// Moving a Supabase project.

import { audit, db, type Project, type User } from '../../lib/db.ts';
import { HttpError } from '../../lib/errors.ts';
import {
  allocatePort,
  isBusy as projectBusy,
  publicUrl,
  setStatus as setProjectStatus,
  syncProxy,
  getProject,
} from '../../supabase/projects.ts';
import * as nodes from '../nodes.ts';
import { projectNotProtected } from '../failover.ts';
import * as quota from '../../users/quotas.ts';
import { holdPorts } from '../port-reservations.ts';
import { writeMove, type MoveRecord } from '../move-journal.ts';
import { log } from '../../../../agent/src/lib/log.ts';
import {
  target,
  destination,
  same,
  once,
  begin,
  markOriginal,
  end,
  label,
  removeLeftover,
  step,
  createOnTarget,
  atomically,
  startAgain,
  dropCreated,
} from './common.ts';
import { identityOf, backupsOn } from './service.ts';
import { addressFollowed } from './kept.ts';

// ---------------- Supabase projects ----------------

/**
 * Whether point-in-time recovery is on for the project where it is now. A
 * status that cannot be read (or a damaged PITR marker) refuses the move:
 * "unknown" is never taken for "off", which would end the archive silently.
 */
async function pitrAtSource(slug: string, from: number | null): Promise<boolean> {
  let st: { state?: string; enabled?: boolean; issues?: string[]; markerError?: string | null };
  try {
    st = await nodes.agentOn(from, 'GET', `/projects/${slug}/pitr`, undefined, 120_000);
  } catch (e) {
    throw new HttpError(409, 'MOVE_PITR_UNKNOWN', { detail: (e as Error).message.slice(0, 300) });
  }
  if (st?.issues?.includes('marker'))
    throw new HttpError(409, 'MOVE_PITR_UNKNOWN', { detail: String(st.markerError ?? 'damaged marker').slice(0, 300) });
  return st?.enabled === true;
}

/** How many customized Auth e-mails the move has to bring along (an older Hangar there has none). */
async function mailsAtSource(slug: string, from: number | null): Promise<number> {
  try {
    const r = await nodes.agentOn<{ templates?: { customized: boolean; enabled?: boolean }[] }>(
      from,
      'GET',
      `/projects/${slug}/mail-templates`,
      undefined,
      120_000,
    );
    return (r?.templates ?? []).filter((t) => t.customized || t.enabled).length;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return 0;
    throw e;
  }
}

/** A move's original waits until PITR runs on the target: does it now (on, with a base of its own period)? */
export async function pitrEstablished(r: MoveRecord): Promise<boolean> {
  const st = await nodes
    .agentOn<{ enabled?: boolean; windows?: { current?: boolean; bases?: number }[] }>(
      r.to,
      'GET',
      `/projects/${r.slug}/pitr`,
      undefined,
      120_000,
    )
    .catch(() => null);
  return !!st?.enabled && !!st.windows?.some((w) => w.current && (w.bases ?? 0) > 0);
}

export async function moveProject(user: User, p: Project, input: { server?: unknown; identity?: unknown }) {
  const to = target(input.server, p.server_id ?? null);
  const from = p.server_id ?? null;
  projectNotProtected(p);
  await quota.enforce(user, p.owner_id, { kind: 'project', slug: p.slug, server: to });
  const identity = identityOf(input);
  await backupsOn();
  if (p.status !== 'running') throw new HttpError(409, 'MOVE_PROJECT_NOT_RUNNING');
  if (!p.domain) throw new HttpError(400, 'MOVE_PROJECT_NO_DOMAIN');
  const left = await destination('project', p.slug, to);
  const pitrOn = await pitrAtSource(p.slug, from);
  const mails = await mailsAtSource(p.slug, from);
  // The checks above awaited: read it again, with no await from here to the
  // journal record (the fence).
  const now = getProject(p.slug);
  if (!now || !same(now.server_id, from) || now.domain !== p.domain) throw new HttpError(409, 'MOVE_CHANGED_MEANWHILE');
  if (projectBusy(p.slug)) throw new HttpError(409, 'PROJECT_BUSY');
  if (now.status !== 'running') throw new HttpError(409, 'MOVE_PROJECT_NOT_RUNNING');
  const done = once(`project:${p.slug}`);
  // The journal record is also the fence: from here on nothing else starts,
  // stops or changes the project (projects.ts busy), in any process.
  const r = begin('project', p.slug, from, to, { ports: { a: p.gw_port, b: null } });
  try {
    await markOriginal(r);
  } catch (e) {
    end(r, 'failed', (e as Error).message);
    done();
    throw e;
  }
  audit(user.id, 'project.move', p.slug, `${label(from)} → ${label(to)}`);
  setProjectStatus(p.id, 'restoring', `Moving to ${label(to)}…`);
  void (async () => {
    const { backupProject } = await import('../../backups/backups.ts');
    try {
      await removeLeftover('project', p.slug, to, left);
      // Write freeze: the whole project stops (no API, no clients); the
      // backup starts its database alone for the dump and stops it again.
      step(r, 'stop-source', { sourceStopped: true });
      await nodes.agentOn(from, 'POST', `/projects/${p.slug}/actions/stop`, undefined, 10 * 60_000);
      step(r, 'backup');
      const b = await backupProject(p.slug, 'manual', user.id, { move: r.id });
      if (b.status !== 'ok' || !b.prefix) throw new Error(`Backup failed: ${b.message}`);
      const gwPort = await allocatePort([], to);
      step(r, 'restore');
      // Strict acceptance (agent backup.ts): the backup's row counts are
      // required and every counted row must be back, failed rules on Auth,
      // Storage and Vault tables fail it, and Vault's secrets must decrypt.
      const res = await createOnTarget(r, (receipt) =>
        nodes.agentOn<{ report: string[]; strict?: boolean; mailTemplates?: number }>(
          to,
          'POST',
          `/projects/${p.slug}/restore`,
          { source: b.prefix, identity, gwPort, publicUrl: publicUrl(p), keepKeys: true, receipt, strict: true },
          6 * 3600_000,
        ),
      );
      if (res.strict !== true)
        throw new Error(`Hangar on ${label(to)} cannot check a move's restore strictly; update Hangar on that server`);
      if (mails && res.mailTemplates !== mails)
        throw new Error(
          `Hangar on ${label(to)} did not bring back the ${mails} customized Auth e-mail(s); update Hangar on that server`,
        );
      const extra = (
        db.prepare('SELECT domain FROM project_domains WHERE project_id = ?').all(p.id) as { domain: string }[]
      ).map((x) => x.domain);
      if (extra.length)
        await nodes.agentOn(to, 'PUT', `/projects/${p.slug}/domains`, { publicUrl: publicUrl(p), extraHosts: extra });
      // The switch: registry, the original's gateway port held for it, journal.
      // What the kept original waits for is recorded with it, before it is
      // known: the address following and, with PITR on, PITR running on the
      // target. Each is cleared only once confirmed below, so a restart in
      // between leaves the original unremovable until settleMoves sees both.
      atomically(() => {
        db.prepare('UPDATE projects SET server_id = ?, gw_port = ? WHERE id = ?').run(to, gwPort, p.id);
        holdPorts(db, [p.gw_port]);
        Object.assign(r, { phase: 'switch', switched: true, waitingProxy: true, waitingPitr: pitrOn });
        writeMove(db, r);
      }, r);
      const kept = `The original is kept on ${label(from)}, stopped, until you remove it.`;
      setProjectStatus(
        p.id,
        'running',
        `Moved ${label(from)} → ${label(to)}. ${(res.report ?? []).join('; ')}. ${kept}`,
      );
      const proxy = await addressFollowed(p.domain, from, to);
      if (!proxy) step(r, r.phase, { waitingProxy: false });
      // Point-in-time recovery: the copy on the target is a new database, so
      // it gets its own archive there (a new archive period with a new base);
      // the old period stays in the bucket, and the original's waiting WAL is
      // uploaded when it is removed (or the removal is refused). Until the new
      // base is there, the original cannot be removed (removeKept):
      // continuity is not given up without a word.
      let pitrNote = '';
      let pitrFailed: string | null = null;
      if (pitrOn) {
        const on = await nodes
          .agentOn<{ base?: { finishedAt?: string } }>(
            to,
            'PUT',
            `/projects/${p.slug}/pitr`,
            { enabled: true },
            60 * 60_000,
          )
          .then(
            (x) => ({ ok: true as const, at: x?.base?.finishedAt ?? null }),
            (e: Error) => ({ ok: false as const, error: e.message }),
          );
        if (on.ok) {
          // On there, with its first base backup: confirmed.
          step(r, r.phase, { waitingPitr: false });
          pitrNote = ` Point-in-time recovery: moments up to the stop on ${label(from)} come from the earlier archive period, moments from ${on.at ?? 'the new base backup'} on from the new one on ${label(to)} (the project was stopped in between).`;
        } else {
          log.error('move', `move ${p.slug}: point-in-time recovery: ${on.error}`);
          pitrFailed = `${proxy ? 'Point-in-time recovery' : 'point-in-time recovery'} could not be turned on on ${label(to)}: ${on.error}. Moments up to the stop on ${label(from)} can still be restored from the earlier archive period; nothing after the move is archived until it is on. Turn it on for the project.`;
        }
      }
      step(r, 'cleanup');
      if (proxy || pitrFailed) {
        // Kept (stopped) in any case; it can be removed once the address is
        // served on the target and PITR runs there (settleMoves, removeKept).
        step(r, 'cleanup', { waitingProxy: !!proxy, waitingPitr: !!pitrFailed });
        const waits = [proxy ? 'the address follows' : '', pitrFailed ? 'point-in-time recovery runs there' : '']
          .filter(Boolean)
          .join(' and ');
        const text = [
          proxy
            ? `Moved ${label(from)} → ${label(to)}, but its address did not follow yet: ${proxy}.`
            : `Moved ${label(from)} → ${label(to)}, but`,
          pitrFailed ?? pitrNote.trim(),
          `The original is kept on ${label(from)}, stopped; it can be removed once ${waits}.`,
        ]
          .filter(Boolean)
          .join(' ');
        setProjectStatus(p.id, 'running', text);
        end(r, 'failed', text);
        return;
      }
      if (pitrNote)
        setProjectStatus(
          p.id,
          'running',
          `Moved ${label(from)} → ${label(to)}. ${(res.report ?? []).join('; ')}.${pitrNote} ${kept}`,
        );
      end(r, 'done', `Moved ${label(from)} → ${label(to)}.${pitrNote} ${kept}`);
    } catch (e) {
      const msg = (e as Error).message;
      if (r.switched) {
        end(r, 'failed', msg);
        return;
      }
      const started = await startAgain(r, `/projects/${p.slug}/actions/start`);
      await dropCreated(r, 'project');
      if (started) setProjectStatus(p.id, 'running', `The move failed; the project stayed where it was: ${msg}`);
      else
        setProjectStatus(
          p.id,
          'error',
          `The move failed and the project did not start again on ${label(from)}: start it there. ${msg}`,
        );
      // Left out of the proxy while it was "restoring" (domains/proxy-sites.ts syncProxy).
      await syncProxy().catch(() => {});
      end(r, 'failed', msg);
    } finally {
      done();
    }
  })();
  return { from: label(from), to: label(to) };
}
