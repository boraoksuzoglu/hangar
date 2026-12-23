// Restore drill, agent side: open the newest backups on this server in
// throwaway containers, check them, measure how long it takes, remove
// everything again. The core (server backups/drill.ts) decides what to open and
// calls this agent item by item; joined servers do their own part.
//
// Safety:
//   - Containers and volumes are named hangar-drill-<id>-<n>-<what> and
//     labelled hangar.drill=<id>: no network (--network none), no ports,
//     memory/CPU/pids limits. Files go to $HANGAR_HOME/drill/<id> (0700).
//   - Every item removes what it made (finally); the agent removes any
//     leftovers when it starts and when the core asks (sweep).
//   - One drill at a time on a server; an item refuses to start when the
//     disk would get too full (drill-plan.ts spaceCheck).
//   - Live resources are only read: row/key counts of running databases and
//     the number of Storage files. Nothing live is started, stopped or written.
//   - The private key comes with each request, goes to a 0600 file in
//     /dev/shm for the item (bucket.ts withIdentity) and is removed right
//     after; it is never logged or kept.

import fs from 'node:fs/promises';
import path from 'node:path';
import { run } from '../lib/exec.ts';
import { AgentError, HANGAR_HOME } from '../supabase/projects.ts';
import { withIdentity } from './backup.ts';
import { pgImage } from './verify.ts';
import { composeImages } from '../supabase/upgrade.ts';
import { templateManifest, SERVICE_SLUG_RE } from '../services/services.ts';
import * as P from './drill-plan.ts';
import { FOLDERS_SOURCE_RE } from '../apps/folders.ts';
import {
  type Active,
  active,
  ended,
  STALE_MS,
  HELPER,
  TEMPLATES,
  claim,
  DIR,
  sweep,
  type ItemResult,
} from './drill/common.ts';
import { projectItem } from './drill/project.ts';
import { appItem } from './drill/app.ts';
import { serviceItem } from './drill/service.ts';
export { sweep } from './drill/common.ts';
export { drillRegistry } from './drill/registry.ts';

async function removeItemResources(a: Active) {
  for (const c of a.containers) await run('docker', ['rm', '-f', '-v', c], { timeoutMs: 120_000 });
  a.containers.clear();
  for (const v of a.volumes) await run('docker', ['volume', 'rm', '-f', v], { timeoutMs: 120_000 });
  a.volumes.clear();
}

// ---------------- the core's calls ----------------

export async function drillPreflight(input: { id?: unknown; items?: unknown }) {
  if (typeof input.id !== 'string' || !P.DRILL_ID_RE.test(input.id)) throw new AgentError(400, 'invalid drill id');
  const items = (Array.isArray(input.items) ? input.items : []).filter(
    (i): i is { kind: P.ItemKind; bytes: number; template?: string } =>
      !!i && ['registry', 'project', 'service', 'app'].includes(i.kind) && typeof i.bytes === 'number',
  );
  const st = await fs.statfs(HANGAR_HOME);
  const total = st.blocks * st.bsize;
  const space = P.spaceCheck(st.bavail * st.bsize, total, items);
  const busy = !!active && active.id !== input.id && Date.now() - active.touched < STALE_MS;
  // Images the throwaway containers use (pulled on first use if missing).
  const want = new Set<string>();
  if (items.some((i) => i.kind === 'project')) want.add(await pgImage().catch(() => ''));
  if (items.some((i) => i.kind === 'app')) want.add(HELPER);
  for (const t of new Set(items.map((i) => i.template).filter((x): x is string => !!x && /^[a-z0-9-]+$/.test(x)))) {
    const tm = await templateManifest(t).catch(() => null);
    if (!tm) continue;
    const imgs = composeImages(
      await fs.readFile(path.join(TEMPLATES, 'services', t, 'compose.yml'), 'utf8').catch(() => ''),
    );
    for (const s of tm.backup) {
      if ('service' in s && imgs[s.service]) want.add(imgs[s.service]);
      if (s.type === 'redis' || s.type === 'volume') want.add(HELPER);
    }
  }
  want.delete('');
  const missingImages: string[] = [];
  for (const img of want)
    if ((await run('docker', ['image', 'inspect', '--format', '{{.Id}}', img], { timeoutMs: 30_000 })).code !== 0)
      missingImages.push(img);
  const docker =
    (await run('docker', ['version', '--format', '{{.Server.Version}}'], { timeoutMs: 30_000 })).code === 0;
  return { ...space, total, busy, docker, images: [...want], missingImages };
}

export async function drillBegin(input: { id?: unknown }) {
  const a = claim(input.id);
  await fs.mkdir(path.join(DIR, a.id), { recursive: true, mode: 0o700 });
  await fs.chmod(DIR, 0o700);
  return { ok: true };
}

export async function drillCancel(input: { id?: unknown }) {
  if (!active || active.id !== input.id) return { ok: true, running: false };
  const a = active;
  a.cancelled = true;
  for (const c of a.children) c.kill('SIGKILL');
  for (const c of a.containers) await run('docker', ['rm', '-f', '-v', c], { timeoutMs: 120_000 });
  return { ok: true, running: a.busy };
}

export async function drillEnd(input: { id?: unknown }) {
  if (typeof input.id !== 'string' || !P.DRILL_ID_RE.test(input.id)) throw new AgentError(400, 'invalid drill id');
  if (active?.id === input.id) {
    if (active.busy) await drillCancel(input);
    ended();
  }
  return sweep(input.id);
}

// Startup and core restarts: nothing of an older drill can still be running.
export async function drillSweep() {
  if (active) await drillCancel({ id: active.id });
  ended();
  return sweep();
}

const SOURCE_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/;

const SERVICE_SOURCE_RE = /^_services\/([a-z][a-z0-9-]{1,30}[a-z0-9])\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/;

// One project, service or app (its persistent folders): download, decrypt, restore into throwaway
// containers, check, remove. Failures come back as a result, not an error.
export async function drillItem(input: {
  id?: unknown;
  item?: { kind?: unknown; slug?: unknown; source?: unknown; live?: unknown };
  identity?: unknown;
}) {
  const a = claim(input.id);
  const it = input.item ?? {};
  const kind = it.kind;
  const slug = typeof it.slug === 'string' ? it.slug : '';
  const source = typeof it.source === 'string' ? it.source : '';
  if (
    kind === 'project'
      ? !SOURCE_RE.test(source) || !source.startsWith(`${slug}/`)
      : kind === 'service'
        ? SERVICE_SOURCE_RE.exec(source)?.[1] !== slug || !SERVICE_SLUG_RE.test(slug)
        : kind === 'app'
          ? FOLDERS_SOURCE_RE.exec(source)?.[1] !== slug
          : true
  )
    throw new AgentError(400, 'invalid drill item');
  if (a.busy) throw new AgentError(409, 'a drill item is already running on this server');
  a.busy = true;
  const n = ++a.n;
  const work = path.join(DIR, a.id, String(n));
  const res: ItemResult = {
    level: 'ok',
    checks: [],
    durations: { downloadMs: 0, decryptMs: 0, restoreMs: 0 },
    bytes: 0,
    backupAt: null,
    live: it.live === true,
  };
  try {
    await fs.mkdir(work, { recursive: true, mode: 0o700 });
    await withIdentity(typeof input.identity === 'string' ? input.identity : '', (idFile) =>
      kind === 'project'
        ? projectItem(a, n, slug, source, it.live === true, idFile, work, res)
        : (kind === 'app' ? appItem : serviceItem)(a, n, slug, source, it.live === true, idFile, work, res),
    );
  } catch (e) {
    res.cancelled = a.cancelled;
    res.checks.push({
      name: a.cancelled ? 'cancelled' : 'drill',
      level: a.cancelled ? 'warn' : 'error',
      detail: a.cancelled ? 'the drill was cancelled' : (e as Error).message.slice(0, 400),
    });
  } finally {
    await removeItemResources(a);
    await fs.rm(work, { recursive: true, force: true });
    a.busy = false;
    a.touched = Date.now();
  }
  res.level = res.cancelled ? 'warn' : P.levelOf(res.checks);
  return res;
}
