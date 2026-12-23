// MCP tool reference, generated from the tool definitions the server
// registers (apps/server/src/mcp/server.ts → the `ALL` list and the modules it
// spreads in), plus the prompts. Tool names, descriptions and schemas are
// English on purpose: they are what AI clients read.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { scratchServerEnv } from './server-env.mjs';
import { BANNER_MD, DOCS, REPO, WEBSITE, code, front, mdx, write } from './util.mjs';

const MCP_TS = 'apps/server/src/mcp/server.ts';

const FAMILIES = [
  { prefix: 'hangar_', title: 'Hangar' },
  { prefix: 'supabase_', title: 'Supabase projects' },
  { prefix: 'app_', title: 'Apps' },
  { prefix: 'service_', title: 'Services and ready-made apps' },
];

const L = {
  title: 'MCP tool reference',
  description: 'Every tool the Hangar MCP server offers, with its inputs and who may call it.',
  intro:
    'This page is generated from the tool definitions in the server code, so it always matches the version it was built from. Descriptions are the exact text AI clients receive.',
  legendTitle: 'Who sees a tool',
  legend: [
    ['read', 'changes nothing; offered to read-only tokens'],
    ['read-only mode', 'offered to read-only tokens, which it then only lets read'],
    ['destructive', 'deletes or replaces data; hidden from tokens with “Block deletion”'],
    ['admin', 'only for admin users'],
    ['limited token', 'offered to a token limited to chosen resources, when it reaches one the tool works on'],
    ['external', 'talks to a service outside your server (supabase.com, the Supabase docs)'],
  ],
  count: (n) => `${n} tools`,
  params: 'Inputs',
  none: 'No inputs.',
  cols: ['Name', 'Type', 'Required', 'Description'],
  yes: 'yes',
  no: '',
  promptsTitle: 'Prompts',
  promptsIntro:
    'Prompts are ready-made instructions a client can start from its prompt menu. They are not offered to read-only tokens.',
  adminOnly: 'admin only',
  args: 'Arguments',
};

/** The tool factories in the order `ALL` spreads them, with their modules. */
function toolFactories() {
  const src = fs.readFileSync(path.join(REPO, MCP_TS), 'utf8');
  const imports = new Map();
  for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*'\.\/([\w-]+)\.ts'/g))
    for (const name of m[1].split(',').map((s) => s.trim().replace(/^type\s+/, '')))
      if (name) imports.set(name, `apps/server/src/mcp/${m[2]}.ts`);
  const all = /const ALL\b[^=]*=\s*\[([\s\S]*?)\];/.exec(src);
  if (!all) throw new Error(`${MCP_TS}: the ALL tool list was not found`);
  const order = [...all[1].matchAll(/\.\.\.(\w+)\(\)/g)].map((m) => m[1]);
  if (!order.length) throw new Error(`${MCP_TS}: no tool factories in ALL`);
  return order.map((fn) => {
    const file = imports.get(fn);
    if (!file) throw new Error(`${MCP_TS}: cannot tell which module exports ${fn}()`);
    return { fn, file };
  });
}

function typeOf(s) {
  if (!s || typeof s !== 'object') return '';
  if (Array.isArray(s.enum)) return s.enum.map((v) => JSON.stringify(v)).join(' \\| ');
  if (Array.isArray(s.type)) return s.type.join(' \\| ');
  if (s.type === 'array') {
    const it = typeOf(s.items);
    return it ? `array of ${it.includes('|') ? `(${it})` : it}` : 'array';
  }
  if (s.type === 'object' && s.properties) return `object {${Object.keys(s.properties).join(', ')}}`;
  if (s.oneOf || s.anyOf) return (s.oneOf ?? s.anyOf).map(typeOf).filter(Boolean).join(' \\| ');
  return s.type ?? '';
}

function badges(t) {
  const b = [];
  if (t.read) b.push('read');
  else if (t.readOnlyOk) b.push('read-only mode');
  if (t.destructive) b.push('destructive');
  if (t.admin) b.push('admin');
  if (t.limited) b.push('limited token');
  if (t.external) b.push('external');
  return b;
}

function page(tools, prompts) {
  const out = [front({ title: L.title, description: L.description }), BANNER_MD(MCP_TS), '', L.intro, ''];
  out.push(`## ${L.legendTitle}`, '');
  for (const [k, v] of L.legend) out.push(`- ${code(k)}: ${v}`);
  out.push('');
  for (const fam of FAMILIES) {
    const list = tools.filter((t) => t.name.startsWith(fam.prefix));
    if (!list.length) continue;
    out.push(`## ${fam.title} (${code(fam.prefix + '*')})`, '', `${L.count(list.length)}.`, '');
    for (const t of list) {
      out.push(`### ${t.name}`, '');
      const b = badges(t);
      out.push(`**${mdx(t.title)}**${b.length ? ` · ${b.map(code).join(' ')}` : ''}`, '');
      out.push(mdx(t.description), '');
      const props = Object.entries(t.input?.properties ?? {});
      if (!props.length) {
        out.push(`_${L.none}_`, '');
        continue;
      }
      const req = new Set(t.input.required ?? []);
      out.push(`| ${L.cols.join(' | ')} |`, '| --- | --- | --- | --- |');
      for (const [name, s] of props)
        out.push(
          `| ${code(name)} | ${typeOf(s) ? code(typeOf(s).replace(/\\\|/g, '|')) : ''} | ${req.has(name) ? L.yes : L.no} | ${mdx(s?.description ?? '')} |`,
        );
      out.push('');
    }
  }
  const other = tools.filter((t) => !FAMILIES.some((f) => t.name.startsWith(f.prefix)));
  if (other.length) throw new Error(`tools without a known prefix: ${other.map((t) => t.name).join(', ')}`);
  if (prompts.length) {
    out.push(`## ${L.promptsTitle}`, '', L.promptsIntro, '');
    for (const p of prompts) {
      out.push(
        `### ${p.name}`,
        '',
        `**${mdx(p.title)}**${p.admin ? ` · ${code(L.adminOnly)}` : ''}`,
        '',
        mdx(p.description),
        '',
      );
      if (p.arguments?.length) {
        out.push(`${L.args}:`, '');
        for (const a of p.arguments)
          out.push(`- ${code(a.name)}${a.required ? ` (${L.yes})` : ''}: ${mdx(a.description)}`);
        out.push('');
      }
    }
  }
  return out.join('\n');
}

export async function genMcp() {
  scratchServerEnv();
  const tools = [];
  for (const { fn, file } of toolFactories()) {
    const mod = await import(pathToFileURL(path.join(REPO, file)).href);
    if (typeof mod[fn] !== 'function') throw new Error(`${file} does not export ${fn}()`);
    tools.push(...mod[fn]());
  }
  const names = new Set();
  for (const t of tools) {
    if (names.has(t.name)) throw new Error(`duplicate MCP tool ${t.name}`);
    names.add(t.name);
  }
  let prompts = [];
  const promptsFile = path.join(REPO, 'apps/server/src/mcp/prompts.ts');
  if (fs.existsSync(promptsFile)) prompts = (await import(pathToFileURL(promptsFile).href)).PROMPTS ?? [];

  const summary = {
    total: tools.length,
    families: FAMILIES.map((f) => ({
      prefix: f.prefix,
      count: tools.filter((t) => t.name.startsWith(f.prefix)).length,
    })),
    prompts: prompts.map((p) => p.name),
  };
  return [
    write(path.join(DOCS, 'mcp/tools.mdx'), page(tools, prompts)),
    write(path.join(WEBSITE, 'src/generated/mcp-summary.json'), JSON.stringify(summary, null, 2) + '\n'),
  ];
}
