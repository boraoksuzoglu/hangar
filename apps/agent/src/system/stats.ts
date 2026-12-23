// Statistics: requests per minute (from the access logs of Hangar's own
// nginx vhosts; read and emptied every minute) and sizes (database,
// Storage files).

import fs from 'node:fs/promises';
import path from 'node:path';
import { run } from '../lib/exec.ts';
import { LOGS } from '../proxy/nginx.ts';
import { AgentError, projectDir } from '../supabase/projects.ts';
import { projectBucket } from '../supabase/storage-bucket.ts';
import { storageObjects } from '../supabase/storage-files.ts';

const MONTHS: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};
// combined: addr - user [10/Dec/2026:14:32:01 +0300] "GET /rest/v1/x HTTP/1.1" 200 123 "ref" "ua"
const LINE =
  /\[(\d{2})\/(\w{3})\/(\d{4}):(\d{2}):(\d{2}):\d{2} ([+-])(\d{2})(\d{2})\] "\S+ \/(\w+)?[^"]*" (\d{3}) (\d+)/;

export type Bucket = {
  key: string;
  ts: number;
  n: number;
  e4: number;
  e5: number;
  bytes: number;
  api: Record<string, number>;
};

export async function readRequests(): Promise<{ buckets: Bucket[] }> {
  const files = (await fs.readdir(LOGS).catch(() => [] as string[])).filter((f) =>
    /^(project|app)-[a-z0-9-]+\.log$/.test(f),
  );
  const map = new Map<string, Bucket>();
  for (const f of files) {
    const file = path.join(LOGS, f);
    let text: string;
    try {
      text = await fs.readFile(file, 'utf8');
      // nginx appends (O_APPEND), so emptying the file is safe.
      await fs.truncate(file, 0);
    } catch {
      continue;
    }
    const key = f.replace(/\.log$/, '');
    for (const line of text.split('\n')) {
      const m = LINE.exec(line);
      if (!m) continue;
      const off = (m[6] === '-' ? -1 : 1) * (Number(m[7]) * 60 + Number(m[8]));
      const ts = Math.floor(
        (Date.UTC(Number(m[3]), MONTHS[m[2]] ?? 0, Number(m[1]), Number(m[4]), Number(m[5])) - off * 60_000) / 1000,
      );
      const id = `${key}@${ts}`;
      const b = map.get(id) ?? { key, ts, n: 0, e4: 0, e5: 0, bytes: 0, api: {} };
      const status = Number(m[10]);
      b.n++;
      if (status >= 500) b.e5++;
      else if (status >= 400) b.e4++;
      b.bytes += Number(m[11]);
      if (m[9]) b.api[m[9]] = (b.api[m[9]] ?? 0) + 1;
      // Image transformations (imgproxy) are counted on their own as well.
      if (m[9] === 'storage' && line.includes(' /storage/v1/render/')) b.api.render = (b.api.render ?? 0) + 1;
      map.set(id, b);
    }
  }
  return { buckets: [...map.values()] };
}

export async function projectSizes(slug: string) {
  const dir = projectDir(slug);
  const db = await run(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'db',
      'psql',
      '-U',
      'supabase_admin',
      '-d',
      'postgres',
      '-tAc',
      `select pg_database_size('postgres')`,
    ],
    { cwd: dir, timeoutMs: 60_000 },
  );
  if (db.code !== 0) throw new AgentError(409, 'database not running');
  // In a bucket: what the database says about it.
  if (await projectBucket(dir)) {
    let storage = 0;
    for await (const row of storageObjects(dir)) storage += row[5] ?? 0;
    return { db: Number(db.stdout.trim()) || 0, storage };
  }
  const du = await run('du', ['-sk', path.join(dir, 'volumes/storage')], { timeoutMs: 120_000 });
  return { db: Number(db.stdout.trim()) || 0, storage: (Number(du.stdout.split(/\s/)[0]) || 0) * 1024 };
}
