// Old log lines are deleted once a day when a time limit is set (Settings →
// System): the container logs of everything Hangar runs here, which Docker
// itself limits only by size, and, per project, Auth's event log in the
// database (HANGAR_AUTH_LOG_DAYS in the project's .env). Containers that are
// not Hangar's are never touched. Request logs of the proxy need nothing:
// stats.ts empties them every minute.

import fs from 'node:fs/promises';
import path from 'node:path';
import { run, tail } from '../lib/exec.ts';
import { log } from '../lib/log.ts';
import { parseEnv } from '../supabase/project-env.ts';
import { AgentError, ownProjects, projectDir } from '../supabase/projects.ts';
import { hangarImage } from './maintenance.ts';

export const MAX_DAYS = 3650;
const DAY = 24 * 3600_000;

/** Is this one of Hangar's containers? From the labels `docker ps` shows. */
export const isOurs = (l: { project: string; app: string; service: string }) =>
  !!l.app || !!l.service || l.project === 'hangar' || l.project.startsWith('hangar-');

type Result = {
  containers: number;
  lines: number;
  bytes: number;
  /** Containers whose logs are not files of Docker's json-file driver. */
  otherDriver: number;
  authEvents: number;
  /** What could not be done, in English. */
  problems: string[];
  at: string;
};

async function containerLogs(days: number, out: Result) {
  const ps = await run(
    'docker',
    [
      'ps',
      '-a',
      '--no-trunc',
      '--format',
      '{{.ID}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "hangar.app"}}\t{{.Label "hangar.service"}}',
    ],
    { timeoutMs: 60_000 },
  );
  if (ps.code !== 0) throw new AgentError(500, `docker ps: ${tail(ps.stderr)}`);
  const ids = ps.stdout
    .split('\n')
    .map((l) => l.split('\t'))
    .filter(([id, project = '', app = '', service = '']) => id && isOurs({ project, app, service }))
    .map(([id]) => id);
  const dirs: string[] = [];
  for (const id of ids) {
    const r = await run('docker', ['inspect', '--format', '{{.HostConfig.LogConfig.Type}}\t{{.LogPath}}', id], {
      timeoutMs: 30_000,
    });
    if (r.code !== 0) continue; // gone meanwhile
    const [driver, file] = r.stdout.trim().split('\t');
    if (driver === 'json-file' && file?.endsWith(`/${id}/${id}-json.log`)) dirs.push(path.posix.dirname(file));
    else if (driver !== 'none') out.otherDriver++;
  }
  if (!dirs.length) return;
  const cutoff = new Date(Date.now() - days * DAY).toISOString();
  const r = await run(
    'docker',
    [
      'run',
      '--rm',
      '--network',
      'none',
      '--read-only',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--security-opt',
      'label=disable',
      '--log-driver',
      'none',
      '--user',
      '0:0',
      ...dirs.flatMap((d) => ['-v', `${d}:/logs/${path.posix.basename(d)}`]),
      '--entrypoint',
      'node',
      await hangarImage(),
      'apps/agent/src/system/log-trim.ts',
      cutoff,
      '/logs',
    ],
    { timeoutMs: 30 * 60_000 },
  );
  if (r.code !== 0) throw new AgentError(500, `log clean-up: ${tail(r.stderr)}`);
  const done = JSON.parse(r.stdout) as { lines: number; bytes: number };
  out.containers = dirs.length;
  out.lines = done.lines;
  out.bytes = done.bytes;
}

/** HANGAR_AUTH_LOG_DAYS of a project; 0: keep everything. */
export function authLogDays(env: Map<string, string>): number {
  const v = env.get('HANGAR_AUTH_LOG_DAYS') ?? '';
  return /^[1-9]\d{0,3}$/.test(v) ? Math.min(Number(v), MAX_DAYS) : 0;
}

// In parts, so a table that was never cleaned does not hold one long lock.
const deleteEvents = (days: number) =>
  `with old as (select ctid from auth.audit_log_entries where created_at < now() - interval '${days} days' limit 20000), gone as (delete from auth.audit_log_entries where ctid = any (array(select ctid from old)) returning 1) select count(*) from gone`;

async function authEvents(out: Result) {
  for (const slug of await ownProjects()) {
    try {
      const days = authLogDays(parseEnv(await fs.readFile(path.join(projectDir(slug), '.env'), 'utf8')));
      if (!days) continue;
      const db = (...args: string[]) =>
        run('docker', ['compose', ...args], { cwd: projectDir(slug), timeoutMs: 10 * 60_000 });
      // A stopped project is done once it runs again.
      if (!(await db('ps', '--status', 'running', '--quiet', 'db')).stdout.trim()) continue;
      for (let n = 1; n > 0; out.authEvents += n) {
        const r = await db(
          ...['exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-XqtA'],
          ...['-v', 'ON_ERROR_STOP=1', '-c', deleteEvents(days)],
        );
        if (r.code !== 0) throw new Error(tail(r.stderr, 2));
        n = Number(r.stdout.trim()) || 0;
      }
    } catch (e) {
      out.problems.push(`Auth event log of ${slug}: ${(e as Error).message.slice(0, 200)}`);
    }
  }
}

/** Deletes log lines older than `days` (0: container logs are kept), and each project's old Auth events. */
export async function cleanLogs(input: { days?: unknown }): Promise<Result> {
  const days = input.days ?? 0;
  if (!Number.isInteger(days) || (days as number) < 0 || (days as number) > MAX_DAYS)
    throw new AgentError(400, `days: 0 to ${MAX_DAYS}`);
  const out: Result = {
    containers: 0,
    lines: 0,
    bytes: 0,
    otherDriver: 0,
    authEvents: 0,
    problems: [],
    at: new Date().toISOString(),
  };
  if (days)
    await containerLogs(days as number, out).catch((e) =>
      out.problems.push(`Container logs: ${(e as Error).message.slice(0, 300)}`),
    );
  await authEvents(out);
  for (const p of out.problems) log.error('log-retention', p);
  return out;
}
