// Maintenance: disk clean-up and Hangar updating itself from its Git repo.
//
// Clean-up only removes what Hangar owns or what nothing can use:
//   - dangling (untagged) image layers older than a day,
//   - Supabase / one-click service images no container uses and the shipped
//     templates no longer name (older versions after an upgrade). Shared,
//     general images (postgres, redis, mongo, clickhouse, node, caddy) are
//     never removed: other systems on the server may need them.
//   - BuildKit cache: Hangar's builder above 3 GB, the default builder's
//     entries unused for 14 days,
//   - old app build logs (the newest 30 per app stay).
//
// Update: the Hangar source ($HANGAR_SRC, a Git checkout) is fast-forwarded
// to origin/<branch> (update channel "main") or to a release tag vX.Y.Z
// (channel "stable": the core picks the tag), then a short-lived container
// runs `./hangar update` (rebuild + restart). It has to be a separate
// container: the update replaces this one.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { run, tail } from '../lib/exec.ts';
import { AgentError, HANGAR_HOME } from '../supabase/projects.ts';
import { stopBuilder } from '../apps/apps.ts';
import { agentConfig } from '../lib/config.ts';

const TEMPLATES = agentConfig().templates;
const SRC = agentConfig().src;
const BRANCH = agentConfig().updateBranch;

// ---------------- disk ----------------

const UNITS: Record<string, number> = {
  B: 1,
  KB: 1e3,
  MB: 1e6,
  GB: 1e9,
  TB: 1e12,
  KIB: 1024,
  MIB: 1024 ** 2,
  GIB: 1024 ** 3,
  TIB: 1024 ** 4,
};
export function parseSize(s: string): number {
  const m = /([\d.]+)\s*([KMGT]?i?B)/i.exec(s ?? '');
  return m ? Math.round(parseFloat(m[1]) * (UNITS[m[2].toUpperCase()] ?? 1)) : 0;
}

export async function diskUsage() {
  const r = await run('docker', ['system', 'df', '--format', '{{json .}}'], { timeoutMs: 120_000 });
  if (r.code !== 0) throw new AgentError(500, `docker system df: ${tail(r.stderr)}`);
  const rows = r.stdout
    .split('\n')
    .filter(Boolean)
    .map(
      (l) => JSON.parse(l) as { Type: string; TotalCount: string; Active: string; Size: string; Reclaimable: string },
    )
    .map((x) => ({
      type: x.Type,
      total: Number(x.TotalCount),
      active: Number(x.Active),
      bytes: parseSize(x.Size),
      reclaimable: parseSize(x.Reclaimable),
    }));
  const st = await fs.statfs(HANGAR_HOME).catch(() => null);
  return { docker: rows, disk: st ? { total: st.blocks * st.bsize, free: st.bavail * st.bsize } : null };
}

// Repositories whose images only Hangar uses.
const OWNED = [
  /^supabase\//,
  /^postgrest\/postgrest$/,
  /^envoyproxy\/envoy$/,
  /^kong(\/kong)?$/,
  /^darthsim\/imgproxy$/,
  /^ghcr\.io\/imgproxy\/imgproxy$/,
  /^timberio\/vector$/,
  /^louislam\/uptime-kuma$/,
  /^ghcr\.io\/umami-software\/umami$/,
  /^ghcr\.io\/plausible\/community-edition$/,
];

async function shippedImages(): Promise<Set<string>> {
  const out = new Set<string>();
  const files = [
    path.join(TEMPLATES, 'supabase/upstream/docker-compose.yml'),
    path.join(TEMPLATES, 'supabase/upstream/docker-compose.logs.yml'),
  ];
  for (const d of await fs.readdir(path.join(TEMPLATES, 'services')).catch(() => []))
    files.push(path.join(TEMPLATES, 'services', d, 'compose.yml'));
  for (const f of files) {
    const text = await fs.readFile(f, 'utf8').catch(() => '');
    for (const m of text.matchAll(/^\s+image:\s*["']?([^"'\s#]+)/gm)) out.add(m[1]);
  }
  return out;
}

export function reclaimed(text: string) {
  return parseSize(/Total reclaimed space:\s*(\S+)/i.exec(text)?.[1] ?? '0B');
}

export async function cleanup() {
  const report: { step: string; freed: number; detail: string }[] = [];

  // 1. Dangling layers.
  const dangling = await run('docker', ['image', 'prune', '-f', '--filter', 'until=24h'], { timeoutMs: 600_000 });
  report.push({
    step: 'dangling-images',
    freed: reclaimed(dangling.stdout),
    detail: dangling.code === 0 ? '' : tail(dangling.stderr),
  });

  // 2. Older Supabase / service images nothing uses.
  const [imgs, used, shipped] = await Promise.all([
    run('docker', ['image', 'ls', '--format', '{{.Repository}}\t{{.Tag}}\t{{.ID}}\t{{.Size}}'], { timeoutMs: 60_000 }),
    run('docker', ['ps', '-a', '--format', '{{.Image}}'], { timeoutMs: 60_000 }),
    shippedImages(),
  ]);
  const inUse = new Set(used.stdout.split('\n').filter(Boolean));
  const usedIds = new Set<string>();
  for (const ref of inUse) {
    const id = await run('docker', ['image', 'inspect', '-f', '{{.Id}}', ref], { timeoutMs: 30_000 });
    if (id.code === 0)
      usedIds.add(
        id.stdout
          .trim()
          .replace(/^sha256:/, '')
          .slice(0, 12),
      );
  }
  let freedImages = 0;
  const removed: string[] = [];
  for (const line of imgs.stdout.split('\n')) {
    const [repo, tag, id, size] = line.split('\t');
    if (!repo || !tag || tag === '<none>') continue;
    const ref = `${repo}:${tag}`;
    if (!OWNED.some((re) => re.test(repo))) continue;
    if (shipped.has(ref) || inUse.has(ref) || usedIds.has(id.slice(0, 12))) continue;
    const r = await run('docker', ['image', 'rm', ref], { timeoutMs: 120_000 });
    if (r.code === 0) {
      removed.push(ref);
      freedImages += parseSize(size);
    }
  }
  report.push({ step: 'old-images', freed: freedImages, detail: removed.join(', ') });

  // 3. Build caches.
  // Hangar's builder is stopped between builds; start it for the prune.
  const builder = await run('docker', ['buildx', 'inspect', '--bootstrap', 'hangar-builder'], { timeoutMs: 180_000 });
  if (builder.code === 0) {
    const r = await run('docker', ['buildx', 'prune', '--builder', 'hangar-builder', '-f', '--keep-storage', '3gb'], {
      timeoutMs: 600_000,
    });
    report.push({ step: 'app-build-cache', freed: reclaimed(r.stdout), detail: r.code === 0 ? '' : tail(r.stderr) });
    await stopBuilder().catch(() => {});
  }
  const def = await run('docker', ['builder', 'prune', '-f', '--filter', 'until=336h'], { timeoutMs: 600_000 });
  report.push({ step: 'build-cache', freed: reclaimed(def.stdout), detail: def.code === 0 ? '' : tail(def.stderr) });

  // 4. Old build logs.
  let logs = 0;
  const appsDir = path.join(HANGAR_HOME, 'apps');
  for (const app of await fs.readdir(appsDir).catch(() => [])) {
    const dir = path.join(appsDir, app, 'builds');
    const files = (await fs.readdir(dir).catch(() => []))
      .filter((f) => /^\d+\.log$/.test(f))
      .sort((a, b) => parseInt(b) - parseInt(a));
    for (const f of files.slice(30)) {
      const st = await fs.stat(path.join(dir, f)).catch(() => null);
      await fs.rm(path.join(dir, f), { force: true });
      logs += st?.size ?? 0;
    }
  }
  report.push({ step: 'build-logs', freed: logs, detail: '' });

  return { freed: report.reduce((a, r) => a + r.freed, 0), report, at: new Date().toISOString() };
}

// ---------------- self-update ----------------

async function git(args: string[], token?: string, timeoutMs = 120_000) {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  let askpass: string | null = null;
  if (token) {
    askpass = path.join(os.tmpdir(), `hangar-askpass-${process.pid}-${Date.now()}.sh`);
    await fs.writeFile(
      askpass,
      '#!/bin/sh\ncase "$1" in Username*) echo x-access-token ;; *) echo "$HANGAR_GIT_TOKEN" ;; esac\n',
      { mode: 0o700 },
    );
    Object.assign(env, { GIT_ASKPASS: askpass, HANGAR_GIT_TOKEN: token });
  }
  try {
    return await run('git', ['-c', `safe.directory=${SRC}`, '-C', SRC, ...args], { env, timeoutMs });
  } finally {
    if (askpass) await fs.rm(askpass, { force: true });
  }
}

const isRepo = () => existsSync(path.join(SRC, '.git'));

/** The Hangar version of a source tree (its VERSION file). */
export async function sourceVersion(dir = SRC): Promise<string | null> {
  const v = (await fs.readFile(path.join(dir, 'VERSION'), 'utf8').catch(() => '')).trim();
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v) ? v : null;
}

export async function versionInfo() {
  if (!isRepo()) {
    // A joined server: its source came from the panel, with the commit beside it.
    const commit = (await fs.readFile(path.join(SRC, '.hangar-commit'), 'utf8').catch(() => '')).trim() || undefined;
    return { git: false as const, src: SRC, commit, version: await sourceVersion() };
  }
  const [head, remote] = await Promise.all([
    git(['log', '-1', '--format=%H%x09%cI%x09%s']),
    git(['remote', 'get-url', 'origin']),
  ]);
  const [commit, date, subject] = head.stdout.trim().split('\t');
  const url = remote.stdout.trim();
  const gh = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url);
  return {
    git: true as const,
    src: SRC,
    branch: BRANCH,
    commit,
    date,
    subject,
    version: await sourceVersion(),
    remote: url.replace(/\/\/[^@/]+@/, '//'),
    githubRepo: gh?.[1] ?? null,
  };
}

const TAG = /^v\d+\.\d+\.\d+$/;

// git's words for a repository it may not read, and for one it cannot reach.
const NO_ACCESS =
  /could not read (Username|Password)|repository\b.*\bnot found|Authentication failed|Invalid username or (password|token)|Password authentication is not supported|returned error: 40[134]/i;
const UNREACHABLE = /Could not resolve host|Failed to connect|Connection (timed out|refused)|Operation timed out/i;

/**
 * A failed `git fetch` as an error the panel can explain: a repository git
 * may not read (private without the GitHub App, or gone) or a remote it
 * cannot reach; anything else keeps git's own words.
 */
export function fetchError(stderr: string): AgentError {
  const msg = `git fetch failed: ${tail(stderr)}`;
  if (NO_ACCESS.test(stderr)) return new AgentError(502, msg, 'UPDATE_GITHUB_REPO_NOT_FOUND');
  if (UNREACHABLE.test(stderr)) return new AgentError(502, msg, 'UPDATE_REMOTE_UNREACHABLE');
  return new AgentError(502, msg);
}

/**
 * What an update would bring: commits between HEAD and the target (the
 * branch on GitHub, or a release tag), the target's VERSION, and whether
 * the checkout can be fast-forwarded (no local changes or commits).
 */
export async function checkUpdates(input: { token?: string; tag?: string }) {
  if (!isRepo()) throw new AgentError(409, `${SRC} is not a Git checkout; updates need one (git clone)`);
  if (input.tag !== undefined && !TAG.test(input.tag)) throw new AgentError(400, 'tag must look like v1.2.3');
  const f = input.tag
    ? await git(
        ['fetch', '--quiet', '--no-tags', 'origin', `+refs/tags/${input.tag}:refs/tags/${input.tag}`],
        input.token,
      )
    : await git(['fetch', '--quiet', 'origin', BRANCH], input.token);
  if (f.code !== 0) throw fetchError(f.stderr);
  const target = input.tag ? `refs/tags/${input.tag}^{commit}` : `origin/${BRANCH}`;
  const targetCommit = (await git(['rev-parse', target])).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(targetCommit))
    throw new AgentError(502, `could not resolve ${input.tag ?? `origin/${BRANCH}`}`);
  const log = await git(['log', `HEAD..${targetCommit}`, '--format=%H%x09%cI%x09%an%x09%s', '-n', '100']);
  const behind = log.stdout
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [commit, date, author, subject] = l.split('\t');
      return { commit, date, author, subject };
    });
  // Without merges: the panel lists the commits a merge brought, not the merge.
  const behindCount = Number(
    (await git(['rev-list', '--count', '--no-merges', `HEAD..${targetCommit}`])).stdout.trim() || 0,
  );
  const ahead = Number((await git(['rev-list', '--count', `${targetCommit}..HEAD`])).stdout.trim() || 0);
  const dirty = (await git(['status', '--porcelain', '--untracked-files=no'])).stdout
    .trim()
    .split('\n')
    .filter(Boolean);
  const targetVersion = (await git(['show', `${targetCommit}:VERSION`])).stdout.trim() || null;
  return {
    ...(await versionInfo()),
    target: { ref: input.tag ?? `origin/${BRANCH}`, commit: targetCommit, version: targetVersion },
    behind,
    behindCount,
    ahead,
    dirty,
    checkedAt: new Date().toISOString(),
  };
}

const UPDATE_LOG = () => path.join(HANGAR_HOME, 'data', 'update.log');

export async function applyUpdate(input: { token?: string; tag?: string }) {
  const st = await checkUpdates(input);
  if (st.dirty.length)
    throw new AgentError(409, `the Hangar source has local changes: ${st.dirty.slice(0, 5).join(', ')}`);
  // A release the checkout already contains (it followed main past it).
  if (input.tag && !st.behind.length) return { started: false, reason: 'up to date' };
  if (st.ahead)
    throw new AgentError(
      409,
      input.tag
        ? `the Hangar source has commits that are not in ${input.tag}`
        : 'the Hangar source has commits that are not on GitHub; update it by hand',
    );
  if (!st.behind.length) return { started: false, reason: 'up to date' };
  const running = await run('docker', ['ps', '-q', '--filter', 'name=^hangar-updater$'], { timeoutMs: 20_000 });
  if (running.stdout.trim()) throw new AgentError(409, 'an update is already running');
  // The branch moves to the target (a release tag is a commit on it).
  const m = await git(['merge', '--ff-only', '--quiet', st.target.commit]);
  if (m.code !== 0) throw new AgentError(500, `git merge failed: ${tail(m.stderr)}`);
  const label = [input.tag ?? st.target.version, st.behind[0].commit.slice(0, 7), st.behind[0].subject]
    .filter(Boolean)
    .join(' ');
  await startUpdater(`[hangar] updating to ${label}\n`);
  return { started: true, to: st.behind[0], target: st.target };
}

/** The image this agent runs, for a short-lived container of Hangar's own code. */
export async function hangarImage(): Promise<string> {
  const self = await run(
    'docker',
    [
      'ps',
      '--filter',
      'label=com.docker.compose.project=hangar',
      '--filter',
      'label=com.docker.compose.service=agent',
      '--format',
      '{{.ID}}',
    ],
    { timeoutMs: 20_000 },
  );
  // Prefer the exact image the agent runs (its full id: `docker ps` shows only
  // a short id once the tag has moved, which `docker run` cannot resolve), then
  // the compose tag. Use the first one that exists.
  const id = self.stdout.trim().split('\n')[0];
  const running = id
    ? (await run('docker', ['inspect', '--format', '{{.Image}}', id], { timeoutMs: 20_000 })).stdout.trim()
    : '';
  const candidates = [running, `hangar:${agentConfig().imageTag}`, 'hangar:local'].filter(Boolean);
  for (const c of candidates)
    if ((await run('docker', ['image', 'inspect', '--format', '{{.Id}}', c], { timeoutMs: 20_000 })).code === 0)
      return c;
  throw new AgentError(500, 'no Hangar image found');
}

// Runs `./hangar update` from the (new) source, outside this container.
async function startUpdater(firstLine: string) {
  // The image Hangar runs from (the agent uses the host network, so its
  // hostname is the server's: find it by its compose labels instead).
  const image = await hangarImage();
  // A stopped updater left behind (e.g. started by hand without --rm) would block the name.
  await run('docker', ['rm', 'hangar-updater'], { timeoutMs: 20_000 });
  await fs.writeFile(UPDATE_LOG(), firstLine);
  const r = await run(
    'docker',
    [
      'run',
      '-d',
      '--rm',
      '--name',
      'hangar-updater',
      '--network',
      'host',
      '--label',
      'hangar.updater=1',
      '-v',
      '/var/run/docker.sock:/var/run/docker.sock',
      '-v',
      `${HANGAR_HOME}:${HANGAR_HOME}`,
      ...(SRC.startsWith(HANGAR_HOME + '/') ? [] : ['-v', `${SRC}:${SRC}`]),
      '-e',
      `HANGAR_HOME=${HANGAR_HOME}`,
      '-w',
      SRC,
      '--entrypoint',
      'sh',
      image,
      '-c',
      `./hangar update >> ${UPDATE_LOG()} 2>&1; echo "[hangar] exit $?" >> ${UPDATE_LOG()}`,
    ],
    { timeoutMs: 60_000 },
  );
  if (r.code !== 0) throw new AgentError(500, `could not start the updater: ${tail(r.stderr)}`);
}

// ---------------- joined servers ----------------

/** The source of the running version, for servers joining this one (cached per commit). */
export async function sourceBundle() {
  if (!isRepo()) throw new AgentError(409, `${SRC} is not a Git checkout`);
  const commit = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new AgentError(500, 'could not read the current commit');
  const dir = path.join(HANGAR_HOME, 'data', 'nodes');
  await fs.mkdir(dir, { recursive: true });
  const rel = `nodes/source-${commit}.tgz`;
  const file = path.join(HANGAR_HOME, 'data', rel);
  if (!existsSync(file)) {
    for (const f of await fs.readdir(dir)) if (f.startsWith('source-')) await fs.rm(path.join(dir, f), { force: true });
    const r = await git(
      ['archive', '--format=tar.gz', `--add-virtual-file=.hangar-commit:${commit}\n`, '-o', `${file}.part`, 'HEAD'],
      undefined,
      120_000,
    );
    if (r.code !== 0) throw new AgentError(500, `git archive failed: ${tail(r.stderr)}`);
    await fs.chmod(`${file}.part`, 0o644);
    await fs.rename(`${file}.part`, file);
  }
  return { file: rel, commit };
}

/** On a joined server: download the panel's version and rebuild (the agent restarts). */
export async function nodeUpdate() {
  const panel = agentConfig().panelUrl;
  const token = agentConfig().nodeToken;
  if (!panel || !token) throw new AgentError(409, 'not a joined server');
  if (isRepo()) throw new AgentError(409, `${SRC} is a Git checkout; update it with git`);
  const running = await run('docker', ['ps', '-q', '--filter', 'name=^hangar-updater$'], { timeoutMs: 20_000 });
  if (running.stdout.trim()) throw new AgentError(409, 'an update is already running');
  const res = await fetch(`${panel}/api/nodes/source.tgz`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) throw new AgentError(502, `download from the panel failed: HTTP ${res.status}`);
  const commit = res.headers.get('x-hangar-commit') ?? '';
  const tmp = path.join(HANGAR_HOME, 'src.tgz');
  await fs.writeFile(tmp, Buffer.from(await res.arrayBuffer()));
  const next = `${SRC}.new`;
  await fs.rm(next, { recursive: true, force: true });
  await fs.mkdir(next, { recursive: true });
  const x = await run('tar', ['xzf', tmp, '-C', next], { timeoutMs: 120_000 });
  await fs.rm(tmp, { force: true });
  if (x.code !== 0) throw new AgentError(500, `could not unpack: ${tail(x.stderr)}`);
  await fs.rm(SRC, { recursive: true, force: true });
  await fs.rename(next, SRC);
  await startUpdater(`[hangar] updating to ${commit.slice(0, 7)} from the panel\n`);
  return { started: true, commit };
}

export async function updateLog() {
  const text = await fs.readFile(UPDATE_LOG(), 'utf8').catch(() => '');
  const running =
    (await run('docker', ['ps', '-q', '--filter', 'name=^hangar-updater$'], { timeoutMs: 20_000 })).stdout.trim() !==
    '';
  return { text: text.slice(-20_000), running };
}
