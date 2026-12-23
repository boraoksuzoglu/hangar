// Copy a project into a new one on this server: database (with Auth users),
// Storage files, Edge Functions and their secrets, Auth settings. The copy
// gets its own keys, except Vault's root key: Vault's secrets are copied
// encrypted, so the copy needs the source's key to read them (vault-key.ts).
// The source keeps running; pg_dump reads a consistent snapshot.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { run, runOk, tail, withLock } from '../lib/exec.ts';
import { generateEnv, parseEnv, patchEnv } from './project-env.ts';
import { parseCpus } from '../lib/cpus.ts';
import { AgentError, projectDir, status, componentEnv, componentsOf, upgradeComponentEnv } from './projects.ts';
import { link, spawnLogged } from '../backups/backup.ts';
import { stampNewProject } from './upgrade.ts';
import { WRITABLE_KEYS } from './settings.ts';
import { copyMailTemplates } from './mail-templates.ts';
import { agentConfig } from '../lib/config.ts';
import { DROP_ROLE } from '../failover/pg.ts';
import { copyStorageFiles } from './storage-bucket.ts';
import { restoreFileTypes } from './storage-files.ts';
import { readVaultKey, vaultUnreadable, writeVaultKey } from './vault-key.ts';

const TEMPLATES = agentConfig().templates;

// a.stdout -> b.stdin; resolves when both finish. `tolerate`: b may exit
// non-zero (pg_restore and psql report harmless errors that way).
async function pipe(a: ReturnType<typeof spawnLogged>, b: ReturnType<typeof spawnLogged>, tolerate = false) {
  a.child.stdin!.end();
  const cut = link(a.child.stdout!, b.child);
  const [ra, rb] = await Promise.allSettled([a.done, b.done]);
  if (ra.status === 'rejected' && !cut()) throw ra.reason;
  if (rb.status === 'rejected' && !tolerate) throw rb.reason;
  return rb.status === 'fulfilled';
}

export async function cloneProject(
  source: string,
  target: string,
  input: { gwPort: number; publicUrl: string; cpus?: string | number },
) {
  const src = projectDir(source);
  const dst = projectDir(target);
  if (!existsSync(path.join(src, '.env'))) throw new AgentError(404, `project ${source} not found`);
  if (existsSync(dst)) throw new AgentError(409, `project ${target} already exists`);
  if (!Number.isInteger(input.gwPort)) throw new AgentError(400, 'invalid port');
  if (!/^https?:\/\/[^\s/']+$/.test(input.publicUrl)) throw new AgentError(400, 'invalid public URL');
  // The copy's own CPU cap (its owner's quota), not the source's.
  const cpus = parseCpus(input.cpus);

  return withLock(target, async () => {
    const report: string[] = [];
    let startedSrcDb = false;
    try {
      await fs.mkdir(dst, { recursive: true, mode: 0o700 });
      await fs.cp(path.join(TEMPLATES, 'supabase/upstream'), dst, { recursive: true });
      await fs.rm(path.join(dst, 'volumes/functions/hello'), { recursive: true, force: true });
      await fs.copyFile(path.join(TEMPLATES, 'supabase/hangar.override.yml'), path.join(dst, 'hangar.override.yml'));
      await run('chmod', ['-R', 'a+rX', dst]);
      await fs.chmod(dst, 0o700);
      const template = await fs.readFile(path.join(dst, '.env.example'), 'utf8');
      await fs.rm(path.join(dst, '.env.example'));
      await stampNewProject(target);

      // New keys; the source's Auth settings (site URL, SMTP, OAuth…).
      const srcEnv = parseEnv(await fs.readFile(path.join(src, '.env'), 'utf8'));
      const settings: Record<string, string> = {};
      for (const k of WRITABLE_KEYS) if (srcEnv.has(k)) settings[k] = srcEnv.get(k)!;
      // Same components as the source.
      const fresh = generateEnv(template, { slug: target, gwPort: input.gwPort, publicUrl: input.publicUrl });
      const srcText =
        upgradeComponentEnv(await fs.readFile(path.join(src, '.env'), 'utf8')) ??
        (await fs.readFile(path.join(src, '.env'), 'utf8'));
      const comps = componentEnv(parseEnv(fresh), componentsOf(parseEnv(srcText)));
      await fs.writeFile(
        path.join(dst, '.env'),
        patchEnv(fresh, { ...settings, ...comps, ...(cpus ? { HANGAR_CPUS: cpus } : {}) }),
        { mode: 0o600 },
      );
      report.push('new keys, Auth settings copied');

      // Fresh start so every service creates its roles and schemas, then
      // keep only the database and replace "postgres" with the source's.
      await runOk('docker', ['compose', 'up', '-d', '--wait', '--wait-timeout', '300'], {
        cwd: dst,
        timeoutMs: 600_000,
      });
      const others = (await status(target)).services.map((s) => s.service).filter((s) => s !== 'db');
      await runOk('docker', ['compose', 'stop', ...others], { cwd: dst, timeoutMs: 300_000 });

      if (!(await status(source)).services.some((s) => s.service === 'db' && s.state === 'running')) {
        await runOk('docker', ['compose', 'up', '-d', '--wait', 'db'], { cwd: src, timeoutMs: 300_000 });
        startedSrcDb = true;
      }
      // Vault's key, before any data comes in (a source without one: the
      // copy keeps its new key, and the check below says what that means).
      const vaultKey = await readVaultKey(src);
      if (vaultKey) {
        await writeVaultKey(dst, vaultKey);
        report.push("Vault's key copied");
      }
      await pipe(
        spawnLogged(
          'docker',
          ['compose', 'exec', '-T', 'db', 'pg_dumpall', '-U', 'supabase_admin', '--roles-only', '--no-role-passwords'],
          { cwd: src },
        ),
        spawnLogged('docker', ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-q'], {
          cwd: dst,
        }),
        true,
      );
      await runOk(
        'docker',
        [
          'compose',
          'exec',
          '-T',
          'db',
          'psql',
          '-U',
          'supabase_admin',
          '-d',
          'template1',
          '-v',
          'ON_ERROR_STOP=1',
          '-q',
          '-c',
          'drop database postgres with (force)',
        ],
        {
          cwd: dst,
          timeoutMs: 120_000,
        },
      );
      const restore = spawnLogged(
        'docker',
        ['compose', 'exec', '-T', 'db', 'pg_restore', '-U', 'supabase_admin', '-d', 'template1', '--create'],
        { cwd: dst },
      );
      await pipe(
        spawnLogged(
          'docker',
          ['compose', 'exec', '-T', 'db', 'pg_dump', '-U', 'supabase_admin', '-d', 'postgres', '-Fc'],
          { cwd: src },
        ),
        restore,
        true,
      );
      const check = await run(
        'docker',
        [
          'compose',
          'exec',
          '-T',
          'db',
          'psql',
          '-U',
          'supabase_admin',
          '-d',
          'postgres',
          '-tAc',
          'select count(*) from auth.users',
        ],
        {
          cwd: dst,
          timeoutMs: 60_000,
        },
      );
      if (check.code !== 0) throw new Error(`database copy failed: ${tail(restore.err.s || check.stderr, 6)}`);
      // Of the original's failover (all roles are copied).
      const role = await run(
        'docker',
        ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-qc', DROP_ROLE],
        { cwd: dst, timeoutMs: 60_000 },
      );
      if (role.code !== 0) report.push(`warning: the role of failover is still there: ${tail(role.stderr, 2)}`);
      const warnings = (restore.err.s.match(/^pg_restore: error:/gm) ?? []).length;
      report.push(
        `database copied (${check.stdout.trim()} auth users${warnings ? `, ${warnings} pg_restore warnings` : ''})`,
      );
      const vault = await vaultUnreadable(
        dst,
        vaultKey
          ? "even with the source's Vault key"
          : "the source's Vault key could not be read, so the copy has a new one",
      );
      if (vault) report.push(`warning: ${vault}`);

      await copyStorageFiles(src, dst);
      await restoreFileTypes(dst).catch((e: Error) =>
        report.push(`warning: the types of the Storage files could not be restored: ${e.message}`),
      );
      report.push('storage files copied');

      const fns = (
        await fs.readdir(path.join(src, 'volumes/functions'), { withFileTypes: true }).catch(() => [])
      ).filter((e) => e.isDirectory() && e.name !== 'main' && !e.name.startsWith('.'));
      for (const e of fns)
        await runOk('cp', [
          '-a',
          path.join(src, 'volumes/functions', e.name),
          path.join(dst, 'volumes/functions', e.name),
        ]);
      if (existsSync(path.join(src, 'functions.env')))
        await runOk('cp', ['-a', path.join(src, 'functions.env'), path.join(dst, 'functions.env')]);
      if (fns.some((e) => e.name !== 'hello')) {
        const text = await fs.readFile(path.join(dst, '.env'), 'utf8');
        await fs.writeFile(
          path.join(dst, '.env'),
          patchEnv(text, {
            COMPOSE_PROFILES: [
              ...new Set(['functions', ...(parseEnv(text).get('COMPOSE_PROFILES') ?? '').split(',').filter(Boolean)]),
            ].join(','),
            FUNCTIONS_VERIFY_JWT: srcEnv.get('FUNCTIONS_VERIFY_JWT') === 'false' ? 'false' : 'true',
          }),
          { mode: 0o600 },
        );
        report.push(`${fns.length} edge function(s) copied`);
      }
      const mails = await copyMailTemplates(src, dst);
      if (mails) report.push(`${mails} Auth e-mail template(s) copied`);

      await runOk('docker', ['compose', 'up', '-d', '--wait', '--wait-timeout', '300'], {
        cwd: dst,
        timeoutMs: 600_000,
      });
      return { slug: target, report };
    } catch (e) {
      await run('docker', ['compose', '--profile', '*', 'down', '-v', '--remove-orphans'], {
        cwd: dst,
        timeoutMs: 300_000,
      });
      await fs.rm(dst, { recursive: true, force: true });
      throw e instanceof AgentError ? e : new AgentError(500, (e as Error).message);
    } finally {
      if (startedSrcDb) await run('docker', ['compose', 'stop', 'db'], { cwd: src, timeoutMs: 120_000 });
    }
  });
}
