// Static sites without a container: the built files are copied out of the
// image into $HANGAR_HOME/sites/<slug>/<deployId>/ and served straight by the
// proxy (host nginx or Hangar's Caddy). Nothing runs for them.
//
// The site's own rules come from the build output (Netlify / Cloudflare
// Pages style): `_redirects` and `_headers`. They are parsed here, strictly:
// they come from user repositories and end up inside nginx / Caddy config, so
// only a small, safe character set is accepted and anything else is skipped
// with a warning in the deploy log. The rule files are kept next to the
// served files as <deployId>.json and parsed again (same checks) whenever
// the proxy config is rendered, so the config only ever sees checked rules.
//
// $HANGAR_HOME/sites is its own tree (dirs 755, files 644) so the proxy can
// read it without access to $HANGAR_HOME/apps (env files, logs, sources).

import fs from 'node:fs/promises';
import path from 'node:path';
import { run, tail } from '../lib/exec.ts';
import { AgentError, HANGAR_HOME } from '../supabase/projects.ts';
import { SLUG_RE } from '../lib/patterns.ts';

export const SITES = path.join(HANGAR_HOME, 'sites');

export type Redirect = {
  from: string; // exact path, or a prefix ending in "/" when splat
  splat: boolean; // from was "<prefix>*"
  to: string; // local path or absolute http(s) URL; ":splat" marks where the rest goes
  status: 200 | 301 | 302 | 303 | 307 | 308;
};
export type HeaderRule = { path: string; prefix: boolean; headers: [string, string][] };
export type SiteMeta = {
  framework: string;
  spa: boolean; // detected: what "auto" means for this build
  has404: boolean;
  redirectsText: string;
  headersText: string;
  redirects: number;
  headers: number;
  warnings: string[];
};
// What the proxy renderers get: checked rules and resolved settings.
export type StaticConfig = {
  root: string;
  cleanUrls: boolean;
  spa: boolean;
  has404: boolean;
  redirects: Redirect[];
  headers: HeaderRule[];
  stopped: boolean;
};

// ---------------- rules: limits and character sets ----------------

const MAX_FILE = 256 * 1024;
const MAX_REDIRECTS = 500;
const MAX_HEADER_RULES = 100;
const MAX_HEADERS_PER_RULE = 20;
const MAX_HEADERS = 300;
const MAX_PATH = 512;
const MAX_VALUE = 2048;
const MAX_WARNINGS = 50;

// Paths: no whitespace, quotes, braces, semicolons, "$", "#", backslashes or
// backticks, so nothing can leave its token in either config syntax.
const PATH_RE = /^\/[A-Za-z0-9._~!&()*+,=:@%/-]*$/;
// Redirect targets may carry a query string.
const TARGET_PATH_RE = /^\/[A-Za-z0-9._~!&()+,=:@%/?-]*$/;
const TARGET_URL_RE = /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._~!&()+,=:@%/?-]*)?$/;
export const HEADER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
// Printable ASCII without " \ { } $ and backtick (CSP and the like keep ; and ').
const HEADER_VALUE_RE = /^[\x20-\x21\x23\x25-\x5b\x5d-\x5f\x61-\x7a\x7c\x7e]+$/;
// Set by the server or the proxy itself; overriding them breaks responses.
const MANAGED_HEADERS = new Set([
  'content-length',
  'content-encoding',
  'content-type',
  'content-range',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'trailer',
  'te',
  'host',
  'date',
  'server',
  'location',
  'etag',
  'last-modified',
  'accept-ranges',
  'x-content-type-options',
]);

const badSegments = (p: string) => p.split('/').some((s) => s === '..' || s === '.');

function cleanText(text: string, file: string, warn: (s: string) => void) {
  if (text.length > MAX_FILE) {
    warn(`${file}: larger than ${MAX_FILE / 1024} KB; the rest is ignored`);
    text = text.slice(0, MAX_FILE);
  }
  return text.replace(/^\uFEFF/, '').split(/\r?\n/);
}

function warner(warnings: string[]) {
  return (s: string) => {
    if (warnings.length < MAX_WARNINGS) warnings.push(s);
    else if (warnings.length === MAX_WARNINGS) warnings.push('… more warnings not shown');
  };
}

// ---------------- _redirects ----------------

/**
 * `from to [status][!]` per line, `#` comments. Exact paths and a trailing
 * `/*` (the rest goes to `:splat` in the target). Status 301 (default), 302,
 * 303, 307, 308, or 200 (rewrite: serve another file, only when the path is
 * not a file itself). `/* /index.html 200` turns SPA mode on (in "auto").
 */
export function parseRedirects(text: string): { redirects: Redirect[]; spa: boolean; warnings: string[] } {
  const warnings: string[] = [];
  const warn = warner(warnings);
  const redirects: Redirect[] = [];
  const seen = new Set<string>();
  let spa = false;
  const lines = cleanText(text, '_redirects', warn);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const where = `_redirects line ${i + 1}`;
    if (line.length > MAX_PATH * 2 + 20) {
      warn(`${where}: too long, skipped`);
      continue;
    }
    // Inline comments start a token with "#".
    const tokens = line.split(/\s+/);
    const hash = tokens.findIndex((t) => t.startsWith('#'));
    if (hash >= 0) tokens.length = hash;
    if (tokens.length < 2 || tokens.length > 3) {
      warn(`${where}: expected "from to [status]", skipped`);
      continue;
    }
    const [from, to, rawStatus = '301'] = tokens;
    const st = /^(200|301|302|303|307|308)!?$/.exec(rawStatus);
    if (!st) {
      warn(`${where}: status must be 200, 301, 302, 303, 307 or 308, skipped`);
      continue;
    }
    const status = Number(st[1]) as Redirect['status'];
    if (from.length > MAX_PATH || !PATH_RE.test(from) || badSegments(from)) {
      warn(`${where}: unsupported characters in "${from.slice(0, 80)}", skipped`);
      continue;
    }
    const stars = from.split('*').length - 1;
    const splat = stars === 1 && from.endsWith('/*');
    if (stars > 0 && !splat) {
      warn(`${where}: "*" is only supported as a trailing "/*", skipped`);
      continue;
    }
    if (from.split('/').some((s) => s.startsWith(':'))) {
      warn(`${where}: placeholders (":name") are not supported, skipped`);
      continue;
    }
    if (from === '/*') {
      if (status === 200 && to === '/index.html') spa = true;
      else warn(`${where}: "/*" is only supported as "/* /index.html 200" (SPA), skipped`);
      continue;
    }
    if (to.length > MAX_PATH * 2) {
      warn(`${where}: target too long, skipped`);
      continue;
    }
    const local = to.startsWith('/');
    // "//host" would be another site: absolute URLs are written out.
    if (
      local ? to.startsWith('//') || !TARGET_PATH_RE.test(to) || badSegments(to.split('?')[0]) : !TARGET_URL_RE.test(to)
    ) {
      warn(
        `${where}: unsupported target "${to.slice(0, 80)}" (a path or an http(s) URL with plain characters), skipped`,
      );
      continue;
    }
    const placeholders = to.match(/:[A-Za-z]+/g) ?? [];
    if (placeholders.some((p) => p !== ':splat') || (placeholders.length && !splat)) {
      warn(`${where}: only ":splat" with a "/*" source is supported in targets, skipped`);
      continue;
    }
    if (status === 200 && (!local || to.includes('?') || placeholders.length)) {
      warn(`${where}: a 200 rewrite needs a plain local path, skipped`);
      continue;
    }
    const key = splat ? `prefix:${from.slice(0, -1)}` : `exact:${from}`;
    if (seen.has(key)) {
      warn(`${where}: "${from}" already has a rule above, skipped`);
      continue;
    }
    if (!splat && status !== 200 && to === from) {
      warn(`${where}: redirects to itself, skipped`);
      continue;
    }
    if (redirects.length >= MAX_REDIRECTS) {
      warn(`_redirects: more than ${MAX_REDIRECTS} rules; the rest is ignored`);
      break;
    }
    seen.add(key);
    redirects.push({ from: splat ? from.slice(0, -1) : from, splat, to, status });
  }
  return { redirects, spa, warnings };
}

// ---------------- _headers ----------------

/**
 * A path line (exact, or ending in `*` for everything below), then indented
 * `Name: value` lines. When several rules set the same header for a request,
 * the later rule wins.
 */
export function parseHeaders(text: string): { headers: HeaderRule[]; warnings: string[] } {
  const warnings: string[] = [];
  const warn = warner(warnings);
  const rules: HeaderRule[] = [];
  let cur: HeaderRule | null = null;
  let total = 0;
  const lines = cleanText(text, '_headers', warn);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const where = `_headers line ${i + 1}`;
    if (!/^\s/.test(raw)) {
      cur = null;
      if (line.length > MAX_PATH || !PATH_RE.test(line) || badSegments(line)) {
        warn(`${where}: unsupported path "${line.slice(0, 80)}", its headers are skipped`);
        continue;
      }
      const stars = line.split('*').length - 1;
      if (stars > 1 || (stars === 1 && !line.endsWith('*'))) {
        warn(`${where}: "*" is only supported at the end of a path, its headers are skipped`);
        continue;
      }
      if (rules.length >= MAX_HEADER_RULES) {
        warn(`_headers: more than ${MAX_HEADER_RULES} paths; the rest is ignored`);
        break;
      }
      cur = { path: stars ? line.slice(0, -1) : line, prefix: stars === 1, headers: [] };
      rules.push(cur);
      continue;
    }
    if (!cur) {
      warn(`${where}: header without a valid path above it, skipped`);
      continue;
    }
    const m = /^([^:\s]+)\s*:\s*(.*)$/.exec(line);
    if (!m) {
      warn(`${where}: expected "Name: value", skipped`);
      continue;
    }
    const [, name, value] = m;
    if (!HEADER_NAME_RE.test(name)) {
      warn(`${where}: invalid header name "${name.slice(0, 64)}", skipped`);
      continue;
    }
    if (MANAGED_HEADERS.has(name.toLowerCase())) {
      warn(`${where}: ${name} is set by the server, skipped`);
      continue;
    }
    if (!value || value.length > MAX_VALUE || !HEADER_VALUE_RE.test(value)) {
      warn(`${where}: ${name}: empty, too long or unsupported characters (" \\ { } $ \`), skipped`);
      continue;
    }
    if (cur.headers.length >= MAX_HEADERS_PER_RULE || total >= MAX_HEADERS) {
      warn(`${where}: too many headers, skipped`);
      continue;
    }
    // The same header twice in one rule: values joined (as Netlify does).
    const same = cur.headers.find(([n]) => n.toLowerCase() === name.toLowerCase());
    if (same) {
      if (same[1].length + value.length + 2 <= MAX_VALUE) same[1] = `${same[1]}, ${value}`;
      continue;
    }
    cur.headers.push([name, value]);
    total++;
  }
  return { headers: rules.filter((r) => r.headers.length), warnings };
}

// ---------------- files on disk ----------------

export function siteRoot(slug: string, id: number) {
  if (!SLUG_RE.test(slug) || !Number.isInteger(id) || id < 1) throw new AgentError(400, 'invalid static site');
  return path.join(SITES, slug, String(id));
}

const metaFile = (slug: string, id: number) => `${siteRoot(slug, id)}.json`;

/**
 * Make an extracted tree safe to serve: no symlinks or special files (they
 * could point anywhere on the host), no dotfiles except .well-known, the rule
 * files removed (they are not content), dirs 755 and files 644.
 */
export async function sanitizeTree(dir: string, top = true): Promise<number> {
  let files = 0;
  await fs.chmod(dir, 0o755);
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    const drop =
      e.isSymbolicLink() ||
      (!e.isFile() && !e.isDirectory()) ||
      (e.name.startsWith('.') && !(top && e.name === '.well-known' && e.isDirectory())) ||
      (top && (e.name === '_redirects' || e.name === '_headers'));
    if (drop) {
      await fs.rm(p, { recursive: true, force: true });
      continue;
    }
    if (e.isDirectory()) files += await sanitizeTree(p, false);
    else {
      await fs.chmod(p, 0o644);
      files++;
    }
  }
  return files;
}

async function readRuleFile(file: string): Promise<string | null> {
  try {
    const st = await fs.lstat(file);
    if (!st.isFile()) return null;
    const fh = await fs.open(file, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, MAX_FILE + 1));
      await fh.read(buf, 0, buf.length, 0);
      return buf.toString('utf8');
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/** Rules and facts of an extracted tree (before sanitizeTree removes the rule files). */
export async function readSiteMeta(dir: string, framework: string): Promise<SiteMeta> {
  const warnings: string[] = [];
  const r = await readRuleFile(path.join(dir, '_redirects'));
  const h = await readRuleFile(path.join(dir, '_headers'));
  const red = parseRedirects(r ?? '');
  const hdr = parseHeaders(h ?? '');
  warnings.push(...red.warnings, ...hdr.warnings);
  const has404 = await fs
    .lstat(path.join(dir, '404.html'))
    .then((s) => s.isFile())
    .catch(() => false);
  // A front-end app (Vite / React) without its own 404 page routes in the
  // browser; plain HTML sites have real pages.
  const spa = red.spa || ((framework === 'vite' || framework === 'react') && !has404);
  return {
    framework,
    spa,
    has404,
    redirectsText: (r ?? '').slice(0, MAX_FILE),
    headersText: (h ?? '').slice(0, MAX_FILE),
    redirects: red.redirects.length,
    headers: hdr.headers.length,
    warnings: warnings.slice(0, MAX_WARNINGS + 1),
  };
}

/**
 * Copy /srv out of a built static-site image into sites/<slug>/<id>/ and
 * write its rules. The directory appears in one rename, complete.
 */
export async function extractSite(
  slug: string,
  id: number,
  image: string,
  framework: string,
  log: (s: string) => void,
): Promise<SiteMeta & { files: number }> {
  const root = siteRoot(slug, id);
  const tmp = `${root}.tmp-${process.pid}`;
  const name = `hangar-extract-${slug}-${id}`;
  await fs.mkdir(path.dirname(root), { recursive: true, mode: 0o755 });
  await fs.chmod(SITES, 0o755).catch(() => {});
  await fs.chmod(path.dirname(root), 0o755);
  // nginx workers (www-data) must be able to pass through $HANGAR_HOME
  // (traverse only: its other folders keep their own, closed modes).
  const home = await fs.stat(HANGAR_HOME);
  if (!(home.mode & 0o001)) {
    await fs.chmod(HANGAR_HOME, (home.mode & 0o7777) | 0o001);
    log(`[hangar] ${HANGAR_HOME} made traversable (o+x) so the proxy can read ${SITES}`);
  }
  await fs.rm(tmp, { recursive: true, force: true });
  await run('docker', ['rm', '-f', name], { timeoutMs: 30_000 });
  const c = await run('docker', ['create', '--name', name, image, 'true'], { timeoutMs: 120_000 });
  if (c.code !== 0) throw new Error(`could not read the built files: ${tail(c.stderr)}`);
  try {
    await fs.mkdir(tmp, { recursive: true });
    const cp = await run('docker', ['cp', `${name}:/srv/.`, tmp], { timeoutMs: 15 * 60_000 });
    if (cp.code !== 0) throw new Error(`could not copy the built files: ${tail(cp.stderr)}`);
  } finally {
    await run('docker', ['rm', '-f', name], { timeoutMs: 60_000 });
  }
  try {
    const meta = await readSiteMeta(tmp, framework);
    const files = await sanitizeTree(tmp);
    if (
      !(await fs
        .lstat(path.join(tmp, 'index.html'))
        .then((s) => s.isFile())
        .catch(() => false))
    )
      throw new Error('the build output has no index.html');
    for (const w of meta.warnings) log(`[hangar] warning: ${w}`);
    await fs.writeFile(`${tmp}.json`, JSON.stringify(meta), { mode: 0o644 });
    await fs.rm(root, { recursive: true, force: true });
    await fs.rename(tmp, root);
    await fs.rename(`${tmp}.json`, metaFile(slug, id));
    return { ...meta, files };
  } catch (e) {
    await fs.rm(tmp, { recursive: true, force: true });
    await fs.rm(`${tmp}.json`, { force: true });
    throw e;
  }
}

/** For a rollback: the files of an earlier deploy, extracted again from its kept image if they were pruned. */
export async function ensureSite(slug: string, image: string) {
  const m = new RegExp(`^hangar-app/${slug}:(\\d+)$`).exec(image);
  if (!m) throw new AgentError(400, 'invalid image');
  const id = Number(m[1]);
  const root = siteRoot(slug, id);
  const meta = await loadMeta(slug, id);
  if (
    meta &&
    (await fs
      .stat(root)
      .then((s) => s.isDirectory())
      .catch(() => false))
  )
    return { id, extracted: false, spa: meta.spa };
  if ((await run('docker', ['image', 'inspect', image], { timeoutMs: 20_000 })).code !== 0)
    throw new AgentError(422, 'that image is no longer kept');
  const fw = (
    await run('docker', ['image', 'inspect', '-f', '{{index .Config.Labels "hangar.framework"}}', image], {
      timeoutMs: 20_000,
    })
  ).stdout.trim();
  const out = await extractSite(slug, id, image, /^[a-z]{1,20}$/.test(fw) ? fw : 'html', () => {});
  return { id, extracted: true, spa: out.spa };
}

export async function loadMeta(slug: string, id: number): Promise<SiteMeta | null> {
  try {
    return JSON.parse(await fs.readFile(metaFile(slug, id), 'utf8')) as SiteMeta;
  } catch {
    return null;
  }
}

/** Remove the deploy dirs of an app except the given ids. */
export async function pruneSites(slug: string, keep: number[]) {
  const dir = path.join(SITES, slug);
  const want = new Set(keep.map(String));
  for (const f of await fs.readdir(dir).catch(() => [] as string[])) {
    const id = f.replace(/\.json$/, '');
    if (/^\d+$/.test(id) && !want.has(id)) await fs.rm(path.join(dir, f), { recursive: true, force: true });
    else if (/\.tmp-\d+/.test(f)) await fs.rm(path.join(dir, f), { recursive: true, force: true });
  }
}

export async function deleteSites(slug: string) {
  if (!SLUG_RE.test(slug)) throw new AgentError(400, 'invalid app slug');
  await fs.rm(path.join(SITES, slug), { recursive: true, force: true });
}

// ---------------- rendering helpers (nginx and Caddy) ----------------

// Long-lived files by extension; HTML and everything else is revalidated.
export const ASSET_EXTS = 'css|js|png|jpg|jpeg|gif|ico|svg|webp|avif|woff|woff2|ttf|eot|map';
const ROOT_RE = /^\/[A-Za-z0-9._/-]+$/;

/**
 * The response headers of a static site, one entry per header name: the
 * fallback value, the value for asset files (Cache-Control) and the site's
 * rules in file order (later rules win).
 */
export type HeaderPlan = {
  name: string;
  always: boolean;
  fallback: string;
  assets: string;
  rules: { path: string; prefix: boolean; value: string }[];
};
export function headerPlan(rules: HeaderRule[]): HeaderPlan[] {
  const plans: HeaderPlan[] = [
    { name: 'X-Frame-Options', always: true, fallback: 'SAMEORIGIN', assets: '', rules: [] },
    {
      name: 'Cache-Control',
      always: false,
      fallback: 'no-cache, must-revalidate',
      assets: 'public, max-age=3600',
      rules: [],
    },
  ];
  for (const r of rules)
    for (const [name, value] of r.headers) {
      let p = plans.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (!p) plans.push((p = { name, always: true, fallback: '', assets: '', rules: [] }));
      p.rules.push({ path: r.path, prefix: r.prefix, value });
    }
  return plans;
}

export type StaticSiteInput = { slug?: string; deploy?: number; cleanUrls?: boolean; spa?: string; stopped?: boolean };

/** Resolve a static site for rendering: its directory, settings and (re-checked) rules. */
export async function staticConfig(site: StaticSiteInput): Promise<StaticConfig> {
  const root = siteRoot(site.slug ?? '', Number(site.deploy));
  if (!ROOT_RE.test(root)) throw new Error(`static site ${site.slug}: unsupported characters in its path ${root}`);
  const meta = await loadMeta(site.slug!, Number(site.deploy));
  const red = parseRedirects(meta?.redirectsText ?? '');
  const hdr = parseHeaders(meta?.headersText ?? '');
  const has404 = meta?.has404 === true;
  return {
    root,
    cleanUrls: site.cleanUrls !== false,
    spa: site.spa === 'on' ? true : site.spa === 'off' ? false : meta?.spa === true,
    // A rule for /404.html would fight the error page.
    has404,
    redirects: red.redirects.filter((r) => !(has404 && !r.splat && r.from === '/404.html')),
    headers: hdr.headers,
    stopped: site.stopped === true,
  };
}
