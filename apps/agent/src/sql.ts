// SQL and type generation for the MCP, through the project's own
// postgres-meta behind its gateway (/pg/, service key, localhost only).
// The database password and crypto key never leave the agent.
//
// Read-only queries run as Postgres' supabase_read_only_user, one statement
// only, inside BEGIN READ ONLY … ROLLBACK (sql-guard.ts). The role's
// default_transaction_read_only = on alone would not hold: a
// multi-statement string could COMMIT and start a read-write transaction.
// Note: the role can read every table (RLS does not apply to it).

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { run, tail } from './exec.ts';
import { parseEnv, patchEnv } from './project-env.ts';
import { AgentError, projectDir, ensureMeta } from './projects.ts';
import { readOnlyStatement, wrapReadOnly } from './sql-guard.ts';

const SPLINTER =
  process.env.HANGAR_SPLINTER_SQL ?? path.resolve(import.meta.dirname, '../../../templates/splinter/splinter.sql');
const MAX_RESULT_BYTES = 5 * 1024 * 1024;

async function env(slug: string) {
  try {
    return parseEnv(await fs.readFile(path.join(projectDir(slug), '.env'), 'utf8'));
  } catch {
    throw new AgentError(404, `project ${slug} not found`);
  }
}

// crypto-js compatible AES ("Salted__" + EVP_BytesToKey/MD5), which is what
// postgres-meta expects in the x-connection-encrypted header.
export function cryptoJsEncrypt(plaintext: string, passphrase: string): string {
  const salt = crypto.randomBytes(8);
  let derived = Buffer.alloc(0);
  let prev = Buffer.alloc(0);
  while (derived.length < 48) {
    prev = crypto
      .createHash('md5')
      .update(Buffer.concat([prev, Buffer.from(passphrase), salt]))
      .digest();
    derived = Buffer.concat([derived, prev]);
  }
  const cipher = crypto.createCipheriv('aes-256-cbc', derived.subarray(0, 32), derived.subarray(32, 48));
  return Buffer.concat([Buffer.from('Salted__'), salt, cipher.update(plaintext, 'utf8'), cipher.final()]).toString(
    'base64',
  );
}

const readOnlyReady = new Set<string>();

async function ensureReadOnlyUser(slug: string): Promise<string> {
  const file = path.join(projectDir(slug), '.env');
  let text = await fs.readFile(file, 'utf8');
  let pw = parseEnv(text).get('HANGAR_READONLY_PASSWORD');
  if (!pw) {
    pw = crypto.randomBytes(24).toString('hex');
    text = patchEnv(text, { HANGAR_READONLY_PASSWORD: pw });
    const tmp = `${file}.tmp-${process.pid}`;
    await fs.writeFile(tmp, text, { mode: 0o600 });
    await fs.rename(tmp, file);
    readOnlyReady.delete(slug);
  }
  if (!readOnlyReady.has(slug)) {
    // Sent on stdin, so the password is not on any command line.
    const sql = `alter role supabase_read_only_user with login password '${pw}';
alter role supabase_read_only_user set default_transaction_read_only = on;
`;
    const r = await run(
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
        '-v',
        'ON_ERROR_STOP=1',
        '-q',
        '-f',
        '-',
      ],
      {
        cwd: projectDir(slug),
        input: sql,
        timeoutMs: 30_000,
      },
    );
    if (r.code !== 0) throw new AgentError(500, `could not prepare the read-only user: ${tail(r.stderr)}`);
    readOnlyReady.add(slug);
  }
  return pw;
}

async function pgMeta(
  slug: string,
  p: string,
  init: { method: string; body?: unknown; headers?: Record<string, string>; text?: boolean },
) {
  const e = await env(slug);
  await ensureMeta(slug);
  const key = e.get('SERVICE_ROLE_KEY') ?? '';
  const res = await fetch(`http://127.0.0.1:${e.get('HANGAR_GW_PORT')}/pg${p}`, {
    method: init.method,
    headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await res.text();
  if (text.length > MAX_RESULT_BYTES)
    throw new AgentError(413, `result is larger than ${MAX_RESULT_BYTES} bytes; add a LIMIT`);
  if (init.text && res.ok) return text;
  let json: any;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    throw new AgentError(502, `postgres-meta returned ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    const msg = json?.formattedError ?? json?.error ?? json?.message ?? `postgres-meta ${res.status}`;
    throw new AgentError(400, typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  return json;
}

export async function executeSql(slug: string, input: { query?: unknown; parameters?: unknown; readOnly?: unknown }) {
  if (typeof input.query !== 'string' || !input.query.trim()) throw new AgentError(400, 'query is required');
  const body: { query: string; parameters?: unknown[] } = { query: input.query };
  // An empty list would make node-postgres use the simple protocol anyway.
  if (Array.isArray(input.parameters) && input.parameters.length) body.parameters = input.parameters;
  const headers: Record<string, string> = {};
  if (input.readOnly === true) {
    // With parameters: the extended protocol (one statement, its own read-only transaction).
    body.query = body.parameters ? readOnlyStatement(input.query) : wrapReadOnly(input.query);
    const e = await env(slug);
    const pw = await ensureReadOnlyUser(slug);
    const conn = `postgresql://supabase_read_only_user:${pw}@${e.get('POSTGRES_HOST') ?? 'db'}:${e.get('POSTGRES_PORT') ?? '5432'}/${e.get('POSTGRES_DB') ?? 'postgres'}`;
    headers['x-connection-encrypted'] = cryptoJsEncrypt(conn, (await env(slug)).get('PG_META_CRYPTO_KEY') ?? '');
  }
  return { rows: await pgMeta(slug, '/query', { method: 'POST', body, headers }) };
}

export async function generateTypes(slug: string, schemas: string[]) {
  const e = await env(slug);
  const list = schemas.length ? schemas : (e.get('PGRST_DB_SCHEMAS') ?? 'public').split(',').map((s) => s.trim());
  if (list.some((s) => !/^[A-Za-z_][A-Za-z0-9_$]*$/.test(s))) throw new AgentError(400, 'invalid schema name');
  const types = await pgMeta(slug, `/generators/typescript?included_schemas=${encodeURIComponent(list.join(','))}`, {
    method: 'GET',
    text: true,
  });
  return { types };
}

export async function lints(slug: string) {
  const e = await env(slug);
  const schemas = (e.get('PGRST_DB_SCHEMAS') ?? 'public').replace(/'/g, '');
  const sql = `select pg_catalog.set_config('pgrst.db_schemas', '${schemas}', true);\n${await fs.readFile(SPLINTER, 'utf8')}`;
  return { rows: await pgMeta(slug, '/query', { method: 'POST', body: { query: sql } }) };
}
