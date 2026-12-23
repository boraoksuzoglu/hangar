// Checks the backup of the panel's database.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AgentError } from '../../supabase/projects.ts';
import { listObjects, requireConfig, withIdentity } from '../backup.ts';
import * as P from '../drill-plan.ts';
import { claim, DIR, type ItemResult, manifestOf, ensureSpace, fetchObjects, drunOk } from './common.ts';

// Paths in the registry tarball the core checks against (names only).
async function markers(root: string): Promise<string[]> {
  const out: string[] = [];
  const ls = (p: string) => fs.readdir(path.join(root, p), { withFileTypes: true }).catch(() => []);
  const there = (p: string) => existsSync(path.join(root, p));
  for (const e of await ls('data')) if (e.isFile()) out.push(`data/${e.name}`);
  if (there('hangar.env')) out.push('hangar.env');
  const tree = async (base: string) => {
    for (const e of await ls(`${base}apps`)) {
      for (const f of ['env', 'source'])
        if (there(`${base}apps/${e.name}/${f}`)) out.push(`${base}apps/${e.name}/${f}`);
    }
    for (const e of await ls(`${base}services`))
      if (there(`${base}services/${e.name}/.env`)) out.push(`${base}services/${e.name}/.env`);
  };
  await tree('');
  for (const s of await ls('servers')) if (s.isDirectory()) await tree(`servers/${s.name}/`);
  return out.sort();
}

// Hangar's own backup: decrypt, unpack, open the registry copy and compare
// it with the live registry (the core sends its summary).
export async function drillRegistry(input: { id?: unknown; source?: unknown; identity?: unknown; live?: unknown }) {
  const a = claim(input.id);
  const source = typeof input.source === 'string' ? input.source : '';
  if (!/^_hangar\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/.test(source)) throw new AgentError(400, 'invalid drill item');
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
    live: true,
  };
  let summary: P.RegistrySummary | null = null;
  let files: string[] = [];
  try {
    await fs.mkdir(work, { recursive: true, mode: 0o700 });
    const { s3 } = requireConfig();
    // Recursive: joined servers' uploaded code sits under servers/ next to the tarball.
    const objects = Object.fromEntries(((await listObjects(s3, source)) ?? []).map((o) => [o.Path, o.Size]));
    const obj = 'hangar.tar.age' in objects ? 'hangar.tar.age' : 'hangar.db.age' in objects ? 'hangar.db.age' : null;
    if (!obj) throw new Error('the Hangar backup has neither hangar.tar.age nor hangar.db.age');
    if ('manifest.json' in objects) res.backupAt = (await manifestOf(source)).createdAt ?? null;
    if (!res.backupAt) {
      const m = /(\d{4}-\d{2}-\d{2})\/(\d{2})(\d{2})(\d{2})Z$/.exec(source)!;
      res.backupAt = `${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`;
    }
    await ensureSpace('registry', objects[obj]);
    await withIdentity(typeof input.identity === 'string' ? input.identity : '', async (idFile) => {
      const got = await fetchObjects(a, idFile, source, [obj], work, res.durations);
      res.bytes = got.bytes;
      const t = Date.now();
      let reg = got.files[obj];
      if (obj === 'hangar.tar.age') {
        const root = path.join(work, 'x');
        await fs.mkdir(root, { mode: 0o700 });
        await drunOk(a, 'tar', ['-C', root, '-xf', got.files[obj]]);
        files = [...(await markers(root)), ...P.sourceMarkers(Object.keys(objects))].sort();
        reg = path.join(root, 'data', 'registry-backup.db');
        if (!existsSync(reg)) throw new Error('the Hangar backup has no registry copy');
      }
      const db = new DatabaseSync(reg, { readOnly: true });
      try {
        const qc = (db.prepare('PRAGMA quick_check').get() as Record<string, string>) ?? {};
        const ok = Object.values(qc)[0] === 'ok';
        res.checks.push({
          name: 'registry',
          level: ok ? 'ok' : 'error',
          detail: ok ? 'opened, integrity check passed' : `integrity check: ${Object.values(qc)[0]}`,
        });
        summary = P.registrySummary(db);
      } finally {
        db.close();
      }
      const live = input.live as P.RegistrySummary | undefined;
      if (live && typeof live === 'object' && live.counts)
        res.checks.push(...P.compareRegistry(summary, live, res.backupAt));
      if (obj === 'hangar.tar.age') {
        const miss = ['data/secret.key', 'hangar.env'].filter((f) => !files.includes(f));
        res.checks.push(
          miss.length
            ? {
                name: 'files',
                level: 'warn',
                detail: `not in the backup: ${miss.join(', ')} (two-step sign-in, SMTP and channel secrets or the server settings must be entered by hand)`,
              }
            : {
                name: 'files',
                level: 'ok',
                detail: `the encryption key, hangar.env, ${files.filter((f) => /\/env$|\.env$/.test(f)).length} env files and the uploaded code of ${files.filter((f) => /\/source$/.test(f)).length} apps are present`,
              },
        );
      } else
        res.checks.push({
          name: 'files',
          level: 'warn',
          detail: 'old format: the registry only; no env files and no encryption key',
        });
      res.durations.restoreMs = Date.now() - t;
    });
  } catch (e) {
    res.cancelled = a.cancelled;
    res.checks.push({
      name: a.cancelled ? 'cancelled' : 'drill',
      level: a.cancelled ? 'warn' : 'error',
      detail: a.cancelled ? 'the drill was cancelled' : (e as Error).message.slice(0, 400),
    });
  } finally {
    await fs.rm(work, { recursive: true, force: true });
    a.busy = false;
    a.touched = Date.now();
  }
  res.level = res.cancelled ? 'warn' : P.levelOf(res.checks);
  return { ...res, summary, files };
}
