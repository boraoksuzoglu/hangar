// PHP apps (Laravel, Symfony, plain PHP): what the repository needs and the
// Dockerfile Hangar writes for it.
//
// Served by FrankenPHP (Caddy with PHP in one process), Debian variant, as
// www-data on a high port. Composer and the front-end build (Node next to PHP:
// Laravel's Vite plugins call artisan) run in a build stage; the final image
// has PHP, the extensions and the app only.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const PHP_PORT = 8080;

// Newest first, but the newest release last: many packages do not allow it for
// months, so it is only used when the project asks for it.
const PHP_VERSIONS = ['8.5', '8.4', '8.3', '8.2', '8.6'];
const PHP_DEFAULT = '8.4';

// ---------------- composer version constraints ----------------

type V = [number, number, number];
const cmp = (a: V, b: V) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function parseV(s: string): { v: V; parts: number } | null {
  const m = /^v?(\d+)(?:\.(\d+|[x*]))?(?:\.(\d+|[x*]))?(?:\.(?:\d+|[x*]))?(?:[-@+].*)?$/i.exec(s);
  if (!m) return null;
  const n = [m[1], m[2], m[3]].filter((x) => x !== undefined && /^\d+$/.test(x)).map(Number);
  return { v: [n[0], n[1] ?? 0, n[2] ?? 0], parts: n.length };
}

/** Upper bound of a version given to `parts` places: 8 -> 9.0.0, 8.3 -> 8.4.0. */
const next = (v: V, parts: number): V => (parts <= 1 ? [v[0] + 1, 0, 0] : [v[0], v[1] + 1, 0]);

function one(term: string, have: V): boolean {
  const t = term.trim();
  if (!t || /^[*x]$/i.test(t)) return true;
  const m = /^(\^|~|>=|<=|!=|<>|>|<|==|=)?\s*(.+)$/.exec(t)!;
  const p = parseV(m[2]);
  // Not a version we know how to read (a branch name): it decides nothing.
  if (!p) return true;
  const { v, parts } = p;
  switch (m[1]) {
    case '^':
      return cmp(have, v) >= 0 && cmp(have, [v[0] + 1, 0, 0]) < 0;
    case '~':
      return cmp(have, v) >= 0 && cmp(have, parts >= 3 ? next(v, 2) : next(v, 1)) < 0;
    case '>=':
      return cmp(have, v) >= 0;
    case '>':
      return cmp(have, v) > 0;
    case '<=':
      return cmp(have, v) <= 0;
    case '<':
      return cmp(have, v) < 0;
    case '!=':
    case '<>':
      return cmp(have, v) !== 0;
    default:
      return parts >= 3 ? cmp(have, v) === 0 : cmp(have, v) >= 0 && cmp(have, next(v, parts)) < 0;
  }
}

/**
 * Whether some release of a PHP minor version (8.4) satisfies a composer
 * constraint (`^8.2`, `>=8.1 <8.5`, `~8.3.0 || ~8.4.0`, `8.3.*`).
 */
export function phpAllows(constraint: string, minor: string): boolean {
  const [a, b] = minor.split('.').map(Number);
  return constraint.split(/\s*\|\|?\s*/).some((alt) => {
    const range = /^(\S+)\s+-\s+(\S+)$/.exec(alt.trim());
    // "8.1 - 8.3" includes all of 8.3.
    const terms = range
      ? [`>=${range[1]}`, `${(parseV(range[2])?.parts ?? 3) >= 3 ? '<=' : '<'}${upper(range[2])}`]
      : alt
          .trim()
          .replace(/([<>=!^~]+)\s+/g, '$1')
          .split(/[\s,]+/);
    // The image has the newest release of the minor version.
    return terms.every((t) => one(t, [a, b, 99]));
  });
}

/** The minor version a constraint names with a patch level (8.3.12): its newest release is the closest there is. */
function namedMinor(constraints: string[]): string | undefined {
  const named = constraints.flatMap((c) => [...c.matchAll(/(\d+)\.(\d+)\.\d+/g)].map((m) => `${m[1]}.${m[2]}`));
  return PHP_VERSIONS.find((v) => named.includes(v));
}
function upper(s: string) {
  const p = parseV(s);
  return !p || p.parts >= 3 ? s : next(p.v, p.parts).join('.');
}

type Composer = {
  require?: Record<string, string>;
  config?: { platform?: Record<string, string | false> };
};
type Lock = { packages?: { name?: string; require?: Record<string, string> }[] };

/** The PHP version to build with: what composer.json and every locked package allow. */
export function phpVersion(composer: Composer | null, lock: Lock | null): string {
  // Set for exactly this purpose: the version production runs.
  const platform = composer?.config?.platform?.php;
  const set = typeof platform === 'string' ? [platform.split('.').slice(0, 2).join('.')] : [];
  const wanted = composer?.require?.php ? [composer.require.php] : [];
  const locked = (lock?.packages ?? []).map((p) => p.require?.php).filter((x): x is string => typeof x === 'string');
  if (!set.length && !wanted.length && !locked.length) return PHP_DEFAULT;
  const fits = (cs: string[]) => PHP_VERSIONS.find((v) => cs.every((c) => phpAllows(c, v)));
  // A platform version that is not offered (8.1) gives way to the others; a
  // lock file no version satisfies too: composer says which package it is.
  return (
    fits([...set, ...wanted, ...locked]) ??
    fits([...wanted, ...locked]) ??
    fits(wanted) ??
    namedMinor(wanted) ??
    PHP_DEFAULT
  );
}

// ---------------- extensions ----------------

// In the image already (or part of PHP itself).
const BUILT_IN = new Set(
  'core ctype curl date dom fileinfo filter hash iconv json libxml mbstring mysqlnd openssl pcre pdo pdo_sqlite phar posix random readline reflection session simplexml sodium spl sqlite3 standard tokenizer xml xmlreader xmlwriter opcache zlib zend-opcache'.split(
    ' ',
  ),
);
// What most apps need, installed for all: the databases and Redis Hangar
// offers, images, archives, languages, exact numbers, queue workers' signals.
const COMMON = 'bcmath exif gd intl mysqli pcntl pdo_mysql pdo_pgsql pgsql redis zip'.split(' ');

export function phpExtensions(composer: Composer | null, lock: Lock | null, version = PHP_DEFAULT): string[] {
  const out = new Set(COMMON);
  // Its image comes without PECL, where this one is from: only if the app asks for it.
  if (version === '8.6') out.delete('redis');
  for (const r of [composer?.require, ...(lock?.packages ?? []).map((p) => p.require)])
    for (const k of Object.keys(r ?? {})) {
      const m = /^ext-([a-z0-9_-]{1,40})$/i.exec(k);
      const name = m?.[1].toLowerCase();
      // The names go into a RUN line: only these characters.
      if (name && !BUILT_IN.has(name)) out.add(name);
    }
  return [...out].sort();
}

// ---------------- the plan ----------------

export type PhpApp = {
  framework: 'laravel' | 'php';
  symfony: boolean;
  version: string;
  extensions: string[];
  composer: boolean;
  root: string; // the web root, relative to the app ('' = the app itself)
};

const readJson = async (f: string) => {
  try {
    return JSON.parse(await fs.readFile(f, 'utf8'));
  } catch {
    return null;
  }
};

export const isLaravel = (ctx: string) =>
  existsSync(path.join(ctx, 'artisan')) && existsSync(path.join(ctx, 'composer.json'));

/** A PHP app: composer.json, or an index.php where a web root would be. */
export const isPhp = (ctx: string) =>
  ['composer.json', 'index.php', 'public/index.php', 'web/index.php'].some((f) => existsSync(path.join(ctx, f)));

export async function phpApp(ctx: string, outputDir: string): Promise<PhpApp> {
  const has = (f: string) => existsSync(path.join(ctx, f));
  const composer = has('composer.json') ? ((await readJson(path.join(ctx, 'composer.json'))) as Composer | null) : null;
  if (has('composer.json') && !composer) throw new Error('composer.json is not valid JSON');
  const lock = has('composer.lock') ? ((await readJson(path.join(ctx, 'composer.lock'))) as Lock | null) : null;
  const root = outputDir
    ? outputDir.replace(/^(\.?\/)+|\/+$/g, '').replace(/^\.$/, '')
    : (['public', 'web'].find((d) => has(`${d}/index.php`)) ?? '');
  if (!has(path.join(root, 'index.php')))
    throw new Error(
      `no index.php in ${root || 'the root directory'}: set the output directory to the folder that has it (its web root)`,
    );
  const version = phpVersion(composer, lock);
  return {
    framework: isLaravel(ctx) ? 'laravel' : 'php',
    symfony: !!composer?.require?.['symfony/framework-bundle'],
    version,
    extensions: phpExtensions(composer, lock, version),
    composer: !!composer,
    root,
  };
}

/** What stays out of the build (only when the repository has no .dockerignore). */
export const phpIgnore = (a: Pick<PhpApp, 'symfony'>) =>
  [
    'node_modules',
    'vendor',
    '.git',
    // Symfony keeps its defaults in a committed .env and does not start without it.
    ...(a.symfony ? ['.env.local', '.env.local.php', '.env.*.local'] : ['.env*']),
    'public/hot',
    'storage/logs/*.log',
    'bootstrap/cache/*.php',
    '',
  ].join('\n');

// The proxy in front speaks HTTPS and says so: PHP sees it as HTTPS, or
// frameworks would write http:// links. X-Real-IP is always set by the proxy.
export function phpCaddyfile(root: string) {
  return `{
	admin off
	persist_config off
	auto_https off
	skip_install_trust
	frankenphp
	servers {
		trusted_proxies static private_ranges
		client_ip_headers X-Real-IP
	}
}

:{$PORT:${PHP_PORT}} {
	root /app${root ? `/${root}` : ''}

	map {header.X-Forwarded-Proto} {php_https} {
		https on
		default ""
	}

	# Files that are never a page: hidden ones, and scripts among the uploads.
	@hidden {
		path */.*
		not path_regexp ^/\\.well-known(/[^./][^/]*)*/?$
	}
	respond @hidden 404
	@uploaded path_regexp (?i)^/(storage|uploads|files|media)/.*\\.(php\\d?|phtml|phar)(/|$)
	respond @uploaded 404
${
  root
    ? ''
    : `	# The whole app is the web root: not its dependencies, manifests and dumps.
	@internal path /vendor/* /node_modules/* /composer.* /package.json /package-lock.json *.sql *.sqlite *.log *.lock
	respond @internal 404
`
}
	encode zstd br gzip
	php_server {
		env HTTPS {php_https}
		env REMOTE_ADDR {client_ip}
	}
}
`;
}

const PHP_INI = `memory_limit = 256M
upload_max_filesize = 64M
post_max_size = 64M
expose_php = Off
opcache.memory_consumption = 96
opcache.max_accelerated_files = 20000
`;

// Laravel's caches hold the environment, so they are made when the container
// starts, not in the build. An app that cannot be cached runs without.
const START = `#!/bin/sh
cd /app
if [ -f artisan ]; then
  php artisan optimize || php artisan optimize:clear || true
fi
exec frankenphp run --config /etc/hangar/Caddyfile --adapter caddyfile
`;

// The installer asks PECL for the newest version twice and may get two answers
// in the hours after a release: it then configures one and downloads the other.
const PINNED: Record<string, string> = { redis: 'redis-6.3.0' };

export type FrontEnd = { image: string; install: string; build: string };

export function phpDockerfile(
  a: PhpApp,
  o: { secret: string; withEnv: string; shq: (s: string) => string; frontEnd: FrontEnd | null; url?: string },
) {
  const sh = (cmd: string) => `RUN ${o.secret} sh -c ${o.shq(`${o.withEnv} ${cmd}`)}`;
  const laravel = a.framework === 'laravel';
  const env = laravel
    ? `APP_ENV=production APP_DEBUG=false LOG_CHANNEL=stderr${o.url ? ` APP_URL=${o.url}` : ''}`
    : a.symfony
      ? 'APP_ENV=prod APP_DEBUG=0'
      : '';
  const file = (to: string, text: string) => `COPY <<'HANGAR_FILE' ${to}\n${text}HANGAR_FILE`;
  return [
    '# syntax=docker/dockerfile:1',
    `FROM dunglas/frankenphp:1-php${a.version} AS base`,
    `RUN install-php-extensions ${a.extensions.map((x) => PINNED[x] ?? x).join(' ')}`,
    'WORKDIR /app',
    env ? `ENV ${env}` : '',
    'FROM base AS build',
    ...(a.composer
      ? [
          'RUN apt-get update -qq && apt-get install -yqq --no-install-recommends git unzip && rm -rf /var/lib/apt/lists/*',
          'COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer',
        ]
      : []),
    ...(o.frontEnd
      ? [
          `COPY --from=${o.frontEnd.image} /usr/local /opt/node`,
          'ENV PATH=/opt/node/bin:$PATH',
          'RUN corepack enable 2>/dev/null || true',
        ]
      : []),
    'COPY . .',
    laravel
      ? 'RUN mkdir -p bootstrap/cache storage/logs storage/app/public storage/framework/cache/data storage/framework/sessions storage/framework/views'
      : '',
    a.composer
      ? sh(
          'COMPOSER_ALLOW_SUPERUSER=1 composer install --no-dev --no-interaction --no-progress --prefer-dist --optimize-autoloader',
        )
      : '',
    o.frontEnd ? sh(`${o.frontEnd.install} && ${o.frontEnd.build} && rm -rf node_modules`) : '',
    // `php artisan storage:link`, without starting the app; a configuration
    // cached by a script of the build would hold the build's environment.
    laravel
      ? 'RUN rm -f bootstrap/cache/config.php && { [ -e public/storage ] || [ -L public/storage ] || ln -s ../storage/app/public public/storage; }'
      : '',
    'FROM base',
    'RUN cp "$PHP_INI_DIR/php.ini-production" "$PHP_INI_DIR/php.ini" && chown -R www-data:www-data /config /data',
    file('/usr/local/etc/php/conf.d/zz-hangar.ini', PHP_INI),
    file('/etc/hangar/Caddyfile', phpCaddyfile(a.root)),
    file('/etc/hangar/start.sh', START),
    laravel ? 'COPY --from=build /app /app' : 'COPY --from=build --chown=www-data:www-data /app /app',
    laravel ? 'RUN mkdir -p database && chown -R www-data:www-data storage bootstrap/cache database' : '',
    'USER www-data',
    `ENV PORT=${PHP_PORT}`,
    `EXPOSE ${PHP_PORT}`,
    // The image's own check asks Caddy's admin port, which is off here.
    'HEALTHCHECK NONE',
    'ENTRYPOINT []',
    'CMD ["sh", "/etc/hangar/start.sh"]',
    '',
  ]
    .filter((l, i, all) => l !== '' || i === all.length - 1)
    .join('\n');
}

// ---------------- Laravel's environment ----------------

export const newAppKey = () => `base64:${crypto.randomBytes(32).toString('base64')}`;

const DB_KEYS = ['DB_URL', 'DB_HOST', 'DB_DATABASE', 'DB_CONNECTION'];
export const laravelHasDatabase = (env: Record<string, string>) =>
  !!(env.DB_URL || env.DB_HOST || env.DB_DATABASE || (env.DB_CONNECTION && env.DB_CONNECTION !== 'sqlite'));

/**
 * The variables Laravel reads, from the ones a linked service adds
 * (DATABASE_URL -> DB_HOST…). Anything the app sets itself wins; with no
 * database at all, sessions, cache and queue do not need one.
 */
export function frameworkEnv(framework: string | null | undefined, env: Record<string, string>) {
  if (framework !== 'laravel') return env;
  const add: Record<string, string> = {};
  if (!DB_KEYS.some((k) => env[k])) {
    const url = env.DATABASE_URL || env.MYSQL_URL || env.POSTGRES_URL;
    let u: URL | null = null;
    try {
      u = url ? new URL(url) : null;
    } catch {
      // Not a URL: the app's own business.
    }
    const driver =
      u && { 'postgres:': 'pgsql', 'postgresql:': 'pgsql', 'mysql:': 'mysql', 'mariadb:': 'mysql' }[u.protocol];
    const plain = (s: string) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s; // a "%" that was not escaped
      }
    };
    if (u && driver)
      Object.assign(add, {
        DB_CONNECTION: driver,
        DB_HOST: u.hostname.replace(/^\[|\]$/g, ''),
        DB_PORT: u.port || (driver === 'pgsql' ? '5432' : '3306'),
        DB_DATABASE: plain(u.pathname.slice(1)),
        DB_USERNAME: plain(u.username),
        DB_PASSWORD: plain(u.password),
      });
  }
  if (!laravelHasDatabase({ ...add, ...env }) && !env.DB_CONNECTION)
    Object.assign(add, { SESSION_DRIVER: 'file', CACHE_STORE: 'file', QUEUE_CONNECTION: 'sync' });
  return { ...add, ...env };
}

/** The command before a new version starts, when the app sets none. */
export const defaultRelease = (framework: string | undefined, env: Record<string, string>) =>
  framework === 'laravel' && laravelHasDatabase(env) ? 'php artisan migrate --force' : '';
