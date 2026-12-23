// Staging -> live: the schema differences between two projects on this
// server, as an ordered migration (Supabase's pg-delta engine, the one
// `supabase db diff` uses, with its "supabase" profile so platform schemas
// are left alone). Plan first (shown as SQL), apply on confirmation; the
// plan is fingerprinted, so it only applies to the database it was made for.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { run, tail, withLock } from '../lib/exec.ts';
import { parseEnv } from './project-env.ts';
import { AgentError, HANGAR_HOME, projectDir } from './projects.ts';

const require = createRequire(import.meta.url);
// Resolved when used (a missing package must not stop the agent).
const bin = () => path.join(path.dirname(require.resolve('@supabase/pg-delta')), 'cli/main.js');
const ROOT = path.join(HANGAR_HOME, 'schemadiff');
const ID_RE = /^[a-f0-9]{16}$/;

// The project's database, reached from the host network by container IP.
async function conn(slug: string) {
  const dir = projectDir(slug);
  if (!existsSync(path.join(dir, '.env'))) throw new AgentError(404, `project ${slug} not found`);
  const env = parseEnv(await fs.readFile(path.join(dir, '.env'), 'utf8'));
  const r = await run(
    'docker',
    [
      'inspect',
      '-f',
      `{{(index .NetworkSettings.Networks "hangar-${slug}_default").IPAddress}}`,
      `hangar-${slug}-db-1`,
    ],
    { timeoutMs: 30_000 },
  );
  const ip = r.stdout.trim();
  if (r.code !== 0 || !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) throw new AgentError(409, `${slug}: database is not running`);
  return {
    ip,
    password: env.get('POSTGRES_PASSWORD') ?? '',
    url: `postgresql://postgres@${ip}:5432/postgres?sslmode=disable`,
  };
}

async function pgdelta(args: string[], conns: { ip: string; password: string }[], timeoutMs: number) {
  await fs.mkdir(ROOT, { recursive: true, mode: 0o700 });
  const pass = path.join(ROOT, `.pgpass-${crypto.randomBytes(6).toString('hex')}`);
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
  await fs.writeFile(pass, conns.map((c) => `${c.ip}:5432:postgres:postgres:${esc(c.password)}`).join('\n') + '\n', {
    mode: 0o600,
  });
  try {
    return await run(process.execPath, [bin(), ...args], { timeoutMs, env: { ...process.env, PGPASSFILE: pass } });
  } finally {
    await fs.rm(pass, { force: true });
  }
}

export async function planDiff(target: string, source: string) {
  if (target === source) throw new AgentError(400, 'pick two different projects');
  const [live, staging] = await Promise.all([conn(target), conn(source)]);
  const id = crypto.randomBytes(8).toString('hex');
  const dir = path.join(ROOT, id);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify({ target, source, at: new Date().toISOString() }));
  // current = live, desired = staging: the plan turns live into staging.
  const p = await pgdelta(
    [
      'plan',
      '--source',
      live.url,
      '--desired',
      staging.url,
      '--profile',
      'supabase',
      '--out',
      path.join(dir, 'plan.json'),
    ],
    [live, staging],
    10 * 60_000,
  );
  if (p.code !== 0) throw new AgentError(500, `plan failed: ${tail(p.stderr || p.stdout, 8)}`);
  if (!existsSync(path.join(dir, 'plan.json')))
    return { id, empty: true, sql: '', actions: 0, hazards: [], output: tail(p.stdout, 20) };
  const r = await pgdelta(
    ['render', '--plan', path.join(dir, 'plan.json'), '--out', path.join(dir, 'migration.sql'), '--allow-drops'],
    [],
    120_000,
  );
  if (r.code !== 0 && /no changes|no actions/i.test(r.stdout + r.stderr)) {
    await fs.rm(dir, { recursive: true, force: true });
    return { id, empty: true, sql: '', actions: 0, hazards: [], output: '' };
  }
  if (r.code !== 0) throw new AgentError(500, `render failed: ${tail(r.stderr || r.stdout, 8)}`);
  const sql = await fs.readFile(path.join(dir, 'migration.sql'), 'utf8').catch(() => '');
  const statements = sql.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--'));
  // What can lose data or lock a table for long, read from the SQL itself.
  const hazards = [
    ...(/^\s*DROP (TABLE|SCHEMA)\b/im.test(sql) ? ['drops a table'] : []),
    ...(/DROP COLUMN/i.test(sql) ? ['drops a column'] : []),
    ...(/ALTER COLUMN [^;]+ TYPE/i.test(sql) ? ['changes a column type (rewrites the table)'] : []),
  ];
  return { id, empty: statements.length === 0, sql, actions: statements.length, hazards, output: tail(p.stdout, 20) };
}

export async function applyDiff(id: string, input: { allowDataLoss?: boolean }) {
  if (!ID_RE.test(id)) throw new AgentError(400, 'invalid id');
  const dir = path.join(ROOT, id);
  const meta = JSON.parse(await fs.readFile(path.join(dir, 'meta.json'), 'utf8').catch(() => 'null')) as {
    target: string;
    source: string;
  } | null;
  if (!meta || !existsSync(path.join(dir, 'plan.json'))) throw new AgentError(404, 'plan not found; make it again');
  return withLock(meta.target, async () => {
    const live = await conn(meta.target);
    const r = await pgdelta(
      [
        'apply',
        '--plan',
        path.join(dir, 'plan.json'),
        '--target',
        live.url,
        '--profile',
        'supabase',
        ...(input.allowDataLoss ? ['--allow-data-loss'] : []),
      ],
      [live],
      60 * 60_000,
    );
    const output = tail(`${r.stdout}\n${r.stderr}`, 40);
    if (r.code !== 0) throw new AgentError(500, `apply failed: ${output}`);
    await fs.rm(dir, { recursive: true, force: true });
    return { applied: true, output };
  });
}
