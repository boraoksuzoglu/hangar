// Persistent folders of an app (uploads, a SQLite file…): what a deploy must
// not replace. Each is a Docker volume of its own,
//
//   hangar_app_<slug>_<id of the path>   labels hangar.appfolder, hangar.path
//
// mounted read-write at its path in every container of the app (the app, its
// workers, cron jobs and the release command). The list in force is kept in
//
//   $HANGAR_HOME/apps/<slug>/folders.json
//
// and changes with a deploy. A new volume starts with what the image has at
// that path (Docker does this); what is root's is given to the image's user. A folder that left the list keeps its volume
// until it is deleted by name or the app is deleted: taking a path off the
// list never deletes data.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run, runOk, tail, withLock } from '../lib/exec.ts';
import { AgentError } from '../supabase/projects.ts';
import { appDir, notRestoring, whileRestoring } from './apps.ts';
import { nestedPaths, secretPathProblem } from './secret-files.ts';
import {
  feed,
  listObjects,
  rcloneEnv,
  REMOTE,
  requireConfig,
  spawnLogged,
  stageObject,
  stamp,
  upload,
  uploadPlain,
  withIdentity,
  withStaging,
  type S3,
} from '../backups/backup.ts';
import { setDesired, whileChanging } from '../failover/local.ts';
import { SLUG_RE } from '../lib/patterns.ts';
import { copyVolume, snapshotName } from '../services/services.ts';

export const MAX_FOLDERS = 10;
const HELPER_IMAGE = 'alpine:3';
const HOURS = 3600_000;

const file = (slug: string) => path.join(appDir(slug), 'folders.json');
export const folderId = (p: string) => crypto.createHash('sha256').update(p).digest('hex').slice(0, 16);
export const folderVolume = (slug: string, p: string) => `hangar_app_${slug}_${folderId(p)}`;

/** The list as the core sends it: checked, sorted. */
export function parseFolders(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_FOLDERS)
    throw new AgentError(400, `folders: a list of at most ${MAX_FOLDERS}`);
  for (const p of v) {
    const problem = secretPathProblem(p);
    if (problem) throw new AgentError(400, `folder: ${problem}`);
  }
  const list = [...new Set(v as string[])].sort();
  const nested = nestedPaths(list);
  if (nested) throw new AgentError(400, `folder ${nested[1]} is inside ${nested[0]}`);
  return list;
}

/** The folders in force on this server. */
export async function appFolders(slug: string): Promise<string[]> {
  let text: string;
  try {
    text = await fs.readFile(file(slug), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  // Damaged: an error, never "none" (the app would start without its data).
  return parseFolders(JSON.parse(text).folders);
}

/** A folder that holds the app itself would keep the first version's code for ever. */
export function hidesApp(folder: string, workDir: string): boolean {
  const w = workDir.replace(/\/+$/, '');
  return !!w && (w === folder || w.startsWith(`${folder}/`));
}

const labelsOf = async (volume: string) => {
  const r = await run('docker', ['volume', 'inspect', '--format', '{{json .Labels}}', volume], { timeoutMs: 60_000 });
  return r.code === 0 ? ((JSON.parse(r.stdout) ?? {}) as Record<string, string>) : null;
};

/**
 * Puts a list in force for the version about to start: makes the volumes that
 * are missing, from its image.
 */
export async function useFolders(slug: string, folders: string[], image: string, say: (line: string) => void) {
  if (folders.length) {
    const r = await runOk('docker', ['image', 'inspect', '-f', '{{json .Config}}', image], { timeoutMs: 60_000 });
    const cfg = JSON.parse(r) as { User?: string; WorkingDir?: string };
    const hidden = folders.find((f) => hidesApp(f, cfg.WorkingDir ?? ''));
    if (hidden)
      throw new Error(
        `the persistent folder ${hidden} contains the app itself (${cfg.WorkingDir}); choose a folder inside it, e.g. ${cfg.WorkingDir}/data`,
      );
    for (const f of folders) {
      const volume = folderVolume(slug, f);
      if (await labelsOf(volume)) continue;
      await runOk(
        'docker',
        ['volume', 'create', '--label', `hangar.appfolder=${slug}`, '--label', `hangar.path=${f}`, volume],
        { timeoutMs: 60_000 },
      );
      say(`[hangar] new persistent folder: ${f}`);
      try {
        await prepare(volume, f, image, cfg.User ?? '');
      } catch (e) {
        // Half-prepared, and still empty of the app's data: made again next time.
        await run('docker', ['volume', 'rm', volume], { timeoutMs: 60_000 });
        throw e;
      }
    }
  }
  await writeFolders(slug, folders);
}

/** Puts a list in force (its volumes exist). */
export async function writeFolders(slug: string, folders: string[]) {
  const tmp = `${file(slug)}.tmp-${process.pid}`;
  await fs.writeFile(tmp, JSON.stringify({ folders }) + '\n', { mode: 0o600 });
  await fs.rename(tmp, file(slug));
}

/**
 * The numbers behind an image's USER ("node", "1000", "app:web"): the names are
 * the image's own, from its /etc/passwd and /etc/group. null: root, or unknown.
 */
export function ownerIds(user: string, passwd: string, group: string): string | null {
  const [u, g] = user.split(':');
  const row = (text: string, x: string) =>
    text
      .split('\n')
      .map((l) => l.split(':'))
      .find((f) => f[0] === x || (/^\d+$/.test(x) && f[2] === x));
  const me = u ? row(passwd, u) : undefined;
  const uid = /^\d+$/.test(u) ? u : me?.[2];
  const gid = g ? (/^\d+$/.test(g) ? g : row(group, g)?.[2]) : (me?.[3] ?? '0');
  if (!uid || !gid || !/^\d+$/.test(uid) || !/^\d+$/.test(gid) || Number(uid) === 0) return null;
  return `${uid}:${gid}`;
}

// The first mount copies the image's folder into the volume (`docker create`
// is enough for that). One that is root's there, or that the image does not
// have, is given to the user the app runs as: it is there to be written to.
// Done from outside the image, which may have no shell.
async function prepare(volume: string, folder: string, image: string, user: string) {
  const mount = `type=volume,source=${volume},target=`;
  const id = (
    await runOk('docker', ['create', '--mount', mount + folder, image, 'none'], { timeoutMs: 10 * 60_000 })
  ).trim();
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'hangar-user-'));
  let owner: string | null;
  try {
    const read = async (name: string) => {
      const to = path.join(tmp, name);
      const r = await run('docker', ['cp', '-L', `${id}:/etc/${name}`, to], { timeoutMs: 60_000 });
      return r.code === 0 ? await fs.readFile(to, 'utf8') : '';
    };
    owner = user ? ownerIds(user, await read('passwd'), await read('group')) : null;
  } finally {
    await run('docker', ['rm', id], { timeoutMs: 60_000 });
    await fs.rm(tmp, { recursive: true, force: true });
  }
  if (!owner) return;
  const own = await run(
    'docker',
    [
      'run',
      '--rm',
      '--network',
      'none',
      '--mount',
      `${mount}/v`,
      HELPER_IMAGE,
      'sh',
      '-c',
      '[ "$(stat -c %u /v)" != 0 ] || chown -R "$0" /v',
      owner,
    ],
    { timeoutMs: 10 * 60_000 },
  );
  if (own.code !== 0) throw new Error(`could not prepare the persistent folder ${folder}: ${tail(own.stderr, 2)}`);
}

/** `docker create` arguments. A volume that is gone is an error: an empty one would look like lost data. */
export async function folderMounts(slug: string): Promise<string[]> {
  const args: string[] = [];
  for (const f of await appFolders(slug)) {
    const volume = folderVolume(slug, f);
    if ((await labelsOf(volume))?.['hangar.appfolder'] !== slug)
      throw new AgentError(409, `the persistent folder ${f} is missing on this server; deploy again`);
    args.push('--mount', `type=volume,source=${volume},target=${f}`);
  }
  return args;
}

/** Changes with the list (worker specs). */
export const foldersHash = async (slug: string) => (await appFolders(slug)).join('|');

async function volumesOf(slug: string): Promise<{ volume: string; path: string }[]> {
  const out = await runOk(
    'docker',
    ['volume', 'ls', '--filter', `label=hangar.appfolder=${slug}`, '--format', '{{.Name}}\t{{.Label "hangar.path"}}'],
    { timeoutMs: 60_000 },
  );
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\t'))
    .map(([volume, p]) => ({ volume, path: p }))
    .filter((v) => !secretPathProblem(v.path) && v.volume === folderVolume(slug, v.path))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** Every folder with data here, in force or not, with its size. */
export async function listFolders(slug: string) {
  const used = new Set(await appFolders(slug));
  const vols = await volumesOf(slug);
  if (!vols.length) return { folders: [] };
  const r = await runOk(
    'docker',
    [
      'run',
      '--rm',
      '--network',
      'none',
      ...vols.flatMap((v, i) => ['--mount', `type=volume,source=${v.volume},target=/v/${i},readonly`]),
      HELPER_IMAGE,
      'sh',
      '-c',
      'du -sk /v/*',
    ],
    { timeoutMs: 5 * 60_000 },
  );
  const kb = new Map(r.split('\n').map((l) => [l.split('\t')[1], Number(l.split('\t')[0])]));
  return {
    folders: vols.map((v, i) => ({ path: v.path, bytes: (kb.get(`/v/${i}`) ?? 0) * 1024, used: used.has(v.path) })),
  };
}

/** Deletes the data of a folder that is no longer on the list. */
export async function deleteFolder(slug: string, p: unknown) {
  // Not while a deploy or a restore may be about to use it, nor during its backup.
  return whileRestoring(slug, () =>
    withLock(`folders:${slug}`, async () => {
      const v = (await volumesOf(slug)).find((x) => x.path === p);
      if (!v) throw new AgentError(404, 'no such folder');
      if ((await appFolders(slug)).includes(v.path)) throw new AgentError(409, 'the app uses this folder');
      // Docker refuses while an older container still has it.
      const r = await run('docker', ['volume', 'rm', v.volume], { timeoutMs: 120_000 });
      if (r.code !== 0) throw new AgentError(409, `the folder is still in use: ${tail(r.stderr, 1)}`);
      return { deleted: v.path };
    }),
  );
}

/** The volume of a folder, if it is on this server. */
export async function folderVolumeHere(slug: string, folder: string): Promise<string | null> {
  return (await volumesOf(slug)).find((v) => v.path === folder)?.volume ?? null;
}

/** With the app (its containers are gone already). */
export async function deleteFolders(slug: string) {
  for (const v of await volumesOf(slug))
    await runOk('docker', ['volume', 'rm', '-f', v.volume], { timeoutMs: 10 * 60_000 });
}

// ---------------- backups ----------------
//
//   _apps/<slug>/<YYYY-MM-DD>/<HHMMSS>Z/<id>.tar.age, manifest.json

export const FOLDERS_SOURCE_RE = /^_apps\/([a-z][a-z0-9-]{1,30}[a-z0-9])\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/;
type Manifest = {
  app: string;
  createdAt?: string;
  folders: { path: string; object: string }[];
  objects: Record<string, number>;
};

/** While the app runs: a file written meanwhile may be in the copy half-written. */
export async function backupFolders(slug: string, opts: { all?: boolean } = {}) {
  const { s3, recipient } = requireConfig();
  // Half-replaced data must never become the newest backup.
  notRestoring(slug);
  return withLock(`folders:${slug}`, async () => {
    const list = await appFolders(slug);
    // Also the folders off the list that still have data (before a delete).
    if (opts.all) for (const v of await volumesOf(slug)) if (!list.includes(v.path)) list.push(v.path);
    if (!list.length) return { prefix: null, objects: {} };
    const prefix = `_apps/${slug}/${stamp()}`;
    const started = Date.now();
    const objects: Record<string, number> = {};
    const folders: Manifest['folders'] = [];
    await folderMounts(slug); // every volume is there
    for (const f of list) {
      const object = `${folderId(f)}.tar.age`;
      const p = spawnLogged('docker', [
        'run',
        '--rm',
        '--network',
        'none',
        '--mount',
        `type=volume,source=${folderVolume(slug, f)},target=/v,readonly`,
        HELPER_IMAGE,
        'tar',
        '-C',
        '/v',
        '-cf',
        '-',
        '.',
      ]);
      p.child.stdin!.end();
      objects[object] = await upload(s3, recipient, `${prefix}/${object}`, { stdout: p.child.stdout!, done: p.done });
      folders.push({ path: f, object });
    }
    await uploadPlain(
      s3,
      `${prefix}/manifest.json`,
      JSON.stringify(
        {
          app: slug,
          createdAt: new Date().toISOString(),
          seconds: Math.round((Date.now() - started) / 1000),
          folders,
          objects,
          encryption: { tool: 'age', recipient },
        },
        null,
        2,
      ),
    );
    return { prefix, objects };
  });
}

export async function listFolderBackups(slug: string, s3: S3 = requireConfig().s3) {
  if (!SLUG_RE.test(slug)) throw new AgentError(400, 'invalid slug');
  const listed = (await listObjects(s3, `_apps/${slug}`, ['--max-depth', '3'])) ?? [];
  const groups = new Map<string, { prefix: string; objects: Record<string, number>; modTime: string }>();
  for (const o of listed) {
    const m = /^(\d{4}-\d{2}-\d{2}\/\d{6}Z)\/([^/]+)$/.exec(o.Path);
    if (!m) continue;
    const prefix = `_apps/${slug}/${m[1]}`;
    const g = groups.get(prefix) ?? { prefix, objects: {}, modTime: o.ModTime };
    g.objects[m[2]] = o.Size;
    groups.set(prefix, g);
  }
  return {
    backups: [...groups.values()]
      .map((g) => ({ ...g, complete: 'manifest.json' in g.objects }))
      .sort((a, b) => b.prefix.localeCompare(a.prefix)),
  };
}

export async function folderManifest(source: string): Promise<Manifest> {
  const { s3 } = requireConfig();
  const r = await run('rclone', ['cat', `${REMOTE}:${s3.bucket}/${source}/manifest.json`], {
    timeoutMs: 60_000,
    env: rcloneEnv(s3),
  });
  if (r.code !== 0) throw new AgentError(404, 'backup not found');
  let m: Manifest | null = null;
  try {
    m = JSON.parse(r.stdout) as Manifest;
  } catch {
    // cut off: refused below
  }
  // The bucket is not ours alone: names from it go on command lines.
  if (
    !m ||
    !Array.isArray(m.folders) ||
    !m.folders.length ||
    new Set(m.folders.map((f) => f?.path)).size !== m.folders.length ||
    m.folders.some(
      (f) => secretPathProblem(f?.path) || f.object !== `${folderId(f.path)}.tar.age` || !m?.objects?.[f.object],
    )
  )
    throw new AgentError(400, 'this backup is not complete');
  return m;
}

// Everything of the app that runs, and what of it is to run again: not a job
// that was cut off half-way.
const containersOf = async (slug: string) => {
  const ids = async (...filters: string[]) =>
    (await runOk('docker', ['ps', '-q', ...filters.flatMap((f) => ['--filter', `label=${f}`])], { timeoutMs: 30_000 }))
      .split('\n')
      .filter(Boolean);
  const [app, jobs, once, release] = await Promise.all([
    ids(`hangar.app=${slug}`),
    ids(`hangar.appjob=${slug}`),
    ids(`hangar.appjob=${slug}`, 'hangar.kind=cron'),
    ids(`hangar.appjob=${slug}`, 'hangar.kind=release'),
  ]);
  return { all: [...app, ...jobs], again: [...app, ...jobs.filter((x) => !once.includes(x) && !release.includes(x))] };
};

/**
 * Replaces the data of the app's folders with a backup's. Nothing live is
 * touched until every folder is downloaded, decrypted and readable; the app
 * stops while it is replaced, and a copy of the data goes back if that fails.
 * `folders`: the app's list (a folder only the backup has is left out).
 * On a server without the app yet (disaster recovery) the volumes are made.
 */
export async function restoreFolders(slug: string, input: { source?: unknown; identity?: unknown; folders?: unknown }) {
  appDir(slug);
  const { s3 } = requireConfig();
  const source = String(input.source ?? '');
  if (!FOLDERS_SOURCE_RE.test(source)) throw new AgentError(400, 'invalid backup source');
  const list = parseFolders(input.folders);
  const m = await folderManifest(source);
  const todo = m.folders.filter((f) => list.includes(f.path));
  if (!todo.length) throw new AgentError(400, 'this backup has none of the persistent folders of the app');
  return whileRestoring(slug, () =>
    withIdentity(typeof input.identity === 'string' ? input.identity : '', (idFile) =>
      withStaging(async (stage) =>
        withLock(`folders:${slug}`, async () => {
          for (const f of todo) {
            const tar = path.join(stage, f.object.replace(/\.age$/, ''));
            await stageObject(s3, idFile, `${source}/${f.object}`, tar);
            if ((await run('tar', ['-tf', tar], { timeoutMs: HOURS })).code !== 0)
              throw new AgentError(400, `the backup of ${f.path} is damaged; nothing was changed`);
          }
          // With failover its guard would start the app again at once.
          return whileChanging(slug, async () => {
            const { all, again } = await containersOf(slug);
            const copies: { live: string; copy: string }[] = [];
            const made: string[] = [];
            const drop = async () => {
              for (const c of copies) await run('docker', ['volume', 'rm', '-f', c.copy], { timeoutMs: 120_000 });
            };
            let kept = '';
            let done = false;
            let notStarted = '';
            try {
              if (all.length) await runOk('docker', ['stop', '-t', '20', ...all], { timeoutMs: 300_000 });
              for (const f of todo) {
                const live = folderVolume(slug, f.path);
                if (!(await labelsOf(live))) {
                  await runOk(
                    'docker',
                    [
                      'volume',
                      'create',
                      '--label',
                      `hangar.appfolder=${slug}`,
                      '--label',
                      `hangar.path=${f.path}`,
                      live,
                    ],
                    { timeoutMs: 60_000 },
                  );
                  made.push(live);
                  continue;
                }
                const copy = snapshotName(live);
                await runOk('docker', ['volume', 'create', '--label', `hangar.appprerestore=${slug}`, copy], {
                  timeoutMs: 60_000,
                });
                copies.push({ live, copy });
                await copyVolume(live, copy, false);
              }
              try {
                for (const f of todo)
                  await feed(
                    path.join(stage, f.object.replace(/\.age$/, '')),
                    spawnLogged('docker', [
                      'run',
                      '--rm',
                      '-i',
                      '--network',
                      'none',
                      '--mount',
                      `type=volume,source=${folderVolume(slug, f.path)},target=/hangar-to`,
                      HELPER_IMAGE,
                      'sh',
                      '-c',
                      'find /hangar-to -mindepth 1 -delete && tar -C /hangar-to -xf -',
                    ]),
                    { timeoutMs: 6 * HOURS },
                  );
              } catch (e) {
                try {
                  for (const c of copies) await copyVolume(c.copy, c.live, true);
                } catch (e2) {
                  kept = copies.map((c) => c.copy).join(', ');
                  throw new AgentError(
                    500,
                    `restore failed (${(e as Error).message}) and putting the previous data back failed too (${(e2 as Error).message}); it is kept in the Docker volume(s) ${kept}. The app stays stopped.`,
                  );
                }
                throw new AgentError(500, `restore failed; the previous data was put back: ${(e as Error).message}`);
              }
              done = true;
            } finally {
              // Empty ones would pass for the app's data at the next deploy.
              if (!done) for (const v of made) await run('docker', ['volume', 'rm', '-f', v], { timeoutMs: 60_000 });
              // Neither the old nor the new data is in place: the app must not run on it.
              if (kept) await setDesired(slug, { stopped: true });
              else {
                await drop();
                if (again.length) {
                  const s = await run('docker', ['start', ...again], { timeoutMs: 300_000 });
                  if (s.code !== 0) notStarted = tail(s.stderr, 2);
                }
              }
            }
            if (notStarted)
              throw new AgentError(500, `the folders were restored, but the app did not start: ${notStarted}`);
            return {
              restored: todo.map((f) => f.path),
              left: list.filter((p) => !todo.some((f) => f.path === p)),
            };
          });
        }),
      ),
    ),
  );
}
