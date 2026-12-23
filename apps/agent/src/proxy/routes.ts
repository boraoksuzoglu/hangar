// The sites a proxy serves: their revision and their path routes.

import { createHash } from 'node:crypto';
import { SLUG_RE } from '../lib/patterns.ts';

/**
 * A site's revision: the proxy's status of the domain carries it once the
 * proxy serves exactly this site, so the core can wait for its own change
 * rather than any newer status (apps/deploys.ts confirmProxy).
 */
export function siteRevision(site: unknown): string {
  return createHash('sha256').update(JSON.stringify(site)).digest('hex').slice(0, 16);
}
// Path routes: an app also serves a path prefix of another app's domain on
// the same server (example.com/api/ -> the API app). The core attaches them
// to the owner's site; both proxies render them before anything else of that
// site. Prefixes and numbers go into proxy config, so they are checked again
// here with a strict character set.

export type PathRoute = {
  prefix: string; // starts and ends with "/", never "/" alone
  strip: boolean; // /api/x reaches the app as /x
  port: number | null; // null: the app is not running -> 503
  timeout: number; // seconds without data before the proxy gives up
  slug: string; // the app that serves it (its access log)
};

// Segments of letters, digits and . _ ~ - (no spaces, quotes, braces,
// semicolons, $, regex or glob characters).
export const ROUTE_PREFIX_RE = /^\/(?:[A-Za-z0-9._~-]+\/)+$/;
export const MIN_TIMEOUT = 10;
export const MAX_TIMEOUT = 86400;

export function validTimeout(t: unknown): t is number {
  return Number.isInteger(t) && (t as number) >= MIN_TIMEOUT && (t as number) <= MAX_TIMEOUT;
}

export function validPrefix(p: unknown): p is string {
  return (
    typeof p === 'string' &&
    p.length <= 100 &&
    ROUTE_PREFIX_RE.test(p) &&
    !p.split('/').some((s) => s === '.' || s === '..')
  );
}

/** Throws on anything that should not reach a proxy config. */
export function checkSiteRoutes(domain: string, routes: unknown, timeout: unknown) {
  if (timeout !== undefined && !validTimeout(timeout)) throw new Error(`site ${domain}: invalid proxy timeout`);
  if (routes === undefined) return;
  if (!Array.isArray(routes) || routes.length > 200) throw new Error(`site ${domain}: invalid routes`);
  const seen = new Set<string>();
  for (const r of routes as PathRoute[]) {
    if (!validPrefix(r?.prefix)) throw new Error(`site ${domain}: invalid route prefix`);
    if (seen.has(r.prefix)) throw new Error(`site ${domain}: duplicate route ${r.prefix}`);
    seen.add(r.prefix);
    if (typeof r.strip !== 'boolean') throw new Error(`site ${domain}: route ${r.prefix}: strip must be true or false`);
    if (r.port !== null && !(Number.isInteger(r.port) && r.port >= 1 && r.port <= 65535))
      throw new Error(`site ${domain}: route ${r.prefix}: invalid port`);
    if (!validTimeout(r.timeout)) throw new Error(`site ${domain}: route ${r.prefix}: invalid timeout`);
    if (typeof r.slug !== 'string' || !SLUG_RE.test(r.slug))
      throw new Error(`site ${domain}: route ${r.prefix}: invalid app`);
  }
}

/** A static site's own _redirects rules under a route prefix: the route wins
 * (in nginx the same location twice would fail the whole vhost). */
export function underRoute(path: string, routes: { prefix: string }[] | undefined) {
  return (routes ?? []).some((r) => path.startsWith(r.prefix) || `${path}/` === r.prefix);
}

// ---------------- redirects to any URL ----------------

// A host (Site.to: the whole host) or a path prefix of a host (Site.redirects:
// like a route, before everything else of the site) sends visitors to a URL
// anywhere. keepPath: the rest of the path and the query are appended
// (example.com/old/a?x=1 -> https://new.example/a?x=1). The URL ends up in
// proxy config, so only plain http(s) URLs with a strict character set pass:
// no whitespace, quotes, braces, backslashes, backticks, ";", "$", "#", "<",
// ">" or control characters.

export type HostRedirect = { url: string; status: 301 | 302; keepPath: boolean };
export type PathRedirect = HostRedirect & { prefix: string };

export const MAX_REDIRECT_URL = 2000;
export const REDIRECT_URL_RE =
  /^https?:\/\/(?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}|(?:\d{1,3}\.){3}\d{1,3})(?::\d{1,5})?(?:[/?][A-Za-z0-9._~!*()+,=:@%&?/-]*)?$/;

/** keepPath appends a path: no query in the URL then. */
export function validRedirectUrl(url: unknown, keepPath = false): url is string {
  return (
    typeof url === 'string' &&
    url.length <= MAX_REDIRECT_URL &&
    REDIRECT_URL_RE.test(url) &&
    !(keepPath && url.includes('?'))
  );
}

/** The URL the rest of the path is appended to (no trailing slash). */
export const redirectBase = (url: string) => url.replace(/\/+$/, '');

export function checkHostRedirect(domain: string, r: unknown): asserts r is HostRedirect {
  const x = r as HostRedirect | undefined;
  if (!x || typeof x !== 'object') throw new Error(`redirect site ${domain} needs a target`);
  if (x.status !== 301 && x.status !== 302) throw new Error(`redirect ${domain}: status must be 301 or 302`);
  if (typeof x.keepPath !== 'boolean') throw new Error(`redirect ${domain}: keepPath must be true or false`);
  if (!validRedirectUrl(x.url, x.keepPath)) throw new Error(`redirect ${domain}: invalid target URL`);
}

/** Throws on anything that should not reach a proxy config; a prefix is a route or a redirect, not both. */
export function checkSiteRedirects(domain: string, redirects: unknown, routes: PathRoute[] | undefined) {
  if (redirects === undefined) return;
  if (!Array.isArray(redirects) || redirects.length > 200) throw new Error(`site ${domain}: invalid redirects`);
  const seen = new Set((routes ?? []).map((r) => r.prefix));
  for (const r of redirects as PathRedirect[]) {
    if (!validPrefix(r?.prefix)) throw new Error(`site ${domain}: invalid redirect prefix`);
    if (seen.has(r.prefix)) throw new Error(`site ${domain}: duplicate path ${r.prefix}`);
    seen.add(r.prefix);
    checkHostRedirect(`${domain}${r.prefix}`, r);
  }
}

/** Routes and redirects together, longest prefix first. */
export function orderedPaths(
  routes: PathRoute[] | undefined,
  redirects: PathRedirect[] | undefined,
): ({ route: PathRoute; redirect?: undefined } | { redirect: PathRedirect; route?: undefined })[] {
  const all = [
    ...(routes ?? []).map((route) => ({ prefix: route.prefix, x: { route } })),
    ...(redirects ?? []).map((redirect) => ({ prefix: redirect.prefix, x: { redirect } })),
  ];
  return all.sort((a, b) => b.prefix.length - a.prefix.length || a.prefix.localeCompare(b.prefix)).map((a) => a.x);
}

/** PCRE / RE2: every character that is not plainly literal gets a backslash. */
export const pathReEscape = (s: string) => s.replace(/[^A-Za-z0-9/_-]/g, (c) => `\\${c}`);
