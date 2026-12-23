// Backups of a service.

import { withLock } from '../lib/exec.ts';
import { AgentError } from '../supabase/projects.ts';
import { listObjects, requireConfig, spawnLogged, stamp, upload, uploadPlain, type S3 } from '../backups/backup.ts';
import { serviceKey, whileChanging } from '../failover/local.ts';
import { type Step } from './templates.ts';
import {
  readEnv,
  readManifest,
  serviceDir,
  composeOk,
  fill,
  liveTar,
  volumeName,
  HELPER_IMAGE,
  SERVICE_SLUG_RE,
} from './common.ts';

// ---------------- backups ----------------

// Run in the MariaDB container, as root (views and procedures of any user).
// One consistent snapshot of the tables without locking them. The password
// goes by variable, not on the command line; pipefail: a failed dump is not
// hidden by gzip.
const MARIADB_DUMP = `set -o pipefail
export MYSQL_PWD="$MARIADB_ROOT_PASSWORD"
mariadb-dump --user=root --single-transaction --quick --routines --triggers --events --hex-blob --dump-history --max-allowed-packet=1G "$MARIADB_DATABASE" | gzip`;

/**
 * A frozen backup (the last one before a move): the compose services that
 * write to the data but are not read by a backup step (a web app such as
 * Umami) stop first, so nothing is written after the snapshot. The
 * databases the steps read from keep running for the dump.
 */
export function freezeStops(services: string[], steps: Step[]): string[] {
  const read = new Set(steps.flatMap((st) => ('service' in st ? [st.service] : [])));
  return services.filter((x) => x && !read.has(x));
}

// freeze: a move's last backup (freezeStops). Nothing it stops is started
// again; the move stops the rest of the service right after, or starts it
// all again when it gives up.
export async function backupService(slug: string, opts: { freeze?: boolean } = {}) {
  const { s3, recipient } = requireConfig();
  const [env, m] = await Promise.all([readEnv(slug), readManifest(slug)]);
  return withLock(`svc:${slug}`, async () => {
    const prefix = `_services/${slug}/${stamp()}`;
    const started = Date.now();
    const objects: Record<string, number> = {};
    const dir = serviceDir(slug);
    if (opts.freeze) {
      const all = (await composeOk(slug, ['config', '--services'], 60_000)).split('\n').map((x) => x.trim());
      const stop = freezeStops(all, m.backup);
      if (stop.length) await composeOk(slug, ['stop', ...stop], 300_000);
    }
    const running = (await composeOk(slug, ['ps', '--status', 'running', '--services'], 60_000)).split('\n');
    // Also the ones that keep restarting: everything a "stop" would change.
    const up = (await composeOk(slug, ['ps', '--services'], 60_000)).split('\n');
    for (const step of m.backup) {
      const key = `${prefix}/${step.file}.age`;
      if (step.type === 'pg_dump') {
        const p = spawnLogged(
          'docker',
          [
            'compose',
            'exec',
            '-T',
            step.service,
            'pg_dump',
            '-U',
            fill(step.user, env),
            '-d',
            fill(step.db, env),
            '-Fc',
          ],
          { cwd: dir },
        );
        p.child.stdin!.end();
        objects[`${step.file}.age`] = await upload(s3, recipient, key, { stdout: p.child.stdout!, done: p.done });
      } else if (step.type === 'mongodump') {
        const p = spawnLogged(
          'docker',
          [
            'compose',
            'exec',
            '-T',
            step.service,
            'mongodump',
            '--quiet',
            '--username',
            fill(step.user, env),
            '--password',
            fill(step.password, env),
            '--authenticationDatabase',
            'admin',
            '--archive',
            '--gzip',
          ],
          { cwd: dir },
        );
        p.child.stdin!.end();
        objects[`${step.file}.age`] = await upload(s3, recipient, key, { stdout: p.child.stdout!, done: p.done });
      } else if (step.type === 'mariadb_dump') {
        const p = spawnLogged('docker', ['compose', 'exec', '-T', step.service, 'bash', '-c', MARIADB_DUMP], {
          cwd: dir,
        });
        p.child.stdin!.end();
        objects[`${step.file}.age`] = await upload(s3, recipient, key, { stdout: p.child.stdout!, done: p.done });
      } else if (step.type === 'redis') {
        const p = spawnLogged(
          'docker',
          [
            'compose',
            'exec',
            '-T',
            step.service,
            'sh',
            '-c',
            'redis-cli --rdb /tmp/hangar-backup.rdb >/dev/null && cat /tmp/hangar-backup.rdb && rm -f /tmp/hangar-backup.rdb',
          ],
          { cwd: dir },
        );
        p.child.stdin!.end();
        objects[`${step.file}.age`] = await upload(s3, recipient, key, { stdout: p.child.stdout!, done: p.done });
      } else if (step.type === 'volume' && step.live && running.includes(step.live.service) && !opts.freeze) {
        const p = spawnLogged('docker', ['compose', 'exec', '-T', step.live.service, 'sh', '-c', liveTar(step.live)], {
          cwd: dir,
        });
        p.child.stdin!.end();
        objects[`${step.file}.age`] = await upload(s3, recipient, key, { stdout: p.child.stdout!, done: p.done });
      } else if (step.type === 'volume') {
        // A consistent copy: the services that write to it are stopped, and
        // only those started again (a stopped service stays stopped).
        const stop = (step.stop ?? []).filter((x) => up.includes(x));
        // The guard would start a protected one again at once.
        await whileChanging(serviceKey(slug), async () => {
          if (stop.length) await composeOk(slug, ['stop', ...stop], 300_000);
          try {
            const p = spawnLogged('docker', [
              'run',
              '--rm',
              '-v',
              `${volumeName(slug, step.volume)}:/v:ro`,
              HELPER_IMAGE,
              'tar',
              '-C',
              '/v',
              '-cf',
              '-',
              '.',
            ]);
            p.child.stdin!.end();
            objects[`${step.file}.age`] = await upload(s3, recipient, key, { stdout: p.child.stdout!, done: p.done });
          } finally {
            if (stop.length && !opts.freeze)
              await composeOk(slug, ['up', '-d', '--wait', '--wait-timeout', '600', ...stop], 15 * 60_000);
          }
        });
      }
    }
    const manifest = {
      service: slug,
      template: m.id,
      createdAt: new Date().toISOString(),
      seconds: Math.round((Date.now() - started) / 1000),
      objects,
      encryption: { tool: 'age', recipient },
    };
    await uploadPlain(s3, `${prefix}/manifest.json`, JSON.stringify(manifest, null, 2));
    return { prefix, objects };
  });
}

export async function listServiceBackups(slug: string, s3: S3 = requireConfig().s3) {
  if (!SERVICE_SLUG_RE.test(slug)) throw new AgentError(400, 'invalid slug');
  const listed = await listObjects(s3, `_services/${slug}`, ['--max-depth', '3']);
  if (!listed) return { backups: [] };
  const groups = new Map<string, { prefix: string; objects: Record<string, number>; modTime: string }>();
  for (const o of listed) {
    const mm = /^(\d{4}-\d{2}-\d{2}\/\d{6}Z)\/([^/]+)$/.exec(o.Path);
    if (!mm) continue;
    const prefix = `_services/${slug}/${mm[1]}`;
    const g = groups.get(prefix) ?? { prefix, objects: {}, modTime: o.ModTime };
    g.objects[mm[2]] = o.Size;
    groups.set(prefix, g);
  }
  return {
    backups: [...groups.values()]
      .map((g) => ({ ...g, complete: 'manifest.json' in g.objects }))
      .sort((a, b) => b.prefix.localeCompare(a.prefix)),
  };
}
