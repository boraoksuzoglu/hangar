// Was a pg_restore complete? pg_restore keeps going after an error and exits
// non-zero for harmless ones too (a comment on an extension, a grant to a
// role the new server does not have), so its exit code alone cannot tell.
// This reads its stderr: every error comes after the TOC entry it belongs to
// ("pg_restore: from TOC entry 4183; 0 29191 TABLE DATA public orders
// postgres"). An error on the user's data or schema (a table, its rows, an
// index, a constraint, a policy, a function...) is critical, and so is one
// on the rows of any table in Supabase's Auth, Storage and Vault schemas
// (users, identities, MFA factors, sessions, buckets, objects, secrets); any
// other error on Supabase's own schemas, or on a comment, grant or
// extension, is tolerated (reported as a warning). An error outside any TOC
// entry (a lost connection) and a pg_restore that did not finish are
// critical too. Pure: no I/O.

// Multi-word kinds first: "TABLE DATA" before "TABLE".
const KINDS = [
  'PUBLICATION TABLES IN SCHEMA',
  'MATERIALIZED VIEW DATA',
  'TEXT SEARCH CONFIGURATION',
  'TEXT SEARCH DICTIONARY',
  'TEXT SEARCH PARSER',
  'TEXT SEARCH TEMPLATE',
  'FOREIGN DATA WRAPPER',
  'DATABASE PROPERTIES',
  'PROCEDURAL LANGUAGE',
  'SEQUENCE OWNED BY',
  'MATERIALIZED VIEW',
  'PUBLICATION TABLE',
  'SUBSCRIPTION TABLE',
  'CHECK CONSTRAINT',
  'OPERATOR CLASS',
  'OPERATOR FAMILY',
  'SECURITY LABEL',
  'FOREIGN SERVER',
  'STATISTICS DATA',
  'FK CONSTRAINT',
  'EVENT TRIGGER',
  'FOREIGN TABLE',
  'ACCESS METHOD',
  'BLOB METADATA',
  'INDEX ATTACH',
  'LARGE OBJECT',
  'ROW SECURITY',
  'SEQUENCE SET',
  'TABLE ATTACH',
  'USER MAPPING',
  'DEFAULT ACL',
  'SHELL TYPE',
  'TABLE DATA',
  'PUBLICATION',
  'SUBSCRIPTION',
  'CONSTRAINT',
  'STATISTICS',
  'AGGREGATE',
  'COLLATION',
  'CONVERSION',
  'EXTENSION',
  'PROCEDURE',
  'TRANSFORM',
  'SEARCHPATH',
  'STDSTRINGS',
  'DATABASE',
  'ENCODING',
  'FUNCTION',
  'OPERATOR',
  'SEQUENCE',
  'TRIGGER',
  'COMMENT',
  'DEFAULT',
  'DOMAIN',
  'POLICY',
  'SCHEMA',
  'BLOBS',
  'INDEX',
  'TABLE',
  'BLOB',
  'CAST',
  'RULE',
  'TYPE',
  'VIEW',
  'ACL',
];

// What holds the user's data and schema: an error on one of these is a hole in the restore.
const CRITICAL = new Set([
  'TABLE',
  'TABLE DATA',
  'TABLE ATTACH',
  'INDEX',
  'INDEX ATTACH',
  'CONSTRAINT',
  'CHECK CONSTRAINT',
  'FK CONSTRAINT',
  'SEQUENCE',
  'SEQUENCE SET',
  'SEQUENCE OWNED BY',
  'DEFAULT',
  'ROW SECURITY',
  'POLICY',
  'VIEW',
  'MATERIALIZED VIEW',
  'MATERIALIZED VIEW DATA',
  'FUNCTION',
  'PROCEDURE',
  'AGGREGATE',
  'TRIGGER',
  'TYPE',
  'DOMAIN',
  'RULE',
  'BLOB',
  'BLOBS',
  'BLOB METADATA',
  'LARGE OBJECT',
  'DATABASE',
]);

// Schemas made and owned by Supabase's images (a fresh project has them):
// errors on their definitions are the image's business. The rows of the
// schemas below are the project's own records (DATA_SCHEMAS).
export const SUPABASE_SCHEMAS = new Set([
  'auth',
  'storage',
  'extensions',
  'graphql',
  'graphql_public',
  'realtime',
  '_realtime',
  'supabase_functions',
  'supabase_migrations',
  'vault',
  'pgsodium',
  'pgsodium_masks',
  'net',
  'cron',
  '_analytics',
  '_supavisor',
  'pgbouncer',
  'pgtle',
  'repack',
]);
// Every table's rows in these schemas: sign-ins, MFA factors, files and
// secrets. A restore that loses any of them is not a restore.
export const DATA_SCHEMAS = new Set(['auth', 'storage', 'vault']);

export type TocEntry = { kind: string; schema: string | null; name: string };

/** "4183; 0 29191 TABLE DATA public orders postgres" -> {kind, schema, name}; null if unreadable. */
export function parseTocEntry(text: string): TocEntry | null {
  const m = /^\d+;\s+\d+\s+\d+\s+(.*)$/.exec(text.trim());
  if (!m) return null;
  const rest = m[1];
  const kind = KINDS.find((k) => rest === k || rest.startsWith(`${k} `));
  if (!kind) return null;
  // <schema or -> <name...> <owner>; an entry without an owner ends in a space.
  const ownerless = /[ \t]$/.test(text);
  const words = rest.slice(kind.length).trim().split(/\s+/);
  if (words.length < 2) return null;
  const schema = words[0] === '-' ? null : words[0];
  const name = (ownerless ? words.slice(1) : words.slice(1, -1)).join(' ') || words[1];
  return { kind, schema, name };
}

// Strict acceptance (a move, whose original is the only other copy): the
// project's own access rules on Auth, Storage and Vault tables (an app's
// policy on storage.objects, its trigger on auth.users) and grants on its
// own tables must come back too.
const STRICT_DATA_KINDS = new Set(['POLICY', 'ROW SECURITY', 'TRIGGER', 'ACL']);

export type CheckOptions = { supabase: boolean; strict?: boolean };

/** Does an error on this entry leave a hole in the restored data or schema? */
export function isCritical(e: TocEntry, opts: CheckOptions): boolean {
  if (e.schema && /^pg_/.test(e.schema)) return false;
  if (opts.supabase && e.schema && SUPABASE_SCHEMAS.has(e.schema)) {
    if (!DATA_SCHEMAS.has(e.schema)) return false;
    return e.kind === 'TABLE DATA' || (!!opts.strict && STRICT_DATA_KINDS.has(e.kind));
  }
  return CRITICAL.has(e.kind) || (!!opts.strict && e.kind === 'ACL');
}

export type RestoreCheck = { critical: string[]; tolerated: string[] };

/**
 * The errors of one pg_restore run, split into critical and tolerated (as
 * "<entry>: <error>" lines). `finished`: pg_restore exited 0, or exited 1
 * after reporting its ignored errors; anything else (killed, out of memory,
 * cut off) is a critical problem of its own. `supabase`: the database of a
 * Supabase project (its own schemas' errors are tolerated).
 */
export function checkPgRestore(stderr: string, opts: CheckOptions & { exitCode: number | null }): RestoreCheck {
  const out: RestoreCheck = { critical: [], tolerated: [] };
  let entry: { text: string; parsed: TocEntry | null } | null = null;
  for (const line of stderr.split('\n')) {
    const toc = /^pg_restore: from TOC entry (.*)$/.exec(line);
    if (toc) {
      entry = { text: toc[1].trim(), parsed: parseTocEntry(toc[1]) };
      continue;
    }
    if (/^pg_restore: while [A-Z ]+:\s*$/.test(line)) {
      entry = null;
      continue;
    }
    const err = /^pg_restore: error: (.*)$/.exec(line);
    if (!err) continue;
    const where = entry?.parsed
      ? `${entry.parsed.kind} ${entry.parsed.schema ? `${entry.parsed.schema}.` : ''}${entry.parsed.name}`
      : (entry?.text ?? 'pg_restore');
    const text = `${where}: ${err[1].slice(0, 300)}`;
    if (entry?.parsed && !isCritical(entry.parsed, opts)) out.tolerated.push(text);
    else out.critical.push(text);
  }
  const finished =
    opts.exitCode === 0 ||
    (opts.exitCode === 1 && /^pg_restore: warning: errors ignored on restore: \d+/m.test(stderr));
  if (!finished) out.critical.push(`pg_restore did not finish (exit ${opts.exitCode ?? 'signal'})`);
  return out;
}

// A Supabase service on a newer image records its own schema migrations
// when it starts on the restored database: more rows there are not data.
// Only these tables, by schema and name (GoTrue, Storage, Realtime, the
// database webhooks, and the platform services' own schemas): a table of the
// project's (public.migrations, a supabase_migrations history) must match.
// counts.ts counts auth and storage of these; the others are listed in case
// it counts more one day.
const BOOKKEEPING = new Set([
  'auth.schema_migrations',
  'storage.migrations',
  'realtime.schema_migrations',
  'supabase_functions.migrations',
  '_realtime.schema_migrations',
  '_analytics.schema_migrations',
  '_supavisor.schema_migrations',
]);

/**
 * Rows that did not come back: the row counts of the restored database
 * against the counts written into the backup's manifest when it was taken
 * (counts.ts; taken just before the dump, so writes in between move a count
 * a little: up to 5 rows or 1 %). Only missing rows count; a table the
 * backup counted that the restore does not have is missing entirely.
 * `exact`: a move, whose backup was taken with every writer stopped: every
 * counted table must have exactly its count (no row missing, none added),
 * except Supabase's own migration bookkeeping (BOOKKEEPING), where only
 * missing rows count.
 * "<table>: <n> in the backup, <m> restored" lines; empty when they match.
 * Pure: no I/O.
 */
export function missingRows(
  restored: Record<string, number>,
  atBackup: Record<string, number>,
  opts: { exact?: boolean } = {},
): string[] {
  const out: string[] = [];
  for (const [t, raw] of Object.entries(atBackup)) {
    const n = Number(raw);
    if (!Number.isFinite(n)) continue;
    const got = t in restored ? Number(restored[t]) : null;
    const off =
      got === null || (opts.exact ? got < n || (got > n && !BOOKKEEPING.has(t)) : n - got > Math.max(5, n * 0.01));
    if (off) out.push(`${t}: ${n} in the backup, ${got ?? 'none'} restored`);
  }
  return out;
}
