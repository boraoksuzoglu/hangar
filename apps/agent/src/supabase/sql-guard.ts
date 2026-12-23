// Read-only SQL (MCP read-only tokens, read_only: true): helpers for sql.ts.
//
// The read-only role's default_transaction_read_only = on is only a
// default: in one multi-statement string a query could end the transaction
// and start a read-write one (COMMIT; BEGIN READ WRITE; …). So a read-only
// query must be exactly one statement, not a transaction command, and it
// runs inside a read-only transaction that is always rolled back:
//
//   ROLLBACK; BEGIN READ ONLY; <statement> ; ROLLBACK;
//
// (the leading ROLLBACK only warns when no transaction is open). Anything a
// statement changes in the session (set_config, SET) is undone by the
// rollback. postgres-meta returns the rows of the last result that has
// rows: the statement's. With parameters ($1…) postgres-meta uses the
// extended protocol, where Postgres itself accepts only one statement and
// runs it in its own transaction, read-only by the role's default (a
// snapshot is taken before the statement runs, so it cannot switch it to
// read-write); postgres-meta opens a new connection for every request.

import { AgentError } from './projects.ts';

/**
 * The statements of a SQL string, split on top-level semicolons (strings,
 * quoted names, dollar quotes and comments are understood), without the
 * empty ones (only blanks or comments). Throws on an unterminated string,
 * quoted name, dollar quote or block comment.
 */
export function sqlStatements(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  let meaningful = false;
  let i = 0;
  const n = sql.length;
  const fail = (what: string) => {
    throw new AgentError(400, `the query has an unterminated ${what}`);
  };
  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === '-' && next === '-') {
      const e = sql.indexOf('\n', i);
      i = e < 0 ? n : e + 1;
      continue;
    }
    if (c === '/' && next === '*') {
      // Block comments nest in Postgres.
      let depth = 1;
      i += 2;
      while (i < n && depth) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else i++;
      }
      if (depth) fail('comment');
      continue;
    }
    if (c === "'" || c === '"') {
      // E'…' strings take backslash escapes; '' and "" are escaped quotes.
      const escapes = c === "'" && /[eE]/.test(sql[i - 1] ?? '') && !/[A-Za-z0-9_$]/.test(sql[i - 2] ?? '');
      meaningful = true;
      i++;
      for (;;) {
        if (i >= n) fail(c === "'" ? 'string' : 'quoted name');
        if (escapes && sql[i] === '\\') i += 2;
        else if (sql[i] === c && sql[i + 1] === c) i += 2;
        else if (sql[i] === c) break;
        else i++;
      }
      i++;
      continue;
    }
    if (c === '$' && !/[A-Za-z0-9_$]/.test(sql[i - 1] ?? '')) {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (m) {
        const end = sql.indexOf(m[0], i + m[0].length);
        if (end < 0) fail('dollar-quoted string');
        meaningful = true;
        i = end + m[0].length;
        continue;
      }
    }
    if (c === ';') {
      if (meaningful) out.push(sql.slice(start, i));
      start = i + 1;
      meaningful = false;
      i++;
      continue;
    }
    if (!/\s/.test(c)) meaningful = true;
    i++;
  }
  if (meaningful) out.push(sql.slice(start));
  return out.map((s) => s.trim());
}

// Statements that would end or replace the read-only transaction around the query.
const TX_CONTROL = /^(begin|start|commit|end|rollback|abort|savepoint|release|prepare\s+transaction)\b/i;

const firstWord = (stmt: string) =>
  stmt
    .replace(/^(\s+|--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)+/, '')
    .trimStart()
    .toLowerCase();

/** The one statement of a read-only query; throws when there are more, none, or a transaction command. */
export function readOnlyStatement(sql: string): string {
  const list = sqlStatements(sql);
  if (list.length !== 1)
    throw new AgentError(400, list.length ? 'a read-only query must be a single statement' : 'the query is empty');
  if (TX_CONTROL.test(firstWord(list[0]))) throw new AgentError(400, 'a read-only query cannot control transactions');
  return list[0];
}

/** The read-only query as sent: one statement inside a read-only transaction that is rolled back. */
export function wrapReadOnly(sql: string): string {
  const stmt = readOnlyStatement(sql);
  // New lines around the statement: a trailing "-- comment" cannot swallow the ROLLBACK.
  return `ROLLBACK;\nBEGIN READ ONLY;\n${stmt}\n;\nROLLBACK;`;
}
