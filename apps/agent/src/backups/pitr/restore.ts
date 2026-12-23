// A new project from a moment of another one.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { run, runOk, tail, withLock } from '../../lib/exec.ts';
import { COMPOSE_FILES, patchEnv, urlValues } from '../../supabase/project-env.ts';
import { AgentError, projectDir, status } from '../../supabase/projects.ts';
import {
  download,
  pipeTo,
  declaredVaultKey,
  requireConfig,
  spawnLogged,
  spawnToFile,
  withIdentity,
} from '../backup.ts';
import { GENERATION_RE, inside } from '../../lib/safe-names.ts';
import { DEFAULT_SEG_SIZE, chooseGenerations, LEGACY, pickBase, planWal } from '../pitr-plan.ts';
import { stampNewProject } from '../../supabase/upgrade.ts';
import { agentConfig } from '../../lib/config.ts';
import { copyMailTemplates } from '../../supabase/mail-templates.ts';
import { copyStorageFiles } from '../../supabase/storage-bucket.ts';
import { DROP_ROLE, HBA, withoutFailover } from '../../failover/pg.ts';
import { ON_DISK, restoreFileTypes } from '../../supabase/storage-files.ts';
import { readVaultKey, vaultUnreadable, writeVaultKey } from '../../supabase/vault-key.ts';
import { listPitr, readManifest, otherProject, fullIdentity } from './status.ts';
import { keyIdOf, readMarker, dataDir, ARCHIVE, RESTORE_WAL, psql } from './common.ts';

const TEMPLATES = agentConfig().templates;

// Postgres wants "2026-12-09 10:39:27.9+00" in recovery_target_time (not the
// ISO "T…Z" form); the fraction of a second is kept (a moment at .900 is
// not .000: the commits in between belong to it).
export const recoveryTargetTime = (when: Date) => when.toISOString().replace('T', ' ').replace(/Z$/, '+00');

// A new project <target> = <source> at <time>, or (`latest`, an explicit
// choice) at the newest state its archive reaches. `generation`: the archive
// period to take it from, chosen explicitly (otherwise see chooseGenerations).
export async function pitrRestore(
  source: string,
  target: string,
  input: {
    time?: string;
    latest?: boolean;
    generation?: string;
    identity?: string;
    gwPort?: number;
    publicUrl?: string;
  },
) {
  const { s3 } = requireConfig();
  const src = projectDir(source);
  const dst = projectDir(target);
  if (!existsSync(path.join(src, '.env'))) throw new AgentError(404, `project ${source} not found`);
  if (existsSync(dst)) throw new AgentError(409, `project ${target} already exists`);
  const latest = input.latest === true;
  const when = latest ? new Date() : new Date(input.time ?? '');
  if (Number.isNaN(when.getTime())) throw new AgentError(400, 'invalid time');
  if (!Number.isInteger(input.gwPort)) throw new AgentError(400, 'invalid port');
  if (!/^https?:\/\/[^\s/']+$/.test(input.publicUrl ?? '')) throw new AgentError(400, 'invalid public URL');
  const l = await listPitr(source);
  // Hangar only ever writes WAL names there: anything else means someone else wrote to the bucket.
  if (l.unexpected.length)
    throw new AgentError(
      400,
      `unexpected object in the WAL archive: ${JSON.stringify(l.unexpected[0].slice(0, 80))}; restore refused`,
    );
  if (input.generation !== undefined && !(input.generation === LEGACY || GENERATION_RE.test(input.generation)))
    throw new AgentError(400, 'invalid archive period');
  const keyId = await keyIdOf(source);
  // The period the project archives into now (none when PITR is off). A
  // damaged marker leaves it unknown: the newest state then needs an
  // explicit period (chooseGenerations); a moment reads the bucket.
  let current: string | undefined;
  let currentUnknown = false;
  try {
    current = (await readMarker(source))?.generation;
  } catch {
    currentUnknown = true;
  }
  const chosen = chooseGenerations(l.generations, { explicit: input.generation, latest, current, currentUnknown });
  if ('error' in chosen) throw new AgentError(400, chosen.error);
  const explicit = !!input.generation;
  // The newest base (of the generations in question) that had FINISHED by
  // then. One that cannot be read, or (unless its period was chosen
  // explicitly) has incomplete identity, is not stepped over: refused.
  const bases = chosen.use.flatMap((g) => g.bases);
  let base;
  try {
    base = await pickBase(bases, when, async (b) => {
      const man = await readManifest(s3, b.prefix);
      if (otherProject(man, keyId)) return null;
      if (!explicit && !fullIdentity(man, keyId))
        throw new Error(
          `it was made before Hangar recorded which database and project a base backup belongs to; choose its archive period (${b.generation}) explicitly to use it`,
        );
      return man.finishedAt ?? null;
    });
  } catch (e) {
    throw new AgentError(409, `restore refused: ${(e as Error).message}`);
  }
  if (!base)
    throw new AgentError(
      400,
      `no base backup finished before ${when.toISOString()} (earliest started: ${bases.map((b) => b.startedAt).sort()[0] ?? 'none'})`,
    );
  const man = await readManifest(s3, base.prefix);
  const gen = chosen.use.find((g) => g.id === base.generation)!;
  const segSize = man.walSegSize ?? DEFAULT_SEG_SIZE;
  if (!man.startFile) throw new AgentError(400, `the base backup ${base.prefix} has no start WAL file in its manifest`);
  // Only this generation's WAL, from the base's first segment on, without
  // holes up to the moment: otherwise refused before anything is made.
  const plan = planWal(gen.wal, man.startFile, { when: latest ? null : when, segSize });
  if ('error' in plan) {
    const closed = !latest && gen.id !== current && gen.wal.length > 0;
    throw new AgentError(
      400,
      closed
        ? `the archive of that period ends at ${gen.wal.at(-1)!.ModTime} (point-in-time recovery was off after it, or the database was replaced): ${when.toISOString()} cannot be reached; choose an earlier moment`
        : plan.error,
    );
  }

  return withLock(target, () =>
    withIdentity(input.identity ?? '', async (idFile) => {
      const report: string[] = [
        `base backup ${base.startedAt} (finished ${base.finishedAt}) of the archive period ${gen.id}${explicit ? ' (chosen explicitly)' : ''}`,
      ];
      // A base whose manifest says it carries Vault's key: read and checked
      // before anything is made (missing or not valid fails the copy).
      const baseVaultKey = man.vaultKey === true ? await declaredVaultKey(s3, idFile, base.prefix) : null;
      try {
        await fs.mkdir(dst, { recursive: true, mode: 0o700 });
        await fs.cp(path.join(TEMPLATES, 'supabase/upstream'), dst, { recursive: true });
        await fs.rm(path.join(dst, 'volumes/functions/hello'), { recursive: true, force: true });
        await fs.copyFile(path.join(TEMPLATES, 'supabase/hangar.override.yml'), path.join(dst, 'hangar.override.yml'));
        await run('chmod', ['-R', 'a+rX', dst]);
        await fs.chmod(dst, 0o700);
        await fs.rm(path.join(dst, '.env.example'), { force: true });
        await stampNewProject(target);
        // Same keys as the source: the roles' passwords live in the database.
        const env = patchEnv(await fs.readFile(path.join(src, '.env'), 'utf8'), {
          COMPOSE_FILE: COMPOSE_FILES, // the original may be protected by failover, the copy is not
          ...ON_DISK, // never the bucket of the original
          ...urlValues(input.publicUrl!),
          API_GW_HTTP_PORT: String(input.gwPort),
          KONG_HTTP_PORT: String(input.gwPort),
          HANGAR_GW_PORT: String(input.gwPort),
          HANGAR_SLUG: target,
          COMPOSE_PROJECT_NAME: `hangar-${target}`,
          POOLER_TENANT_ID: target,
          STUDIO_DEFAULT_PROJECT: target,
        });
        await fs.writeFile(path.join(dst, '.env'), env, { mode: 0o600 });
        // Before anything starts: this .env may already turn their file server on.
        await copyMailTemplates(src, dst);

        const data = dataDir(target);
        await fs.mkdir(data, { recursive: true });
        // gunzip | tar and cat > file, without a shell.
        await download(
          s3,
          idFile,
          `${base.prefix}/base.tar.gz.age`,
          pipeTo(spawnLogged('gunzip', ['-c']), spawnLogged('tar', ['-C', data, '-xf', '-'])),
        );
        await fs.rm(path.join(data, 'backup_label'), { force: true });
        await download(s3, idFile, `${base.prefix}/label.age`, spawnToFile('cat', [], path.join(data, 'backup_label')));
        const label = await fs.readFile(path.join(data, 'backup_label'), 'utf8');
        const startFile = /\(file ([0-9A-F]{24})\)/.exec(label)?.[1];
        if (!startFile) throw new Error('backup label has no start WAL file');
        if (startFile !== man.startFile)
          throw new Error(`the backup label starts at ${startFile}, its manifest at ${man.startFile}`);
        const st = await fs.stat(path.join(data, 'PG_VERSION'));
        await fs.rm(path.join(data, ARCHIVE), { recursive: true, force: true });
        const walDir = path.join(data, RESTORE_WAL);
        // A fresh folder: never one (or a link) that came out of the base tarball.
        await fs.rm(walDir, { recursive: true, force: true });
        await fs.mkdir(walDir, { mode: 0o700 });
        // WAL from the base backup's start up to a little after the moment
        // (by upload time, which can lag behind when shipping was held up:
        // what is left out here is fetched if the replay runs short).
        let later = plan.later;
        const fetch = async (names: string[]) => {
          for (const name of names)
            await download(
              s3,
              idFile,
              `${gen.prefix}/wal/${name}.gz.age`,
              spawnToFile('gunzip', ['-c'], inside(walDir, name)),
            );
        };
        await fetch(plan.fetch);
        report.push(`${plan.fetch.length} WAL file(s)`);
        const conf = [
          '',
          `restore_command = 'cp /var/lib/postgresql/data/${RESTORE_WAL}/%f %p'`,
          ...(latest ? [] : [`recovery_target_time = '${recoveryTargetTime(when)}'`]),
          `recovery_target_action = 'promote'`,
          `archive_mode = 'off'`,
          '',
        ].join('\n');
        const auto = path.join(data, 'postgresql.auto.conf');
        await fs.writeFile(auto, withoutFailover(await fs.readFile(auto, 'utf8')) + conf);
        await fs.rm(path.join(data, HBA), { force: true });
        await fs.writeFile(path.join(data, 'recovery.signal'), '');
        await run('chown', ['-R', `${st.uid}:${st.gid}`, data]);

        await runOk('docker', ['compose', 'up', '-d', 'db'], { cwd: dst, timeoutMs: 300_000 });
        let done = false;
        for (let i = 0; i < 720 && !done; i++) {
          await new Promise((r) => setTimeout(r, 5000));
          const q = await run(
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
              'select pg_is_in_recovery()',
            ],
            { cwd: dst, timeoutMs: 30_000 },
          );
          if (q.code === 0 && q.stdout.trim() === 'f') done = true;
          const s = (await status(target)).services.find((x) => x.service === 'db');
          if (s && s.state !== 'running' && i > 6) {
            const logs = await run('docker', ['compose', 'logs', '--tail', '30', 'db'], {
              cwd: dst,
              timeoutMs: 30_000,
            });
            const text = logs.stdout + logs.stderr;
            if (!latest && /recovery ended before configured recovery target was reached/.test(text)) {
              await runOk('docker', ['compose', 'stop', 'db'], { cwd: dst, timeoutMs: 120_000 });
              // WAL left out by upload time first: replay on with the same target.
              if (later.length) {
                await fetch(later);
                report.push(`${later.length} more WAL file(s) (uploaded late)`);
                later = [];
                await run('chown', ['-R', `${st.uid}:${st.gid}`, walDir]);
                await runOk('docker', ['compose', 'up', '-d', 'db'], { cwd: dst, timeoutMs: 300_000 });
                i = 0;
                continue;
              }
              // Nothing archived shows a change after the moment (the WAL
              // fetched is one unbroken run): the newest archived state may
              // be older than it (WAL not uploaded yet), so it is not taken
              // in its place without being asked for.
              throw new AgentError(
                400,
                `the archive has no change after ${when.toISOString()} yet, so that moment cannot be confirmed: wait a few minutes and try again, or restore the newest archived state`,
              );
            }
            throw new Error(`recovery failed (the database log is in the agent log)\n--- db log ---\n${tail(text, 8)}`);
          }
        }
        if (!done) throw new Error('recovery did not finish in an hour');
        const at = (await psql(target, `select coalesce(pg_last_xact_replay_timestamp()::text, now()::text)`)).trim();
        report.push(
          latest
            ? `recovered to the newest archived moment of that period (${at})`
            : `recovered to ${when.toISOString()}`,
        );
        for (const k of [
          'restore_command',
          'recovery_target_time',
          'recovery_target_action',
          'archive_mode',
          'archive_command',
          'archive_timeout',
        ])
          await psql(target, `alter system reset ${k}`);
        await psql(target, DROP_ROLE);
        await fs.rm(walDir, { recursive: true, force: true });

        // Vault's key: the replay does not use it, but the copy's database
        // made a new one on its first start, and with that one Vault's
        // secrets cannot be read. It goes in before the copy serves anyone.
        // A base without it (from before bases carried it, or made while the
        // project had none): the source's key as it is now (the same
        // project), when its database runs.
        let vaultKey: string | null = null;
        let vaultWhy: string;
        if (baseVaultKey) {
          vaultKey = baseVaultKey;
          vaultWhy = "even with the base backup's Vault key";
        } else {
          vaultKey = await readVaultKey(src);
          const none =
            man.vaultKey === false
              ? 'the base backup carries no Vault key (the project had none to carry when it was made)'
              : "the base backup does not carry Vault's key (made by an older Hangar)";
          vaultWhy = vaultKey
            ? `${none}, and the source's key as it is now does not fit`
            : `${none}, and the source's key could not be read (is its database running?)`;
        }
        if (vaultKey) {
          // Restarts the database: the settings reset above take effect too.
          await writeVaultKey(dst, vaultKey);
          report.push(baseVaultKey ? "Vault's key restored" : "Vault's key taken from the source as it is now");
        }

        // Files and functions as they are now in the source.
        // By the copy's database: the source's may be what is broken.
        await copyStorageFiles(src, dst, dst);
        for (const e of (
          await fs.readdir(path.join(src, 'volumes/functions'), { withFileTypes: true }).catch(() => [])
        ).filter((e) => e.isDirectory() && e.name !== 'main'))
          await runOk('cp', [
            '-a',
            path.join(src, 'volumes/functions', e.name),
            path.join(dst, 'volumes/functions', e.name),
          ]);
        if (existsSync(path.join(src, 'functions.env')))
          await runOk('cp', ['-a', path.join(src, 'functions.env'), path.join(dst, 'functions.env')]);
        report.push('Storage files, Edge Functions and Auth e-mail templates copied from the source as they are now');

        if (!vaultKey) await runOk('docker', ['compose', 'restart', 'db'], { cwd: dst, timeoutMs: 300_000 });
        await runOk('docker', ['compose', 'up', '-d', '--wait', '--wait-timeout', '300'], {
          cwd: dst,
          timeoutMs: 600_000,
        });
        await restoreFileTypes(dst).catch((e: Error) =>
          report.push(`warning: the types of the Storage files could not be restored: ${e.message}`),
        );
        const vault = await vaultUnreadable(dst, vaultWhy);
        if (vault) report.push(`warning: ${vault}`);
        return { slug: target, report, recoveredTo: latest ? at : when.toISOString() };
      } catch (e) {
        await run('docker', ['compose', '--profile', '*', 'down', '-v', '--remove-orphans'], {
          cwd: dst,
          timeoutMs: 300_000,
        });
        await fs.rm(dst, { recursive: true, force: true });
        throw e instanceof AgentError ? e : new AgentError(500, (e as Error).message);
      }
    }),
  );
}
