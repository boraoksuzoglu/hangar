// REST endpoint list, generated from the Hono route registrations of the
// core (apps/server/src/http.ts and apps/server/src/routes/*.ts). It reads the
// source text: method, path, the
// middleware named in the registration, and whether the handler asks for a
// recent sign-in. The prose around it (auth, CSRF, errors) lives in
// content/docs/api/index.mdx.
import fs from 'node:fs';
import path from 'node:path';
import { BANNER_MD, DOCS, REPO, code, front, write } from './util.mjs';

const SERVER = 'apps/server/src';
const METHODS = 'get|post|put|patch|delete|all';

function sources() {
  const files = [path.join(SERVER, 'http.ts')];
  const routes = path.join(REPO, SERVER, 'routes');
  if (fs.existsSync(routes))
    for (const f of fs.readdirSync(routes).sort()) if (f.endsWith('.ts')) files.push(path.join(SERVER, 'routes', f));
  return files.map((f) => ({ file: f, text: fs.readFileSync(path.join(REPO, f), 'utf8') }));
}

/** Router variable → mount prefix, from `x.route('/prefix', y)` (nested mounts compose). */
function prefixes(all) {
  const parent = new Map();
  for (const { text } of all)
    for (const m of text.matchAll(/(\w+)\.route\(\s*'([^']*)'\s*,\s*(\w+)\s*\)/g))
      parent.set(m[3], { of: m[1], at: m[2] });
  const resolve = (v, seen = new Set()) => {
    const p = parent.get(v);
    if (!p || seen.has(v)) return '';
    seen.add(v);
    return resolve(p.of, seen) + p.at.replace(/\/$/, '');
  };
  return resolve;
}

/** Routers mounted after the `use('*', …)` that loads the session user: they need a session. */
function sessionRouters(all) {
  const out = new Set();
  for (const { text } of all)
    for (const m of text.matchAll(/^[ \t]*(\w+)\.use\(\s*'\*'[\s\S]*?^\}\);/gm))
      if (/sessionUser\(/.test(m[0]))
        for (const r of text.slice(m.index).matchAll(new RegExp(`\\b${m[1]}\\.route\\('[^']*',\\s*(\\w+)\\)`, 'g')))
          out.add(r[1]);
  return out;
}

function routes() {
  const all = sources();
  const prefixOf = prefixes(all);
  const needSession = sessionRouters(all);
  if (!needSession.size) throw new Error(`${SERVER}/routes: the session check was not found`);
  const out = [];
  for (const { file, text } of all) {
    const re = new RegExp(`^[ \\t]*(\\w+)\\.(${METHODS})\\(\\s*'([^']+)'([^\\n]*)`, 'gm');
    const found = [...text.matchAll(re)];
    found.forEach((m, i) => {
      const [, router, method, p, rest] = m;
      const end = i + 1 < found.length ? found[i + 1].index : text.length;
      const body = text.slice(m.index, end);
      const head = rest.split(/\basync\b|\(c\b|\(\)\s*=>/)[0];
      const admin = /\badminOnly\b/.test(head);
      const fresh = /\bfresh\(c\)/.test(body);
      const bearer = /Bearer/.test(body);
      let access;
      if (p === '/mcp') access = 'mcp-token';
      else if (p.startsWith('/__hangar/studio')) access = 'studio';
      else if (/x-hub-signature/.test(body)) access = 'signature';
      else if (needSession.has(router)) access = admin ? 'admin' : 'session';
      else if (bearer && /sessionUser\(/.test(body)) access = 'session-or-token';
      else if (bearer) access = 'token';
      else access = 'public';
      out.push({
        method: method.toUpperCase(),
        path: prefixOf(router) + p,
        access,
        fresh,
        file,
        line: text.slice(0, m.index).split('\n').length,
      });
    });
  }
  // The joined servers' WebSocket is upgraded outside Hono.
  const nodesTs = path.join(REPO, SERVER, 'servers/nodes.ts');
  if (fs.existsSync(nodesTs) && fs.readFileSync(nodesTs, 'utf8').includes('/api/nodes/connect'))
    out.push({ method: 'WS', path: '/api/nodes/connect', access: 'token', fresh: false });
  if (out.length < 10) throw new Error(`only ${out.length} routes found in ${SERVER}: did the route layout change?`);
  return out;
}

const L = {
  title: 'Endpoint reference',
  description: 'Every HTTP endpoint of the Hangar core, generated from the route registrations.',
  intro: (n) =>
    `This list is generated from the route registrations in the server code (${n} endpoints). It shows the method, the path and what a caller needs. Request and response bodies are not listed here: the panel is the reference client, and the [MCP tools](/docs/mcp/tools) are the stable, documented way to automate Hangar. Read [Using the API](/docs/api) first for sign-in, the CSRF header and the error format.`,
  legendTitle: 'Access',
  legend: {
    public: 'no sign-in',
    session: 'a signed-in panel session',
    admin: 'a session of an admin user',
    'session-or-token': 'a panel session or an MCP token (`Authorization: Bearer hgr_…`)',
    token: 'a joined server’s token (`Authorization: Bearer hgn_…`)',
    signature: 'a valid GitHub webhook signature',
    'mcp-token': 'an MCP token (`Authorization: Bearer hgr_…`), see [MCP](/docs/mcp)',
    studio: 'used by the proxy and the browser to open Supabase Studio (one-time ticket, then a Studio cookie)',
    fresh:
      'the action needs a recent sign-in confirmation (password, passkey or code within the last 10 minutes), unless the request comes from a trusted network or the user has no second factor',
  },
  other: 'Other',
  cols: ['Method', 'Path', 'Access'],
  freshTag: 'recent sign-in',
};

function section(p) {
  const m = /^\/api\/([^/]+)/.exec(p);
  return m ? m[1].replace(/\.(sh|tgz)$/, '') : null;
}

function page(list) {
  const out = [
    front({ title: L.title, description: L.description }),
    BANNER_MD(`${SERVER}/routes`),
    '',
    L.intro(list.length),
    '',
  ];
  out.push(`## ${L.legendTitle}`, '');
  for (const [k, v] of Object.entries(L.legend)) out.push(`- ${code(k === 'fresh' ? L.freshTag : k)}: ${v}`);
  out.push('');
  const groups = new Map();
  for (const r of list) {
    const s = section(r.path) ?? L.other;
    if (!groups.has(s)) groups.set(s, []);
    groups.get(s).push(r);
  }
  const names = [...groups.keys()].sort((a, b) => (a === L.other) - (b === L.other) || a.localeCompare(b));
  for (const g of names) {
    out.push(
      `## ${g === L.other ? L.other : code(`/api/${g}`)}`,
      '',
      `| ${L.cols.join(' | ')} |`,
      '| --- | --- | --- |',
    );
    for (const r of groups.get(g))
      out.push(
        `| ${code(r.method === 'ALL' ? '*' : r.method)} | ${code(r.path)} | ${code(r.access)}${r.fresh ? ` ${code(L.freshTag)}` : ''} |`,
      );
    out.push('');
  }
  return out.join('\n');
}

export async function genApi() {
  // Catch-alls (404s, the SPA fallback) are not endpoints.
  const list = routes().filter((r) => !r.path.includes('*'));
  return [write(path.join(DOCS, 'api/endpoints.mdx'), page(list))];
}
