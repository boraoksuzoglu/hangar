// Supabase version upgrades for one project.
//
// A project keeps the copy of the official supabase/docker files it was
// created (or last upgraded) with. Upgrading = replacing those files with the
// copy that ships with the installed Hangar (a self-hosted/vX.Y.Z release),
// adding new .env keys, pulling the new images and recreating the containers.
// Data (the Postgres data dir, storage files, the user's edge functions,
// Studio snippets) is never touched.
//
// Going back is only automatic while nothing has run yet (image download or
// config check failed). Once the new containers start, some services migrate
// the database one way (upstream upgrades.json: Storage, Realtime, Logflare);
// switching their images back would break uploads or subscriptions. So a
// failure after that point is reported, the upgrade can be retried, and the
// backup taken before it is the way back. Postgres major version changes are
// refused: those need a dump/restore (restore into a new project).

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { run, tail, withLock } from '../lib/exec.ts';
import { generateSecrets, parseEnv, patchEnv } from './project-env.ts';
import { AgentError, projectDir, status } from './projects.ts';
import { agentConfig } from '../lib/config.ts';

const TEMPLATES = agentConfig().templates;
const UPSTREAM = path.join(TEMPLATES, 'supabase/upstream');
const VERSIONS_FILE = path.resolve(TEMPLATES, '..', 'supabase-versions.yaml');

export type Version = { version: string | null; commit: string; date: string };
type Images = Record<string, string>;

// upstream.version / commit / date from supabase-versions.yaml.
export async function templateVersion(): Promise<Version> {
  const text = await fs.readFile(VERSIONS_FILE, 'utf8');
  const field = (k: string) => new RegExp(`^\\s+${k}:\\s*(\\S+)\\s*$`, 'm').exec(text)?.[1] ?? null;
  const commit = field('commit');
  if (!commit || !/^[0-9a-f]{7,40}$/.test(commit))
    throw new AgentError(500, 'supabase-versions.yaml has no upstream.commit');
  return { version: field('version'), commit, date: field('date') ?? '' };
}

// service -> image, from a compose file (top-level services, 2-space indent).
export function composeImages(text: string): Images {
  const out: Images = {};
  let inServices = false;
  let service = '';
  for (const line of text.split('\n')) {
    if (/^\S/.test(line)) {
      inServices = /^services:\s*$/.test(line);
      service = '';
      continue;
    }
    if (!inServices) continue;
    const s = /^ {2}([A-Za-z0-9_.-]+):\s*$/.exec(line);
    if (s) {
      service = s[1];
      continue;
    }
    const im = /^ {4}image:\s*["']?([^"'\s#]+)["']?/.exec(line);
    if (im && service) out[service] = im[1];
  }
  return out;
}

const pgMajor = (image: string | undefined) => (image ? (/:(\d+)\./.exec(image)?.[1] ?? null) : null);

// Files of the upstream copy that belong to Supabase (replaced on upgrade)
// rather than to the project's data or to the user.
export function isManagedPath(rel: string): boolean {
  if (rel === '.env.example' || rel === 'upgrades.json') return false;
  if (rel.startsWith('volumes/storage/') || rel.startsWith('volumes/snippets/') || rel.startsWith('volumes/db/data/'))
    return false;
  if (rel.startsWith('volumes/functions/') && !rel.startsWith('volumes/functions/main/')) return false;
  return true;
}

// "0.8.10" > "0.8.9"
export function cmpVersion(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++)
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

export type UpgradeNote = { version: string; breaking: boolean; requires: string[]; guide: string | null };

// Upstream's manual-action notes for releases in (from, to]. Unknown `from`:
// every note up to `to`.
export function notesBetween(manifest: Record<string, any>, from: string | null, to: string | null): UpgradeNote[] {
  return Object.entries(manifest)
    .filter(([k]) => /^\d+\.\d+\.\d+$/.test(k))
    .filter(([k]) => (!from || cmpVersion(k, from) > 0) && (!to || cmpVersion(k, to) <= 0))
    .sort(([a], [b]) => cmpVersion(a, b))
    .map(([k, v]) => ({
      version: k,
      breaking: v?.breaking === true,
      requires: Array.isArray(v?.requires) ? v.requires.map(String) : [],
      guide: v?.migration_guide_url ?? null,
    }));
}

async function walk(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p, base)));
    else if (e.isFile()) out.push(path.relative(base, p));
  }
  return out;
}

const managedFiles = async () => (await walk(UPSTREAM)).filter(isManagedPath).sort();

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

async function writeVersionFile(dir: string, v: object) {
  await fs.mkdir(path.join(dir, '.hangar'), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(dir, '.hangar/version.json'), JSON.stringify(v, null, 2) + '\n', { mode: 0o600 });
}

// Files of the shipped copy that differ from (or are missing in) the project.
async function differingFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const rel of await managedFiles()) {
    const [a, b] = await Promise.all([
      fs.readFile(path.join(UPSTREAM, rel)),
      fs.readFile(path.join(dir, rel)).catch(() => null),
    ]);
    if (!b || !a.equals(b)) out.push(rel);
  }
  return out;
}

// Hangar's own compose layer differs from the installed Hangar's.
async function overrideDiffers(dir: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    fs.readFile(OVERRIDE),
    fs.readFile(path.join(dir, 'hangar.override.yml')).catch(() => null),
  ]);
  return !b || !a.equals(b);
}

// The same without comments and blank lines: whether it would change anything.
const layerText = (b: Buffer | null) =>
  (b?.toString() ?? '')
    .split('\n')
    .filter((l) => !/^\s*(#|$)/.test(l))
    .join('\n');
async function overrideChanges(dir: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    fs.readFile(OVERRIDE),
    fs.readFile(path.join(dir, 'hangar.override.yml')).catch(() => null),
  ]);
  return layerText(a) !== layerText(b);
}

// Everything an installed upgrade consists of (upstream files, Hangar's
// layer, the new .env keys) that is not in place yet: empty once complete.
async function notInstalled(dir: string): Promise<string[]> {
  return [
    ...(await differingFiles(dir)),
    ...((await overrideDiffers(dir)) ? ['hangar.override.yml'] : []),
    ...(await envAdditions(dir)).map((e) => `.env ${e.key}`),
  ];
}

// The .env is replaced in one step (temporary file, flushed, renamed): a
// crash leaves the old or the new one, never half of it.
async function writeEnvAtomic(dir: string, text: string) {
  const file = path.join(dir, '.env');
  const tmp = `${file}.hangar-new`;
  const fh = await fs.open(tmp, 'w', 0o600);
  try {
    await fh.writeFile(text);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.chmod(tmp, 0o600);
  await fs.rename(tmp, file);
}

// The project's version. Projects created before versions were recorded
// carry no file: if their files equal the shipped ones they are on the
// shipped version, otherwise the version is unknown (older).
export async function projectVersion(slug: string): Promise<Version | null> {
  const dir = projectDir(slug);
  if (!existsSync(path.join(dir, '.env'))) throw new AgentError(404, `project ${slug} not found`);
  const v = await readJson<Version>(path.join(dir, '.hangar/version.json'));
  if (v?.commit) return { version: v.version ?? null, commit: v.commit, date: v.date };
  if ((await differingFiles(dir)).length === 0) {
    const t = await templateVersion();
    await writeVersionFile(dir, t);
    return t;
  }
  return null;
}

// Record the shipped version for a new project.
export async function stampNewProject(slug: string) {
  await writeVersionFile(projectDir(slug), await templateVersion());
}

export type UpgradePlan = {
  slug: string;
  current: Version | null;
  available: Version;
  upToDate: boolean;
  // Files are already the new version but the containers did not come up
  // (an earlier attempt failed after starting them).
  incomplete: boolean;
  changes: { service: string; from: string | null; to: string | null }[];
  envAdded: string[];
  notes: UpgradeNote[];
  blocked: string | null;
};

async function envAdditions(dir: string): Promise<{ key: string; value: string }[]> {
  const [mine, template] = await Promise.all([
    fs.readFile(path.join(dir, '.env'), 'utf8'),
    fs.readFile(path.join(UPSTREAM, '.env.example'), 'utf8'),
  ]);
  const have = parseEnv(mine);
  const secrets = generateSecrets();
  const out: { key: string; value: string }[] = [];
  for (const [k, v] of parseEnv(template)) if (!have.has(k)) out.push({ key: k, value: k in secrets ? secrets[k] : v });
  return out;
}

export async function upgradePlan(slug: string): Promise<UpgradePlan> {
  const dir = projectDir(slug);
  let [current, available] = await Promise.all([projectVersion(slug), templateVersion()]);
  const differing = await differingFiles(dir);
  const envAdded = (await envAdditions(dir)).map((e) => e.key);
  const incomplete = existsSync(path.join(dir, MARKER));
  const filesCurrent = differing.length === 0 && envAdded.length === 0;
  // Same files under another commit id (e.g. the pin moved to the release
  // tag of identical files): record the shipped version.
  if (filesCurrent && !incomplete && current && current.commit !== available.commit) {
    await writeVersionFile(dir, available);
    current = available;
  }
  // Hangar's own layer can be newer than the project's with the same Supabase
  // release (after a Hangar update): an update too, so new protections and
  // settings reach existing projects.
  const layer = await overrideChanges(dir);
  const upToDate = filesCurrent && !layer && !incomplete && current?.commit === available.commit;

  // Compare images with the version the containers were made from: the
  // snapshot of an incomplete upgrade, else the project's compose file.
  const before = incomplete
    ? path.join(dir, ROLLBACK, 'files/docker-compose.yml')
    : path.join(dir, 'docker-compose.yml');
  const [mine, shipped] = await Promise.all([
    fs.readFile(before, 'utf8').catch(() => ''),
    fs.readFile(path.join(UPSTREAM, 'docker-compose.yml'), 'utf8'),
  ]);
  const a = composeImages(mine);
  const b = composeImages(shipped);
  const changes = [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .sort()
    .filter((s) => a[s] !== b[s])
    .map((s) => ({ service: s, from: a[s] ?? null, to: b[s] ?? null }));

  let blocked: string | null = null;
  const fromPg = pgMajor(a.db);
  const toPg = pgMajor(b.db);
  if (fromPg && toPg && fromPg !== toPg)
    blocked = `Postgres ${fromPg} → ${toPg} is a major version change. Upgrade by restoring a backup into a new project.`;

  const manifest = (await readJson<Record<string, unknown>>(path.join(UPSTREAM, 'upgrades.json'))) ?? {};
  const notes = upToDate ? [] : notesBetween(manifest, current?.version ?? null, available.version);
  return { slug, current, available, upToDate, incomplete, changes, envAdded, notes, blocked };
}

function compose(dir: string, args: string[], timeoutMs: number) {
  return run('docker', ['compose', ...args], { cwd: dir, timeoutMs });
}

async function composeOk(dir: string, args: string[], timeoutMs = 600_000) {
  const r = await compose(dir, args, timeoutMs);
  if (r.code !== 0) throw new AgentError(500, `docker compose ${args.join(' ')} failed: ${tail(r.stderr || r.stdout)}`);
  return r.stdout;
}

// The gateway answers and auth/rest/storage respond with the anon key.
export async function smokeCheck(slug: string) {
  const dir = projectDir(slug);
  const env = parseEnv(await fs.readFile(path.join(dir, '.env'), 'utf8'));
  const port = env.get('HANGAR_GW_PORT');
  const key = env.get('ANON_KEY') ?? '';
  // Only the components this project runs.
  const on = (env.get('COMPOSE_PROFILES') ?? '').split(',');
  const checks = (
    [
      ['auth', `/auth/v1/health`],
      ['rest', `/rest/v1/`],
      ['storage', `/storage/v1/bucket`],
    ] as [string, string][]
  ).filter(([name]) => env.get('HANGAR_FEATURES') !== '2' || on.includes(name));
  const errors: string[] = [];
  for (const [name, p] of checks) {
    let ok = false;
    let last = '';
    for (let i = 0; i < 20 && !ok; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}${p}`, {
          headers: { apikey: key, authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(5000),
        });
        ok = r.status < 500;
        last = `HTTP ${r.status}`;
      } catch (e) {
        last = (e as Error).message;
      }
      if (!ok) await new Promise((r) => setTimeout(r, 3000));
    }
    if (!ok) errors.push(`${name}: ${last}`);
  }
  if (errors.length) throw new AgentError(500, `health check failed: ${errors.join(', ')}`);
}

const OVERRIDE = path.join(TEMPLATES, 'supabase/hangar.override.yml');
const ROLLBACK = '.hangar/previous';
// Present from the moment new files are installed until the new version runs.
const MARKER = '.hangar/upgrading';

// Keep every file the upgrade replaces (and the .env + version) for manual
// recovery and to undo a failed download/config check. One slot: the latest
// upgrade.
async function snapshot(dir: string, files: string[]) {
  const rb = path.join(dir, ROLLBACK);
  await fs.rm(rb, { recursive: true, force: true });
  await fs.mkdir(rb, { recursive: true, mode: 0o700 });
  const added: string[] = [];
  const saved: string[] = [];
  for (const rel of files) {
    const src = path.join(dir, rel);
    if (!existsSync(src)) {
      added.push(rel);
      continue;
    }
    const dest = path.join(rb, 'files', rel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(src, dest);
    saved.push(rel);
  }
  await fs.copyFile(path.join(dir, '.env'), path.join(rb, '.env'));
  await fs.chmod(path.join(rb, '.env'), 0o600);
  const v = await fs.readFile(path.join(dir, '.hangar/version.json'), 'utf8').catch(() => null);
  if (v) await fs.writeFile(path.join(rb, 'version.json'), v, { mode: 0o600 });
  await fs.writeFile(path.join(rb, 'files.json'), JSON.stringify({ saved, added, at: new Date().toISOString() }), {
    mode: 0o600,
  });
}

async function restoreSnapshot(dir: string) {
  const rb = path.join(dir, ROLLBACK);
  const { saved, added } = JSON.parse(await fs.readFile(path.join(rb, 'files.json'), 'utf8')) as {
    saved: string[];
    added: string[];
  };
  for (const rel of saved) await fs.copyFile(path.join(rb, 'files', rel), path.join(dir, rel));
  for (const rel of added) await fs.rm(path.join(dir, rel), { force: true });
  await writeEnvAtomic(dir, await fs.readFile(path.join(rb, '.env'), 'utf8'));
  const v = await fs.readFile(path.join(rb, 'version.json'), 'utf8').catch(() => null);
  if (v) await fs.writeFile(path.join(dir, '.hangar/version.json'), v, { mode: 0o600 });
  else await fs.rm(path.join(dir, '.hangar/version.json'), { force: true });
  await fs.rm(rb, { recursive: true, force: true });
}

// Each file is copied next to its place and renamed over it: a crash leaves
// a file either old or new, never half written.
async function copyAtomic(src: string, dest: string) {
  const tmp = `${dest}.hangar-new`;
  await fs.copyFile(src, tmp);
  const st = await fs.stat(src);
  await fs.chmod(tmp, st.mode & 0o111 ? 0o755 : 0o644);
  await fs.rename(tmp, dest);
}

async function installShipped(dir: string, files: string[]) {
  for (const rel of files) {
    const dest = path.join(dir, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o755 });
    await copyAtomic(path.join(UPSTREAM, rel), dest);
  }
  await copyAtomic(OVERRIDE, path.join(dir, 'hangar.override.yml'));
  const add = await envAdditions(dir);
  if (add.length) {
    const text = await fs.readFile(path.join(dir, '.env'), 'utf8');
    await writeEnvAtomic(dir, patchEnv(text, Object.fromEntries(add.map((e) => [e.key, e.value]))));
  }
}

/**
 * Puts the shipped release's files in place. A fresh upgrade keeps a copy of
 * the old ones first (the snapshot), then sets the marker, then installs. A
 * retry (the marker is there) keeps that snapshot, which still holds the
 * files from before the first attempt, and installs again whatever still
 * differs from the shipped release: an attempt cut off half-way through the
 * copy left some files old, and those must not run under the new version.
 * Hangar's layer (hangar.override.yml) and the new .env keys are part of it:
 * an attempt cut off after the last upstream file but before those is
 * completed too. The result is checked as a whole (every upstream file, the
 * layer, the keys); anything not in place is an error and nothing starts.
 */
export async function installFiles(dir: string, fresh: boolean): Promise<string[]> {
  const report: string[] = [];
  const files = await differingFiles(dir);
  const override = await overrideDiffers(dir);
  const envAdded = (await envAdditions(dir)).map((e) => e.key);
  if (fresh) {
    await snapshot(dir, [...files, 'hangar.override.yml']);
    await fs.writeFile(path.join(dir, MARKER), JSON.stringify(await templateVersion()), { mode: 0o600 });
  }
  if (fresh || files.length || override || envAdded.length) await installShipped(dir, files);
  const left = await notInstalled(dir);
  if (left.length)
    throw new AgentError(
      500,
      `NOT_STARTED: ${left.length} part(s) of the Supabase release could not be put in place: ${left.slice(0, 5).join(', ')}`,
    );
  if (fresh) report.push(`${files.length} Supabase files replaced`);
  else if (files.length) report.push(`${files.length} Supabase files from the interrupted attempt replaced again`);
  else if (override) report.push("Hangar's compose layer from the interrupted attempt replaced again");
  if (envAdded.length) report.push(`new settings: ${envAdded.join(', ')}`);
  return report;
}

const studioRunning = async (slug: string) =>
  (await status(slug)).services.some((s) => s.service === 'studio' && s.state === 'running');

export async function upgradeProject(slug: string) {
  const plan = await upgradePlan(slug);
  if (plan.blocked) throw new AgentError(409, plan.blocked);
  if (plan.upToDate) return { ...plan, report: ['already up to date'] };
  const dir = projectDir(slug);
  return withLock(slug, async () => {
    const report: string[] = [];
    const fresh = !plan.incomplete;
    // Whether Studio runs is read through Compose, i.e. from the project's
    // files. A fresh upgrade reads it before anything changes; a retry
    // repairs the files of the interrupted attempt first (installFiles), as
    // Compose may not even read a half-installed mix of old and new files.
    let studio = fresh ? await studioRunning(slug) : false;
    try {
      report.push(...(await installFiles(dir, fresh)));
      if (!fresh) studio = await studioRunning(slug);
    } catch (e) {
      // Nothing has run on the new files yet: a fresh attempt puts the old ones back.
      if (fresh && existsSync(path.join(dir, MARKER))) {
        await restoreSnapshot(dir);
        await fs.rm(path.join(dir, MARKER), { force: true });
      }
      throw e instanceof AgentError ? e : new AgentError(500, `NOT_STARTED: ${(e as Error).message}`);
    }

    // Download and check the config first: the old containers keep running.
    try {
      await composeOk(dir, ['config', '--quiet'], 60_000);
      await composeOk(dir, ['pull', '--quiet'], 30 * 60_000);
      await composeOk(dir, ['--profile', 'studio', 'pull', '--quiet', 'studio'], 30 * 60_000);
    } catch (e) {
      if (fresh) {
        await restoreSnapshot(dir);
        await fs.rm(path.join(dir, MARKER), { force: true });
      }
      throw new AgentError(500, `NOT_STARTED: ${(e as Error).message}`);
    }
    report.push(`images: ${plan.changes.map((c) => `${c.service} ${c.to ?? 'removed'}`).join(', ') || 'unchanged'}`);

    try {
      await composeOk(dir, ['up', '-d', '--wait', '--wait-timeout', '300']);
      if (studio) await composeOk(dir, ['--profile', 'studio', 'up', '-d', 'studio']);
      await smokeCheck(slug);
    } catch (e) {
      const st = await status(slug).catch(() => null);
      const bad =
        st?.services
          .filter((s) => s.service !== 'studio' && (s.state !== 'running' || (s.health && s.health !== 'healthy')))
          .map((s) => `${s.service}: ${s.status}`) ?? [];
      throw new AgentError(500, `STARTED: ${(e as Error).message}${bad.length ? ` [${bad.join('; ')}]` : ''}`);
    }
    await writeVersionFile(dir, { ...plan.available, previous: plan.current, upgradedAt: new Date().toISOString() });
    await fs.rm(path.join(dir, MARKER), { force: true });
    return { ...(await upgradePlan(slug)), report };
  });
}
