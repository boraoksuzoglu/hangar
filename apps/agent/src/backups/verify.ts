// Backup verification: does the newest backup really open?
//
// Project backups are restored into a throwaway Postgres container (the
// Supabase image, no network, removed afterwards) and the row counts are
// compared with the counts taken when the backup was made. The Storage and
// config archives are listed. Service backups are decrypted and their
// format checked (tar listing, pg_dump header, Redis/MongoDB magic bytes);
// so are the archives of apps' persistent folders.
// Vault's key, when the manifest says the backup has it, must decrypt and be
// a key.
// Nothing touches the running projects.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { run, runOk } from '../lib/exec.ts';
import { composeImages } from '../supabase/upgrade.ts';
import { COUNT_SQL } from '../supabase/counts.ts';
import { checkPgRestore } from './pg-restore-check.ts';
import { AgentError } from '../supabase/projects.ts';
import { SQL_DUMP_END } from '../services/services.ts';
import {
  backupCounts,
  declaredVaultKey,
  download,
  rcloneEnv,
  REMOTE,
  requireConfig,
  spawnLogged,
  withIdentity,
} from './backup.ts';
import { vaultKeyDeclared } from '../supabase/vault-key.ts';
import { manifestObjectNames } from '../lib/safe-names.ts';
import { folderManifest, FOLDERS_SOURCE_RE } from '../apps/folders.ts';
import { agentConfig } from '../lib/config.ts';

const TEMPLATES = agentConfig().templates;

export type Check = { name: string; ok: boolean; detail: string };

export async function pgImage() {
  const text = await fs.readFile(path.join(TEMPLATES, 'supabase/upstream/docker-compose.yml'), 'utf8');
  const img = composeImages(text).db;
  if (!img) throw new AgentError(500, 'no database image in the Supabase template');
  return img;
}

async function manifestOf(prefix: string) {
  const { s3 } = requireConfig();
  const r = await run('rclone', ['cat', `${REMOTE}:${s3.bucket}/${prefix}/manifest.json`], {
    timeoutMs: 60_000,
    env: rcloneEnv(s3),
  });
  if (r.code !== 0) throw new AgentError(404, `no manifest at ${prefix}`);
  return JSON.parse(r.stdout) as {
    objects: Record<string, number>;
    counts?: unknown;
    template?: string;
    createdAt?: string;
    vaultKey?: unknown;
  };
}

// By the file's name; a compressed one is looked at once unpacked. Redis goes
// first: its file is called dump.rdb.
const MAGIC: [RegExp, string, (h: Buffer) => boolean][] = [
  [/\.rdb/, 'Redis RDB', (h) => h.subarray(0, 5).toString() === 'REDIS'],
  [/dump/, 'pg_dump', (h) => h.subarray(0, 5).toString() === 'PGDMP'],
  [/archive|mongo/, 'mongodump', (h) => h.length >= 4 && h.readUInt32LE(0) === 0x8199e26d],
];

/** What a backup file must be (undefined: not known), and whether these first bytes are that. */
export function dumpFormat(name: string, head: Buffer): { format: string; ok: boolean } | undefined {
  const m = MAGIC.find(([re]) => re.test(name));
  return m && { format: m[1], ok: m[2](head) };
}

// Decrypt an object and look at it: a tar listing, or size + first bytes.
async function checkObject(idFile: string, key: string, name: string): Promise<Check> {
  const { s3 } = requireConfig();
  const tar = name.endsWith('.tar.age');
  const sql = name.endsWith('.sql.gz.age');
  const gz = name.endsWith('.gz.age');
  const sink = tar ? spawnLogged('tar', ['-tf', '-']) : gz ? spawnLogged('gzip', ['-dc']) : spawnLogged('cat', []);
  let end = '';
  let head = Buffer.alloc(0);
  let bytes = 0;
  sink.child.stdout!.on('data', (c: Buffer) => {
    if (head.length < 16) head = Buffer.concat([head, c]).subarray(0, 16);
    bytes += c.length;
    if (sql) end = (end + c.subarray(-200)).slice(-200);
  });
  try {
    await download(s3, idFile, key, sink);
  } catch (e) {
    return { name, ok: false, detail: (e as Error).message.slice(0, 300) };
  }
  if (tar) return { name, ok: true, detail: 'the archive opens' };
  const m = dumpFormat(name, head);
  if (bytes === 0) return { name, ok: false, detail: 'empty' };
  if (sql && !SQL_DUMP_END.test(end)) return { name, ok: false, detail: 'the SQL dump is not complete' };
  if (m && !m.ok) return { name, ok: false, detail: `not in ${m.format} format` };
  return { name, ok: true, detail: `${(bytes / 1e6).toFixed(1)} MB${m ? `, ${m.format}` : ''}` };
}

async function tarCount(idFile: string, key: string): Promise<number> {
  const { s3 } = requireConfig();
  const sink = spawnLogged('tar', ['-tvf', '-']);
  let listing = '';
  sink.child.stdout!.on('data', (d) => (listing += d));
  await download(s3, idFile, key, sink);
  return listing.split('\n').filter((l) => l.startsWith('-')).length;
}

export async function verifyProjectBackup(input: { source?: string; identity?: string }) {
  const source = input.source ?? '';
  if (!/^[a-z][a-z0-9-]{1,30}[a-z0-9]\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/.test(source))
    throw new AgentError(400, 'invalid backup source');
  const { s3 } = requireConfig();
  const man = await manifestOf(source);
  const started = Date.now();
  const checks: Check[] = [];
  const name = `hangar-verify-${randomBytes(4).toString('hex')}`;
  return withIdentity(input.identity ?? '', async (idFile) => {
    // The key a restore would put in place: declared, so it must be there.
    if (vaultKeyDeclared(man))
      try {
        await declaredVaultKey(s3, idFile, source);
        checks.push({ name: 'vault key', ok: true, detail: "Vault's key is present" });
      } catch (e) {
        checks.push({ name: 'vault key', ok: false, detail: (e as Error).message.slice(0, 300) });
      }
    const image = await pgImage();
    try {
      await runOk(
        'docker',
        [
          'run',
          '-d',
          '--name',
          name,
          '--network',
          'none',
          '--memory',
          '1g',
          '-e',
          `POSTGRES_PASSWORD=${randomBytes(16).toString('hex')}`,
          image,
        ],
        { timeoutMs: 600_000 },
      );
      let ready = false;
      for (let i = 0; i < 120 && !ready; i++) {
        ready =
          (
            await run('docker', ['exec', name, 'pg_isready', '-U', 'supabase_admin', '-h', 'localhost'], {
              timeoutMs: 10_000,
            })
          ).code === 0;
        if (!ready) await new Promise((r) => setTimeout(r, 2000));
      }
      // The image's init scripts run before the final start; wait for them.
      await new Promise((r) => setTimeout(r, 5000));
      if (!ready) throw new Error('Postgres did not start');
      const exec = (args: string[]) => spawnLogged('docker', ['exec', '-i', name, ...args]);
      if ('roles.sql.age' in man.objects)
        await download(
          s3,
          idFile,
          `${source}/roles.sql.age`,
          exec(['psql', '-U', 'supabase_admin', '-h', 'localhost', '-d', 'postgres', '-q']),
          true,
        );
      await runOk(
        'docker',
        [
          'exec',
          name,
          'psql',
          '-U',
          'supabase_admin',
          '-h',
          'localhost',
          '-d',
          'template1',
          '-qc',
          'drop database postgres with (force)',
        ],
        { timeoutMs: 120_000 },
      );
      const restore = spawnLogged(
        'docker',
        ['exec', '-i', name, 'pg_restore', '-U', 'supabase_admin', '-h', 'localhost', '-d', 'template1', '--create'],
        { okCodes: [0, 1], stderrMax: 5_000_000 },
      );
      try {
        await download(s3, idFile, `${source}/db.dump.age`, restore, true);
      } catch (e) {
        checks.push({ name: 'database', ok: false, detail: (e as Error).message.slice(0, 300) });
        throw e;
      }
      // The same acceptance as a real restore (restore.ts restoreProject).
      const problems = checkPgRestore(restore.err.s, { supabase: true, exitCode: restore.exit.code });
      if (problems.critical.length)
        checks.push({
          name: 'pg_restore',
          ok: false,
          detail:
            `${problems.critical.length} error(s) on the data (a real restore would fail): ${problems.critical.slice(0, 3).join('; ')}`.slice(
              0,
              600,
            ),
        });
      const r = await run(
        'docker',
        ['exec', name, 'psql', '-U', 'supabase_admin', '-h', 'localhost', '-d', 'postgres', '-tAc', COUNT_SQL],
        { timeoutMs: 30 * 60_000 },
      );
      if (r.code !== 0) {
        checks.push({ name: 'database', ok: false, detail: `not restored: ${r.stderr.slice(-300)}` });
      } else {
        const got = JSON.parse(r.stdout.trim() || '{}') as Record<string, number>;
        // Counts the backup declares but that cannot be read fail the check
        // (a restore would fail on them too); only a backup from before
        // counts were written has none.
        let want: Record<string, number> | null = null;
        let unreadable = '';
        try {
          want = await backupCounts(s3, idFile, source, man);
        } catch (e) {
          unreadable = (e as Error).message;
        }
        const tables = Object.keys(got).length;
        const rows = Object.values(got).reduce((a, b) => a + Number(b), 0);
        if (unreadable)
          checks.push({ name: 'database', ok: false, detail: `restored, but ${unreadable}`.slice(0, 600) });
        else if (!want)
          checks.push({
            name: 'database',
            ok: true,
            detail: `restored: ${tables} tables, ${rows} rows; this backup has no counts to compare with`,
          });
        else {
          // Writes during the backup can move a count a little.
          const diffs = Object.entries(want)
            .filter(([t, n]) => {
              const g = Number(got[t] ?? -1);
              return g < 0 || Math.abs(g - Number(n)) > Math.max(5, Number(n) * 0.01);
            })
            .map(([t, n]) => `${t}: ${n} in the backup, ${got[t] ?? 'none'} restored`);
          checks.push({
            name: 'database',
            ok: diffs.length === 0,
            detail: diffs.length
              ? `different: ${diffs.slice(0, 8).join('; ')}`
              : `restored: ${tables} tables, ${rows} rows; the counts match the backup`,
          });
        }
        const objects = Number(got['storage.objects'] ?? 0);
        try {
          const files = await tarCount(idFile, `${source}/storage.tar.age`);
          checks.push({ name: 'files', ok: files >= objects, detail: `${files} files, ${objects} Storage objects` });
        } catch (e) {
          checks.push({ name: 'files', ok: false, detail: (e as Error).message.slice(0, 300) });
        }
      }
      const cfg = spawnLogged('tar', ['-tf', '-']);
      let list = '';
      cfg.child.stdout!.on('data', (d) => (list += d));
      try {
        await download(s3, idFile, `${source}/config.tar.age`, cfg);
        checks.push({
          name: 'settings',
          ok: /(^|\n)(\.\/)?\.env(\n|$)/.test(list),
          detail: list.includes('.env') ? 'keys and settings present' : 'no .env',
        });
      } catch (e) {
        checks.push({ name: 'settings', ok: false, detail: (e as Error).message.slice(0, 300) });
      }
    } catch (e) {
      if (!checks.some((c) => !c.ok))
        checks.push({ name: 'verification', ok: false, detail: (e as Error).message.slice(0, 300) });
    } finally {
      await run('docker', ['rm', '-f', '-v', name], { timeoutMs: 120_000 });
    }
    return {
      source,
      ok: checks.length > 0 && checks.every((c) => c.ok),
      checks,
      durationMs: Date.now() - started,
      backupAt: man.createdAt ?? null,
    };
  });
}

export async function verifyServiceBackup(input: { source?: string; identity?: string }) {
  const source = input.source ?? '';
  if (!/^_services\/[a-z][a-z0-9-]{1,30}[a-z0-9]\/\d{4}-\d{2}-\d{2}\/\d{6}Z$/.test(source))
    throw new AgentError(400, 'invalid backup source');
  const man = await manifestOf(source);
  const started = Date.now();
  return withIdentity(input.identity ?? '', async (idFile) => {
    const checks: Check[] = [];
    for (const o of manifestObjectNames(man.objects)) checks.push(await checkObject(idFile, `${source}/${o}`, o));
    return {
      source,
      ok: checks.length > 0 && checks.every((c) => c.ok),
      checks,
      durationMs: Date.now() - started,
      backupAt: man.createdAt ?? null,
    };
  });
}

/** The persistent folders of an app: every archive decrypts and opens. */
export async function verifyFoldersBackup(input: { source?: string; identity?: string }) {
  const source = input.source ?? '';
  if (!FOLDERS_SOURCE_RE.test(source)) throw new AgentError(400, 'invalid backup source');
  const man = await folderManifest(source);
  const started = Date.now();
  return withIdentity(input.identity ?? '', async (idFile) => {
    const checks: Check[] = [];
    for (const f of man.folders)
      checks.push({ ...(await checkObject(idFile, `${source}/${f.object}`, f.object)), name: f.path });
    return {
      source,
      ok: checks.every((c) => c.ok),
      checks,
      durationMs: Date.now() - started,
      backupAt: man.createdAt ?? null,
    };
  });
}
