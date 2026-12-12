// Vault's key. Supabase's Postgres image encrypts Vault's secrets (and
// pgsodium's keys) with a root key that is not in the database: its getkey
// script reads it from /etc/postgresql-custom/pgsodium_root.key, in the
// project's db-config volume, and makes a new random one when the file is
// missing. A pg_dump carries the encrypted secrets but not that key, so a
// restore into a new project (a move, a restore from a backup, disaster
// recovery) came back with secrets nobody can decrypt. A project backup
// therefore carries the key (vault-key.age, encrypted like everything else),
// and a restore puts it in place before the database comes in.

import { run, runOk, tail } from './exec.ts';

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
}
