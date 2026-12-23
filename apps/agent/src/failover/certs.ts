// Certificates of protected addresses. The server that stands by cannot
// request its own (the address points at the other one), so it gets those of
// the server that serves them, through the core. Once the address has moved
// here for good, the proxy renews as usual: a copied certificate is only used
// while it stays valid for a week (less for a short-lived one).
//
//   nginx: the host helper copies them to proxy/nginx/certs-out (the agent has
//          no access to /etc/letsencrypt); received ones are named in
//          proxy/nginx/external/<domain>, like any certificate it reuses.
//   caddy: read from Caddy's own storage; received ones are named in the
//          site's block (proxy/caddy.ts).

import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { agentConfig } from '../lib/config.ts';
import { run } from '../lib/exec.ts';
import { AgentError, HANGAR_HOME } from '../supabase/projects.ts';
import { validDomain, triggerHelper } from '../proxy/nginx.ts';

export type Cert = { crt: string; key: string };

export const COPY_MIN_MS = 7 * 86_400_000;
const NGINX = path.join(HANGAR_HOME, 'proxy/nginx');
const CADDY = path.join(HANGAR_HOME, 'proxy/caddy');
const received = () => path.join(agentConfig().proxyMode === 'caddy' ? CADDY : NGINX, 'certs-in');

/** Valid for this name, long enough, and the key belongs to it. */
export function certProblem(domain: string, c: Cert, now = Date.now()): string | null {
  try {
    const x = new X509Certificate(c.crt);
    if (!x.checkHost(domain)) return 'it does not cover the name';
    if (!x.checkPrivateKey(createPrivateKey(c.key))) return 'the key does not belong to it';
    // A week, or less for one that is short-lived anyway.
    const life = Date.parse(x.validTo) - Date.parse(x.validFrom);
    if (Date.parse(x.validTo) - now < Math.min(COPY_MIN_MS, life / 6)) return 'it ends soon';
    return null;
  } catch {
    return 'it cannot be read';
  }
}
const ends = (c: Cert) => Date.parse(new X509Certificate(c.crt).validTo);

function names(input: unknown) {
  const list = Array.isArray(input) ? input.map(String) : [];
  const wrong = list.find((d) => !validDomain(d));
  if (wrong || list.length > 1000) throw new AgentError(400, 'invalid domain');
  return list;
}

/** The certificates this server serves these addresses with (without those it has none for). */
export async function exportCerts(input: { domains?: unknown }) {
  const domains = names(input.domains);
  const out: Record<string, Cert> = {};
  if (agentConfig().proxyMode === 'none') return { certs: out };
  if (agentConfig().proxyMode === 'nginx') await askHelper(domains);
  for (const d of domains) {
    const all =
      agentConfig().proxyMode === 'nginx' ? await pairAt(path.join(NGINX, 'certs-out'), [d]) : await caddyCerts(d);
    const best = all.filter((c) => !certProblem(d, c)).sort((a, b) => ends(b) - ends(a))[0];
    if (best) out[d] = best;
  }
  return { certs: out };
}

async function pairAt(dir: string, bases: string[]): Promise<Cert[]> {
  const read = (f: string) => fs.readFile(path.join(dir, f), 'utf8').catch(() => '');
  const pairs = await Promise.all(
    bases.map(async (b) => ({ crt: await read(`${b}.crt`), key: await read(`${b}.key`) })),
  );
  return pairs.filter((c) => c.crt && c.key);
}

// The helper runs on the host whenever its trigger changes; a new address
// is waited for a little, everything else is there from the last time.
async function askHelper(domains: string[]) {
  const dir = path.join(NGINX, 'certs-out');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700);
  await fs.writeFile(path.join(dir, 'wanted'), domains.map((d) => `${d}\n`).join(''));
  await triggerHelper();
  for (let i = 0; i < 20; i++) {
    const there = await fs.readdir(dir);
    if (domains.every((d) => there.includes(`${d}.crt`))) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** Those Caddy got itself. */
async function ownCerts(domain: string): Promise<Cert[]> {
  const caddy = (args: string[]) =>
    run('docker', ['exec', agentConfig().caddyContainer, ...args], { timeoutMs: 30_000 });
  const found = await caddy(['find', '/data/caddy/certificates', '-name', `${domain}.crt`]);
  const own: Cert[] = [];
  for (const file of found.stdout.split('\n').filter((f) => f.endsWith('.crt'))) {
    const [crt, key] = [await caddy(['cat', file]), await caddy(['cat', file.replace(/\.crt$/, '.key')])];
    if (crt.code === 0 && key.code === 0) own.push({ crt: crt.stdout, key: key.stdout });
  }
  return own;
}

async function caddyCerts(domain: string): Promise<Cert[]> {
  const copy = await copiedCert(domain);
  return [...(await ownCerts(domain)), ...(copy ? await pairAt(received(), [copy]) : [])];
}

const print = (c: Cert) => new X509Certificate(c.crt).fingerprint256;

/**
 * Keeps certificates from the other server. Those already here stay for the
 * addresses in `keep` (this server may be the one that serves them by now)
 * and go for all others. The
 * names change with the content: neither proxy reads a file again that is
 * still called the same.
 */
export async function importCerts(input: { certs?: Record<string, Cert>; keep?: unknown }) {
  if (agentConfig().proxyMode === 'none') return { changed: false, rejected: {}, have: [] };
  const certs = input.certs ?? {};
  const domains = names(Object.keys(certs));
  const dir = received();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700);
  const rejected: Record<string, string> = {};
  const keep = new Set<string>();
  const own: string[] = [];
  let changed = false;
  for (const d of names(input.keep)) {
    const have = domains.includes(d) ? null : await copiedCert(d);
    if (have) keep.add(have);
  }
  for (const d of domains) {
    const problem = certProblem(d, certs[d]);
    const before = await copiedCert(d);
    if (problem) {
      rejected[d] = problem;
      if (before) keep.add(before);
      continue;
    }
    // Its own, back from the other server. Caddy must not get it as a file as
    // well: it drops a certificate it has twice when it loads new settings.
    if (agentConfig().proxyMode === 'caddy' && (await ownCerts(d)).some((c) => print(c) === print(certs[d]))) {
      own.push(d);
      if (before) changed = true;
      continue;
    }
    const base = `${d}-${createHash('sha256').update(certs[d].crt).digest('hex').slice(0, 12)}`;
    keep.add(base);
    if (base === before) continue;
    await fs.writeFile(path.join(dir, `${base}.key`), certs[d].key, { mode: 0o600 });
    await fs.writeFile(path.join(dir, `${base}.crt`), certs[d].crt, { mode: 0o600 });
    changed = true;
  }
  if (agentConfig().proxyMode === 'nginx') {
    const external = path.join(NGINX, 'external');
    await fs.mkdir(external, { recursive: true });
    for (const base of keep) {
      const file = path.join(external, base.replace(/-[0-9a-f]{12}$/, ''));
      const line = `${dir}/${base}.crt ${dir}/${base}.key\n`;
      if ((await fs.readFile(file, 'utf8').catch(() => '')) !== line) {
        await fs.writeFile(file, line);
        changed = true;
      }
    }
    // A name without its file would break the site.
    const names = new Set([...keep].map((b) => b.replace(/-[0-9a-f]{12}$/, '')));
    for (const f of await fs.readdir(external)) {
      const file = path.join(external, f);
      if (names.has(f) || !(await fs.readFile(file, 'utf8').catch(() => '')).startsWith(`${dir}/`)) continue;
      await fs.rm(file, { force: true });
      changed = true;
    }
  }
  for (const f of await fs.readdir(dir))
    if (!keep.has(f.replace(/\.(crt|key)$/, ''))) await fs.rm(path.join(dir, f), { force: true });
  if (changed && agentConfig().proxyMode === 'nginx') await triggerHelper();
  return { changed, rejected, have: [...own, ...[...keep].map((b) => b.replace(/-[0-9a-f]{12}$/, ''))] };
}

/** The name (without .crt / .key) of a usable copy for this address. */
export async function copiedCert(domain: string): Promise<string | null> {
  const dir = received();
  for (const f of (await fs.readdir(dir).catch(() => [] as string[])).sort()) {
    if (!f.startsWith(`${domain}-`) || !/^-[0-9a-f]{12}\.crt$/.test(f.slice(domain.length))) continue;
    const base = f.slice(0, -4);
    const [pair] = await pairAt(dir, [base]);
    if (pair && !certProblem(domain, pair)) return base;
  }
  return null;
}
