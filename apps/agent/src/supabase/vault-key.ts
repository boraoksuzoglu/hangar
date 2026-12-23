// Vault's key. Supabase's Postgres image encrypts Vault's secrets (and
// pgsodium's keys) with a root key that is not in the database: its getkey
// script reads it from /etc/postgresql-custom/pgsodium_root.key, in the
// project's db-config volume, and makes a new random one when the file is
// missing. A pg_dump carries the encrypted secrets but not that key, so a
// restore into a new project (a move, a restore from a backup, disaster
// recovery, a clone, a point-in-time copy) came back with secrets nobody
// can decrypt. A project backup and a PITR base backup therefore carry the
// key (vault-key.age, encrypted like everything else); a restore, a clone
// and a point-in-time copy put the source's key in place before the copy is
// used, and say so when they could not. A key that is missing or cannot be
// read is not taken for "no key": a backup then fails unless Vault is
// confirmed to hold no secret, the
// manifest says whether the key is in it, and a restore or a verification
// of a backup that says so fails when the key is missing or not valid.

import path from 'node:path';
import { run, runOk, tail } from '../lib/exec.ts';

export const VAULT_KEY_FILE = '/etc/postgresql-custom/pgsodium_root.key';
export const VAULT_KEY_OBJECT = 'vault-key.age';

/** The root key as the image writes it (64 hex digits), or null for anything else. */
export function parseVaultKey(text: string): string | null {
  const k = text.trim();
  return /^[0-9a-f]{64}$/i.test(k) ? k : null;
}

/** The project's key, read from its running db container; null when it has none (or not one this code knows). */
export async function readVaultKey(dir: string): Promise<string | null> {
  const r = await run('docker', ['compose', 'exec', '-T', 'db', 'cat', VAULT_KEY_FILE], {
    cwd: dir,
    timeoutMs: 60_000,
  });
  return r.code === 0 ? parseVaultKey(r.stdout) : null;
}

export type VaultKeyProbe = { state: 'present'; key: string } | { state: 'absent' } | { state: 'failed'; why: string };

/**
 * The project's key for a backup, read from its running db container, with
 * why not when there is none: `absent` only when the container answered and
 * its key folder has no key file (an image without one); a Docker error, a
 * timeout, an unreadable file or one that does not hold a key is `failed`.
 */
export async function probeVaultKey(dir: string): Promise<VaultKeyProbe> {
  const r = await run('docker', ['compose', 'exec', '-T', 'db', 'cat', VAULT_KEY_FILE], {
    cwd: dir,
    timeoutMs: 60_000,
  });
  if (r.code === 0) {
    const key = parseVaultKey(r.stdout);
    return key ? { state: 'present', key } : { state: 'failed', why: 'is not a key this Hangar knows (64 hex digits)' };
  }
  const folder = path.posix.dirname(VAULT_KEY_FILE);
  const ls = await run('docker', ['compose', 'exec', '-T', 'db', 'ls', '-A1', folder], { cwd: dir, timeoutMs: 60_000 });
  if (
    ls.code === 0 &&
    !ls.stdout
      .split('\n')
      .map((l) => l.trim())
      .includes(path.posix.basename(VAULT_KEY_FILE))
  )
    return { state: 'absent' };
  return { state: 'failed', why: `could not be read (${tail(r.stderr, 2) || `exit ${r.code}`})` };
}

/** How many secrets Vault holds (0 without Vault); null when that cannot be told. */
export async function vaultSecretCount(dir: string): Promise<number | null> {
  const q = (sql: string) =>
    run('docker', ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-tAc', sql], {
      cwd: dir,
      timeoutMs: 300_000,
    });
  const has = await q(`select to_regclass('vault.secrets') is not null`);
  if (has.code !== 0) return null;
  if (has.stdout.trim() === 'f') return 0;
  if (has.stdout.trim() !== 't') return null;
  const n = await q('select count(*) from vault.secrets');
  return n.code === 0 && /^\d+$/.test(n.stdout.trim()) ? Number(n.stdout.trim()) : null;
}

/**
 * The key a backup (or a PITR base backup) must carry: the key, or null
 * when there is nothing to carry: no key (no key file, or one that could
 * not be read) AND Vault confirmed to hold no secret. Without a key while
 * Vault holds secrets, or when that cannot be told, it throws: such a
 * backup would bring the secrets back unreadable, and a last backup before
 * a delete must not pass for a complete one. A missing key file is not
 * enough on its own: a running Postgres keeps the key it loaded at start,
 * so its secrets still decrypt there although the file is gone.
 */
export async function captureVaultKey(dir: string): Promise<string | null> {
  const p = await probeVaultKey(dir);
  if (p.state === 'present') return p.key;
  const n = await vaultSecretCount(dir);
  if (n === 0) return null;
  const why = p.state === 'absent' ? 'is missing' : p.why;
  throw new Error(
    `Vault's key (${VAULT_KEY_FILE}) ${why}, and ${n === null ? 'it could not be checked whether Vault holds secrets' : `Vault holds ${n} secret(s)`}: a backup without the key would bring them back unreadable, so this backup is not made`,
  );
}

/**
 * Whether a backup's manifest says it carries Vault's key: its `vaultKey`
 * field, or (backups made before the field) the object in its list.
 */
export function vaultKeyDeclared(man: { vaultKey?: unknown; objects?: unknown }): boolean {
  if (man.vaultKey === true) return true;
  const o = man.objects;
  return !!o && typeof o === 'object' && !Array.isArray(o) && VAULT_KEY_OBJECT in o;
}

/**
 * Puts the key into the project's running db container, in place of the one
 * it made on its first start, and restarts the database so that Postgres
 * loads it (pgsodium and Vault read it once, when the server starts). The
 * file is written in place (its owner and mode stay what the image gave it).
 */
export async function writeVaultKey(dir: string, text: string) {
  const key = parseVaultKey(text);
  if (!key) throw new Error(`the backup's Vault key (${VAULT_KEY_OBJECT}) is not valid`);
  const has = await run('docker', ['compose', 'exec', '-T', 'db', 'test', '-f', VAULT_KEY_FILE], {
    cwd: dir,
    timeoutMs: 60_000,
  });
  if (has.code !== 0)
    throw new Error(`the new database has no Vault key file to replace (${VAULT_KEY_FILE}): ${tail(has.stderr, 2)}`);
  await runOk('docker', ['compose', 'exec', '-T', 'db', 'dd', `of=${VAULT_KEY_FILE}`, 'status=none'], {
    cwd: dir,
    input: key,
    timeoutMs: 60_000,
  });
  await runOk('docker', ['compose', 'restart', 'db'], { cwd: dir, timeoutMs: 300_000 });
  await dbReady(dir);
}

/** Waits until the project's Postgres answers a query (a restart is not "up" yet). */
export async function dbReady(dir: string, tries = 60, pauseMs = 2000) {
  for (let i = 0; i < tries; i++) {
    const r = await run(
      'docker',
      ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'template1', '-tAc', 'select 1'],
      { cwd: dir, timeoutMs: 15_000 },
    );
    if (r.code === 0 && r.stdout.trim() === '1') return;
    await new Promise((res) => setTimeout(res, pauseMs));
  }
  throw new Error(`Postgres did not accept connections in ${Math.round((tries * pauseMs) / 1000)} seconds`);
}

/**
 * Vault's secrets on a copied project must decrypt: they are encrypted with
 * a key that lives outside the database, so rows can come back that no one
 * can read. `why`: what the copy did about the key, said when they do not.
 * Null when they decrypt (or there are none), else why not.
 */
export async function vaultUnreadable(dir: string, why: string): Promise<string | null> {
  const q = (sql: string) =>
    run('docker', ['compose', 'exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-tAc', sql], {
      cwd: dir,
      timeoutMs: 300_000,
    });
  const has = await q(`select to_regclass('vault.secrets') is not null`);
  if (has.code !== 0) return `could not check Vault: ${tail(has.stderr, 3)}`;
  if (has.stdout.trim() !== 't') return null;
  const n = await q('select count(*) from vault.secrets');
  if (n.code !== 0) return `could not count Vault's secrets: ${tail(n.stderr, 3)}`;
  if (n.stdout.trim() === '0') return null;
  const bad = await q('select count(*) from vault.decrypted_secrets where decrypted_secret is null');
  if (bad.code !== 0 || bad.stdout.trim() !== '0')
    return `Vault's ${n.stdout.trim()} secret(s) cannot be decrypted on the copy (${why})${bad.code !== 0 ? `: ${tail(bad.stderr, 2)}` : ''}`;
  return null;
}
