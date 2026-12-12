// Logging for the agent and the core (the core imports this file by relative
// path). One line per entry on stdout/stderr, for `docker logs`:
//   text (default):  INFO  deploy: web is live (12s)
//   json:            {"time":"…","level":"info","scope":"deploy","msg":"web is live (12s)"}
// HANGAR_LOG_FORMAT=json for log shippers, HANGAR_LOG_LEVEL=debug|info|warn|error.
// Token-like strings (hgr_/hgn_ tokens, bearer headers, age keys, GitHub and
// Supabase tokens, Telegram bot tokens, URL passwords, secret query
// parameters) are redacted from every message.
//
// No dependencies, no imports from the rest of the code (anything may log).

import type { VarSpec } from './env.ts';

export const LOG_VARS: readonly VarSpec[] = [
  {
    name: 'HANGAR_LOG_LEVEL',
    kind: 'enum',
    values: ['debug', 'info', 'warn', 'error'],
    default: 'info',
    group: 'Logging',
    doc: 'Lowest level written: debug, info, warn or error.',
  },
  {
    name: 'HANGAR_LOG_FORMAT',
    kind: 'enum',
    values: ['text', 'json'],
    default: 'text',
    group: 'Logging',
    doc: 'text (one readable line per entry) or json (one JSON object per line, for log shippers).',
  },
];

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type Level = keyof typeof LEVELS;

// Read leniently here; config.ts validates the same variables and refuses to
// start on a bad value.
const envLevel = process.env.HANGAR_LOG_LEVEL?.trim().toLowerCase() as Level | undefined;
let minLevel: number = (envLevel && LEVELS[envLevel]) || LEVELS.info;
let json = process.env.HANGAR_LOG_FORMAT?.trim().toLowerCase() === 'json';

/** Overrides the level and format (tests). */
export function configureLog(opts: { level?: Level; format?: 'text' | 'json' }) {
  if (opts.level) minLevel = LEVELS[opts.level];
  if (opts.format) json = opts.format === 'json';
}

const SECRET_PATTERNS: [RegExp, string][] = [
  [/\b(hgr|hgn)_[A-Za-z0-9_-]{8,}/g, '$1_[redacted]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]'],
  [/AGE-SECRET-KEY-1[0-9A-Z]+/g, 'AGE-SECRET-KEY-1[redacted]'],
  [/\b(gh[pousr]_|github_pat_|sbp_|sk_live_|xox[abpr]-)[A-Za-z0-9_-]{6,}/g, '$1[redacted]'],
  [/(?<!\d)(\d{6,12}):[A-Za-z0-9_-]{30,}/g, '$1:[redacted]'], // Telegram bot tokens
  [/(\/\/[^/\s:@]+:)[^@\s/]+@/g, '$1[redacted]@'], // URL credentials
  [/([?&](?:token|key|secret|password|passwd|access_token|sig|signature)=)[^&\s]+/gi, '$1[redacted]'],
];

/** The text with token-like substrings replaced. */
export function redact(text: string): string {
  let out = text;
  for (const [re, to] of SECRET_PATTERNS) out = out.replace(re, to);
  return out;
}

// NAME=value / NAME: value / "name": "value" where the name says it is a
// secret (a .env line, a container's environment or a client's settings in a
// log tail, a connection string), in any letter case. A small count
// ("tokens: 3") is not a value worth hiding; anything already redacted stays
// as it is.
const NAMED_SECRET =
  /(["']?)\b([A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|JWT)[A-Za-z0-9_]*)\1(\s*[=:]\s*)(?!\[redacted\])(?!\d{1,3}(?![^\s,;)\]}]))("[^"]*"|'[^']*'|[^\s,;)\]}]+)/gi;
const DIAGNOSTICS = /\n--- [^\n]*---\n[\s\S]*$/;
const PUBLIC_MAX = 1000;

/**
 * Token-like strings and named secrets replaced (redact, plus NAME=value
 * pairs), nothing cut: for texts Hangar composes itself that may quote
 * something (notifications).
 */
export function scrub(text: string): string {
  return redact(text).replace(NAMED_SECRET, '$1$2$1$3[redacted]');
}

/**
 * An agent error's text as it may leave the agent (and the core): the
 * operator's diagnostics after a "\n--- name ---\n" line (log tails of
 * containers) are cut, secrets are redacted, and the text is capped. The
 * whole message, redacted, goes to the agent's log only.
 */
export function publicDetail(text: string, max = PUBLIC_MAX): string {
  let out = scrub(text.replace(DIAGNOSTICS, '')).trim();
  if (out.length > max) out = `${out.slice(0, max)}…`;
  return out;
}

// Fields of a result that carry text from subprocesses (reports, warnings,
// check details, status errors): what an error's text gets, they get too.
const TEXT_FIELDS = new Set([
  'report',
  'warnings',
  'message',
  'detail',
  'error',
  'lastError',
  'listError',
  'localError',
  'markerError',
  'problems',
]);

/**
 * An operator-facing result as it may leave the agent: every string under a
 * text field (TEXT_FIELDS, at any depth, also in arrays) goes through
 * publicDetail. Everything else is left as it is. Only for results that are
 * reports (REPORT_ROUTES): in data, a key can be anything (a service named
 * `report`, an env variable named `message`, a query column named `error`).
 */
export function publicResult<T>(value: T, inText = false, depth = 0): T {
  if (depth > 12) return value;
  if (typeof value === 'string') return (inText ? publicDetail(value) : value) as T;
  if (Array.isArray(value)) return value.map((v) => publicResult(v, inText, depth + 1)) as T;
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = publicResult(v, inText || TEXT_FIELDS.has(k), depth + 1);
    return out as T;
  }
  return value;
}

// The agent's routes (main.ts, "METHOD pattern") whose successful result is
// a report for the operator: a restore's or upgrade's report, warnings,
// check details, PITR, proxy and probe states, cleanup steps. Their text
// fields carry subprocess output, so they get what an error's text gets.
// Every other result is data the caller uses or stores (env files, backup
// settings, credentials, file contents, query rows) and leaves the agent
// exactly as it was read: a sanitizer that rewrites it corrupts it.
export const REPORT_ROUTES: ReadonlySet<string> = new Set([
  'POST /projects/:slug/restore',
  'POST /projects/:slug/clone',
  'GET /projects/:slug/pitr',
  'POST /projects/:slug/pitr/restore',
  'GET /projects/:slug/upgrade',
  'POST /projects/:slug/upgrade',
  'POST /backup/verify',
  'POST /service-backup/verify',
  'POST /drill/item',
  'POST /drill/registry',
  'POST /maintenance/cleanup',
  'PUT /proxy/sites',
  'GET /proxy/status',
  'POST /uptime/probe',
  'POST /services/:slug',
  'POST /services/:slug/restore',
]);

/** A route's successful result as it leaves the agent: cleaned if it is a report (REPORT_ROUTES), untouched otherwise. */
export function routeResult<T>(method: string, pattern: string, value: T): T {
  return REPORT_ROUTES.has(`${method} ${pattern}`) ? publicResult(value) : value;
}

const SECRET_KEY = /token|secret|password|passwd|authorization|cookie|api[-_]?key|private[-_]?key/i;

function render(arg: unknown): string {
  if (arg instanceof Error) return arg.stack && minLevel <= LEVELS.debug ? arg.stack : arg.message;
  if (typeof arg === 'string') return arg;
  try {
    return JSON.stringify(arg, (k, v) => (k && SECRET_KEY.test(k) ? '[redacted]' : v));
  } catch {
    return String(arg);
  }
}

function write(level: Level, scope: string, args: unknown[]) {
  if (LEVELS[level] < minLevel) return;
  const msg = redact(args.map(render).join(' '));
  const err = args.find((a): a is Error => a instanceof Error);
  const line = json
    ? JSON.stringify({
        time: new Date().toISOString(),
        level,
        scope,
        msg,
        ...(err?.stack && level === 'error' ? { stack: redact(err.stack) } : {}),
      })
    : `${level.toUpperCase().padEnd(5)} ${scope}: ${msg}` +
      (err?.stack && level === 'error' && minLevel > LEVELS.debug
        ? `\n${redact(err.stack.split('\n').slice(1).join('\n'))}`
        : '');
  (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(line + '\n');
}

/**
 * log.info('deploy', 'web is live'), log.error('pitr', 'tick failed:', err).
 * Arguments are joined like console.log (Errors by their message; the stack
 * at debug level, and in the JSON `stack` field for errors).
 */
export const log = {
  debug: (scope: string, ...args: unknown[]) => write('debug', scope, args),
  info: (scope: string, ...args: unknown[]) => write('info', scope, args),
  warn: (scope: string, ...args: unknown[]) => write('warn', scope, args),
  error: (scope: string, ...args: unknown[]) => write('error', scope, args),
};
