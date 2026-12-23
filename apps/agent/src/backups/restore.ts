// Restoring a project.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, runOk, tail, withLock } from '../lib/exec.ts';
import { COMPOSE_FILES, generateEnv, parseEnv, patchEnv, urlValues } from '../supabase/project-env.ts';
import { receiptOf, writeReceipt } from '../lib/receipts.ts';
import { AgentError, projectDir, status, upgradeComponentEnv } from '../supabase/projects.ts';
import { stampNewProject } from '../supabase/upgrade.ts';
import { COUNT_SQL, parseCounts } from '../supabase/counts.ts';
import { checkPgRestore, missingRows } from './pg-restore-check.ts';
import {
  VAULT_KEY_OBJECT,
  parseVaultKey,
  vaultKeyDeclared,
  vaultUnreadable,
  writeVaultKey,
} from '../supabase/vault-key.ts';
import { DROP_ROLE } from '../failover/pg.ts';
import { ON_DISK, restoreFileTypes, WITH_ATTRIBUTES } from '../supabase/storage-files.ts';
import { mailProfiles, syncMailTemplates } from '../supabase/mail-templates.ts';
import { type S3, requireConfig } from './target.ts';
import { backupCounts, TEMPLATES, listBackups } from './common.ts';
import { REMOTE, rcloneEnv, readSmall, withIdentity, download, spawnLogged } from './bucket.ts';

// ---------------- restore ----------------

export type RestoreInput = {
  source: string; // <slug>/<YYYY-MM-DD>/<HHMMSS>Z
  identity: string; // age private key (AGE-SECRET-KEY-1…), used and forgotten
  gwPort: number;
  publicUrl: string;
  keepKeys: boolean;
  // A move's id: written into the new folder (receipts.ts).
  receipt?: string;
  // A move's acceptance (its original is the only other copy): the backup's
  // row counts are required and must all be back, the project's own rules on
  // Auth, Storage and Vault tables and its grants must restore without an
  // error, and Vault's secrets must decrypt. The answer says `strict: true`.
  strict?: boolean;
};

/**
 * The row counts recorded with a project backup, read the way verify and
 * the drill read them (backupCounts: counts.json.age, or an older backup's
 * manifest); null when the backup has none.
 */
async function restoreCounts(s3: S3, idFile: string, source: string): Promise<Record<string, number> | null> {
  const c = await backupCounts(s3, idFile, source, await restoreManifest(s3, source));
  return c && Object.keys(c).length ? c : null;
}

/** A project backup's manifest, for a restore: one that cannot be read fails it. */
async function restoreManifest(
  s3: S3,
  source: string,
): Promise<{ objects: Record<string, number>; counts?: unknown; vaultKey?: unknown; mailTemplates?: unknown }> {
  const r = await run('rclone', ['cat', `${REMOTE}:${s3.bucket}/${source}/manifest.json`], {
    timeoutMs: 120_000,
    env: rcloneEnv(s3),
  });
  if (r.code !== 0) throw new Error(`cannot read the backup's manifest: ${tail(r.stderr, 2)}`);
  let man: { objects?: unknown; counts?: unknown; vaultKey?: unknown; mailTemplates?: unknown };
  try {
    man = JSON.parse(r.stdout);
  } catch {
    throw new Error("the backup's manifest is not valid JSON");
  }
  const objects =
    man.objects && typeof man.objects === 'object' && !Array.isArray(man.objects)
      ? (man.objects as Record<string, number>)
      : {};
  return { objects, counts: man.counts, vaultKey: man.vaultKey };
}

/**
 * Vault's key from a backup (or a PITR base backup) whose manifest says it
 * has one: missing, undecryptable or not a key throws (never "no key").
 */
export async function declaredVaultKey(s3: S3, idFile: string, prefix: string): Promise<string> {
  let text: string;
  try {
    text = await readSmall(s3, idFile, `${prefix}/${VAULT_KEY_OBJECT}`);
  } catch (e) {
    throw new Error(
      `the backup says it carries Vault's key, but ${VAULT_KEY_OBJECT} could not be read: ${(e as Error).message}`.slice(
        0,
        600,
      ),
    );
  }
  const key = parseVaultKey(text);
  if (!key) throw new Error(`the backup says it carries Vault's key, but ${VAULT_KEY_OBJECT} is not a valid key`);
  return key;
}

export async function restoreProject(slug: string, input: RestoreInput) {
  const { s3 } = requireConfig();
  if (!/^[a-z][a-z0-9-]{1,30}[a-z0-9]\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/.test(input.source))
    throw new AgentError(400, 'invalid backup source');
  if (!Number.isInteger(input.gwPort)) throw new AgentError(400, 'invalid port');
  if (!/^https?:\/\/[^\s/']+$/.test(input.publicUrl)) throw new AgentError(400, 'invalid public URL');
  const dir = projectDir(slug);
  if (existsSync(dir)) throw new AgentError(409, `project ${slug} already exists`);
  const receipt = receiptOf(input.receipt);

  return withLock(slug, () =>
    withIdentity(input.identity, async (idFile) => {
      const report: string[] = [];
      // Vault's key, when the manifest says the backup has it: read and
      // checked before anything is made (a declared key that is missing or
      // not valid fails the restore; the bucket's listing is not asked).
      const manifest = await restoreManifest(s3, input.source);
      const vaultKey = vaultKeyDeclared(manifest) ? await declaredVaultKey(s3, idFile, input.source) : null;
      await fs.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
      await fs.mkdir(dir, { mode: 0o700 });
      await writeReceipt(dir, receipt);
      try {
        await fs.cp(path.join(TEMPLATES, 'supabase/upstream'), dir, { recursive: true });
        await fs.rm(path.join(dir, 'volumes/functions/hello'), { recursive: true, force: true });
        await fs.copyFile(path.join(TEMPLATES, 'supabase/hangar.override.yml'), path.join(dir, 'hangar.override.yml'));
        await run('chmod', ['-R', 'a+rX', dir]);
        await fs.chmod(dir, 0o700);
        const template = await fs.readFile(path.join(dir, '.env.example'), 'utf8');
        await fs.rm(path.join(dir, '.env.example'));
        await stampNewProject(slug);

        let envText: string;
        if (input.keepKeys) {
          const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'hangar-cfg-'));
          try {
            await download(
              s3,
              idFile,
              `${input.source}/config.tar.age`,
              spawnLogged('tar', ['-C', tmp, '-xf', '-', '.env']),
            );
            const old = await fs.readFile(path.join(tmp, '.env'), 'utf8');
            envText = patchEnv(old, {
              COMPOSE_FILE: COMPOSE_FILES, // the original may have been protected by failover
              ...urlValues(input.publicUrl),
              API_GW_HTTP_PORT: String(input.gwPort),
              KONG_HTTP_PORT: String(input.gwPort),
              HANGAR_GW_PORT: String(input.gwPort),
              HANGAR_SLUG: slug,
              COMPOSE_PROJECT_NAME: `hangar-${slug}`,
              POOLER_TENANT_ID: slug,
              STUDIO_DEFAULT_PROJECT: slug,
              // The files come out of the backup onto this disk. The bucket is
              // the original's: nothing else may write there.
              ...ON_DISK,
              // On again once the templates are here (syncMailTemplates).
              COMPOSE_PROFILES: mailProfiles(parseEnv(old), false),
            });
            report.push('kept the original keys and settings');
          } finally {
            await fs.rm(tmp, { recursive: true, force: true });
          }
        } else {
          envText = generateEnv(template, { slug, gwPort: input.gwPort, publicUrl: input.publicUrl });
          report.push('new keys generated');
        }
        await fs.writeFile(path.join(dir, '.env'), envText, { mode: 0o600 });

        // Start the fresh project once, so Postgres' init scripts and every
        // service's own migrations create their roles (e.g. Realtime makes
        // supabase_realtime_admin). Then keep only db and replace the
        // "postgres" database with the backup.
        await runOk('docker', ['compose', 'up', '-d', '--wait', '--wait-timeout', '300'], {
          cwd: dir,
          timeoutMs: 600_000,
        });
        const others = (await status(slug)).services.map((s) => s.service).filter((s) => s !== 'db');
        await runOk('docker', ['compose', 'stop', ...others], { cwd: dir, timeoutMs: 300_000 });
        // Custom roles from the source (older backups have no roles.sql).
        const keys =
          (await listBackups(input.source.split('/')[0])).backups.find((b) => b.prefix === input.source)?.objects ?? {};
        if ('roles.sql.age' in keys) {
          const rolesSink = spawnLogged(
            'docker',
            ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-q'],
            { cwd: dir },
          );
          await download(s3, idFile, `${input.source}/roles.sql.age`, rolesSink, true);
          report.push('roles restored');
        }
        // Vault's key, before the backup's database comes in (backups made
        // without one: their secrets, if any, stay unreadable).
        if (vaultKey) {
          await writeVaultKey(dir, vaultKey);
          report.push("Vault's key restored");
        }
        const psql = (sql: string) =>
          runOk(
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
              sql,
            ],
            {
              cwd: dir,
              timeoutMs: 120_000,
            },
          );
        // Postgres must really take connections before the restore: on a
        // fresh machine (images just pulled) the first start can still be
        // settling after "healthy". A restore cut off by a lost connection is
        // tried once more; a final failure carries the db log (the project
        // folder is removed below, and its log with it).
        const ready = async () => {
          for (let i = 0; i < 60; i++) {
            const r = await run(
              'docker',
              ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'template1', '-tAc', 'select 1'],
              { cwd: dir, timeoutMs: 15_000 },
            );
            if (r.code === 0 && r.stdout.trim() === '1') return;
            await new Promise((res) => setTimeout(res, 2000));
          }
          throw new Error('Postgres did not accept connections in 2 minutes');
        };
        // pg_restore goes on after errors: its stderr says which entries
        // failed (pg-restore-check.ts). An error on the user's tables, rows,
        // indexes, constraints, policies or functions, or a pg_restore that
        // did not finish, fails the restore; errors on Supabase's own schemas,
        // comments and grants are reported as warnings.
        let restored: { auth: string; warnings: string[] } | null = null;
        let lastErr = '';
        for (let attempt = 1; attempt <= 2 && !restored; attempt++) {
          await ready();
          await psql('drop database if exists postgres with (force)');
          const restore = spawnLogged(
            'docker',
            ['compose', 'exec', '-T', 'db', 'pg_restore', '-U', 'supabase_admin', '-d', 'template1', '--create'],
            { cwd: dir, okCodes: [0, 1], stderrMax: 5_000_000 },
          );
          await download(s3, idFile, `${input.source}/db.dump.age`, restore, true);
          const problems = checkPgRestore(restore.err.s, {
            supabase: true,
            strict: input.strict === true,
            exitCode: restore.exit.code,
          });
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
              cwd: dir,
              timeoutMs: 60_000,
            },
          );
          if (check.code === 0 && !problems.critical.length)
            restored = { auth: check.stdout.trim(), warnings: problems.tolerated };
          else {
            lastErr = problems.critical.length
              ? `${problems.critical.length} error(s) on the restored data: ${problems.critical.slice(0, 5).join('; ')}`
              : tail(restore.err.s || check.stderr, 6);
            if (attempt === 1)
              report.push(`database restore retried (the first attempt failed: ${lastErr.slice(0, 200)})`);
          }
        }
        if (!restored) {
          const logs = await run('docker', ['compose', 'logs', '--no-color', '--tail', '25', 'db'], {
            cwd: dir,
            timeoutMs: 30_000,
          });
          throw new Error(
            `database restore failed: ${lastErr}\n--- db log ---\n${tail(logs.stdout + logs.stderr, 25)}`,
          );
        }
        // Of the original's failover (the dump has all roles).
        const role = await run(
          'docker',
          ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-qc', DROP_ROLE],
          { cwd: dir, timeoutMs: 60_000 },
        );
        if (role.code !== 0) report.push(`warning: the role of failover is still there: ${tail(role.stderr, 2)}`);
        report.push(
          `database restored (${restored.auth} auth users${restored.warnings.length ? `, ${restored.warnings.length} pg_restore warnings` : ''})`,
        );
        // Every row the backup counted must be back (pg_restore can finish
        // without an error and still leave a table short). Backups from
        // before row counts were written have none to compare with.
        const atBackup = await restoreCounts(s3, idFile, input.source);
        if (!atBackup && input.strict)
          throw new Error(
            'this backup has no row counts (counting the rows failed when it was taken), so the restore cannot be checked',
          );
        if (atBackup) {
          const counted = await run(
            'docker',
            ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-tAc', COUNT_SQL],
            { cwd: dir, timeoutMs: 3600_000 },
          );
          const now = counted.code === 0 ? parseCounts(counted.stdout.trim() || '{}') : null;
          if (!now) throw new Error(`could not count the restored rows: ${tail(counted.stderr, 3)}`);
          const missing = missingRows(now, atBackup, { exact: input.strict === true });
          if (missing.length)
            throw new Error(
              `${input.strict ? "the restored database's row counts do not match the backup" : 'the restored database is missing rows the backup has'}: ${missing.slice(0, 6).join('; ')}${missing.length > 6 ? ` (+${missing.length - 6} more)` : ''}`,
            );
          report.push(`row counts match the backup (${Object.keys(atBackup).length} tables)`);
        } else report.push('row counts not checked (this backup has none)');
        // Strict: unreadable secrets refuse the restore. Otherwise the
        // restore goes on, and its report says so.
        {
          const vault = await vaultUnreadable(
            dir,
            vaultKey
              ? "even with the backup's Vault key"
              : "the backup does not carry Vault's key (made by an older Hangar, or the source had none)",
          );
          if (vault && input.strict) throw new Error(vault);
          if (vault) report.push(`warning: ${vault}`);
          else if (input.strict) report.push('Vault secrets decrypt');
        }

        await fs.rm(path.join(dir, 'volumes', 'storage'), { recursive: true, force: true });
        await download(
          s3,
          idFile,
          `${input.source}/storage.tar.age`,
          spawnLogged('tar', ['-C', path.join(dir, 'volumes'), ...WITH_ATTRIBUTES, '-xf', '-']),
        );
        report.push('storage files restored');
        // Backups from before they were kept have none.
        await restoreFileTypes(dir).catch((e: Error) =>
          report.push(`warning: the types of the Storage files could not be restored: ${e.message}`),
        );

        // Edge Functions and their secrets, the Auth e-mail templates (backups
        // from before they were included simply have none).
        await download(
          s3,
          idFile,
          `${input.source}/config.tar.age`,
          spawnLogged('tar', [
            '-C',
            dir,
            '--exclude=volumes/functions/main',
            '-xf',
            '-',
            'volumes/functions',
            'functions.env',
            'mail-templates',
          ]),
          true,
        );
        if (existsSync(path.join(dir, 'functions.env'))) await fs.chmod(path.join(dir, 'functions.env'), 0o600);
        const fns = (
          await fs.readdir(path.join(dir, 'volumes/functions'), { withFileTypes: true }).catch(() => [])
        ).filter(
          (e) =>
            e.isDirectory() &&
            !['main', 'hello'].includes(e.name) &&
            !e.name.startsWith('.') &&
            !e.name.startsWith('_'),
        );
        {
          // A backup from before components became optional: it had them all.
          const next = upgradeComponentEnv(await fs.readFile(path.join(dir, '.env'), 'utf8'));
          if (next) await fs.writeFile(path.join(dir, '.env'), next, { mode: 0o600 });
        }
        if (fns.length) {
          const env = parseEnv(await fs.readFile(path.join(dir, '.env'), 'utf8'));
          const prof = (env.get('COMPOSE_PROFILES') ?? '').split(',').filter(Boolean);
          if (!prof.includes('functions')) {
            const text = await fs.readFile(path.join(dir, '.env'), 'utf8');
            await fs.writeFile(
              path.join(dir, '.env'),
              patchEnv(text, {
                COMPOSE_PROFILES: [...prof, 'functions'].join(','),
                FUNCTIONS_VERIFY_JWT: env.get('FUNCTIONS_VERIFY_JWT') === 'false' ? 'false' : 'true',
              }),
              { mode: 0o600 },
            );
          }
          report.push(`${fns.length} edge function(s) restored`);
        }
        const mails = await syncMailTemplates(dir);
        // Older backups do not say how many they have.
        if (typeof manifest.mailTemplates === 'number' && manifest.mailTemplates !== mails) {
          const text = `${mails} of ${manifest.mailTemplates} Auth e-mail template(s) restored`;
          if (input.strict) throw new Error(text);
          report.push(`warning: ${text}`);
        } else if (mails) report.push(`${mails} Auth e-mail template(s) restored`);

        await runOk('docker', ['compose', 'up', '-d', '--wait', '--wait-timeout', '300'], {
          cwd: dir,
          timeoutMs: 600_000,
        });
        return {
          slug,
          report,
          warnings: restored.warnings.slice(0, 10).join('\n'),
          mailTemplates: mails,
          ...(input.strict ? { strict: true } : {}),
        };
      } catch (e) {
        await run('docker', ['compose', '--profile', '*', 'down', '-v', '--remove-orphans'], {
          cwd: dir,
          timeoutMs: 300_000,
        });
        await fs.rm(dir, { recursive: true, force: true });
        throw e instanceof AgentError ? e : new AgentError(500, (e as Error).message);
      }
    }),
  );
}
