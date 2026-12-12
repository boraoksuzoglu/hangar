// End-to-end test of Hangar's single MCP endpoint, as an MCP client would use it.
//   env: MCP_URL (https://panel/mcp), MCP_TOKEN_FILE (file with an all-projects token),
//        MCP_RO_TOKEN_FILE (read-only token limited to the first project), PROJECTS=a,b
// Creates a table in each project through apply_migration, checks the other
// tools, then drops what it created. The tokens are never printed.
import fs from 'node:fs';

const url = process.env.MCP_URL;
const token = fs.readFileSync(process.env.MCP_TOKEN_FILE, 'utf8').trim();
const roToken = fs.readFileSync(process.env.MCP_RO_TOKEN_FILE, 'utf8').trim();
const projects = (process.env.PROJECTS ?? '').split(',').filter(Boolean);
if (!url || projects.length < 2) throw new Error('need MCP_URL and two PROJECTS');

let id = 0;
async function rpc(tok, method, params = {}, query = '') {
  const res = await fetch(url + query, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${tok}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(method === 'initialize' ? {} : { 'mcp-protocol-version': '2025-06-18' }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  });
  const text = await res.text();
  const line = text.split('\n').find((l) => l.startsWith('data: '));
  let json = null;
  try {
    json = JSON.parse(line ? line.slice(6) : text);
  } catch {}
  return { status: res.status, json, text };
}
async function tool(tok, name, args, query = '') {
  const r = await rpc(tok, 'tools/call', { name, arguments: args }, query);
  const content = r.json?.result?.content?.map((c) => c.text).join('\n') ?? JSON.stringify(r.json);
  return { isError: !!r.json?.result?.isError || !!r.json?.error, text: content };
}

const results = [];
async function step(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push(true);
    console.log(`PASS ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    results.push(false);
    console.log(`FAIL ${name}: ${String(e.message).slice(0, 400)}`);
  }
}
const ok = (c, m) => {
  if (!c) throw new Error(m);
};

await step('no token -> 401', async () => ok((await rpc('bad', 'tools/list')).status === 401, 'expected 401'));
await step('initialize', async () => {
  const r = await rpc(token, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'hangar-e2e', version: '1' },
  });
  ok(r.status === 200 && r.json?.result?.serverInfo, r.text.slice(0, 200));
});
await step('tools/list has the main tools', async () => {
  const names = (await rpc(token, 'tools/list')).json.result.tools.map((t) => t.name);
  for (const n of [
    'hangar_status',
    'supabase_list_projects',
    'supabase_execute_sql',
    'supabase_apply_migration',
    'supabase_list_tables',
    'supabase_list_migrations',
    'supabase_generate_types',
    'supabase_get_project',
    'supabase_get_advisors',
    'supabase_get_logs',
    'supabase_update_auth_config',
    'app_create',
    'app_write_files',
  ])
    ok(names.includes(n), `missing ${n}`);
});
await step('supabase_list_projects shows both projects', async () => {
  const r = await tool(token, 'supabase_list_projects', {});
  for (const p of projects) ok(r.text.includes(`"${p}"`), `${p} not listed: ${r.text.slice(0, 300)}`);
});

const table = `mcp_e2e_${Date.now()}`;
for (const p of projects) {
  await step(`[${p}] supabase_apply_migration creates a table`, async () => {
    const r = await tool(token, 'supabase_apply_migration', {
      project: p,
      name: `create_${table}`,
      query: `create table public.${table} (id bigint generated always as identity primary key, note text not null); alter table public.${table} enable row level security;`,
    });
    ok(!r.isError, r.text);
  });
  await step(`[${p}] list_tables sees it`, async () => {
    const r = await tool(token, 'supabase_list_tables', { project: p, schemas: ['public'] });
    ok(r.text.includes(table), r.text.slice(0, 300));
  });
  await step(`[${p}] list_migrations sees it`, async () => {
    const r = await tool(token, 'supabase_list_migrations', { project: p });
    ok(r.text.includes(`create_${table}`), r.text.slice(0, 300));
  });
  await step(`[${p}] execute_sql insert + select`, async () => {
    const r = await tool(token, 'supabase_execute_sql', {
      project: p,
      query: `insert into public.${table} (note) values ('hello from mcp') returning note`,
    });
    ok(r.text.includes('hello from mcp'), r.text.slice(0, 300));
  });
  await step(`[${p}] generate_typescript_types`, async () => {
    const r = await tool(token, 'supabase_generate_types', { project: p });
    ok(r.text.includes(table) && r.text.includes('Database'), r.text.slice(0, 200));
  });
  await step(`[${p}] get_project_url + get_publishable_keys`, async () => {
    const u = await tool(token, 'supabase_get_project', { project: p });
    ok(u.text.includes(`https://`), u.text);
    ok(u.text.includes('sb_publishable_'), 'no publishable key');
  });
  await step(`[${p}] get_advisors security`, async () => {
    const r = await tool(token, 'supabase_get_advisors', { project: p, type: 'security' });
    ok(!r.isError, r.text.slice(0, 300));
  });
  await step(`[${p}] get_logs auth`, async () => {
    const r = await tool(token, 'supabase_get_logs', { project: p, service: 'auth' });
    ok(!r.isError, r.text.slice(0, 300));
  });
}

await step('read_only=true URL blocks writes', async () => {
  const r = await tool(
    token,
    'supabase_execute_sql',
    { project: projects[0], query: `insert into public.${table} (note) values ('x')` },
    '?read_only=true',
  );
  ok(/read-only/i.test(r.text), r.text.slice(0, 300));
});
await step('read-only token: no writes, COMMIT trick blocked', async () => {
  const a = await tool(roToken, 'supabase_execute_sql', { query: `delete from public.${table}` });
  ok(/read-only/i.test(a.text), a.text.slice(0, 300));
  const b = await tool(roToken, 'supabase_execute_sql', { query: `commit; drop table public.${table}` });
  ok(/read-only/i.test(b.text), b.text.slice(0, 300));
  const c = await tool(roToken, 'supabase_execute_sql', { query: `select count(*) as n from public.${table}` });
  ok(/\\?"n\\?":\s*1\b/.test(c.text), c.text.slice(0, 300));
});
await step('project-limited token cannot reach the other project', async () => {
  const r = await rpc(roToken, 'tools/list', {}, `?project_ref=${projects[1]}`);
  ok(r.status === 403, `status ${r.status}`);
});

for (const p of projects)
  await step(`[${p}] cleanup`, async () => {
    const r = await tool(token, 'supabase_execute_sql', {
      project: p,
      query: `drop table if exists public.${table}; delete from supabase_migrations.schema_migrations where name = 'create_${table}';`,
    });
    ok(!r.isError, r.text);
  });

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
