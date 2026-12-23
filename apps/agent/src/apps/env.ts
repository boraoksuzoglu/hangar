// Environment variables of an app.

import fs from 'node:fs/promises';
import path from 'node:path';
import { AgentError } from '../supabase/projects.ts';
import { receiptOf, writeReceipt } from '../lib/receipts.ts';
import { appDir } from './common.ts';

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// ---------------- env ----------------

export function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    const k = line.slice(0, i);
    if (ENV_KEY_RE.test(k)) out[k] = line.slice(i + 1);
  }
  return out;
}

export function validateEnv(values: Record<string, unknown>) {
  for (const [k, v] of Object.entries(values)) {
    if (!ENV_KEY_RE.test(k)) throw new AgentError(400, `invalid variable name: ${k}`);
    if (typeof v !== 'string' || /[\r\n\0]/.test(v)) throw new AgentError(400, `${k}: value must be one line`);
    if (v.length > 32_000) throw new AgentError(400, `${k}: value too long`);
  }
}

export async function readAppEnv(slug: string): Promise<Record<string, string>> {
  try {
    return parseEnvText(await fs.readFile(path.join(appDir(slug), 'env'), 'utf8'));
  } catch {
    return {};
  }
}

// receipt: a move's first write on this server. The app's folder must not
// be here yet; it is created and marked as that move's copy (receipts.ts).
export async function writeAppEnv(slug: string, values: Record<string, unknown>, receipt?: unknown) {
  validateEnv(values);
  const own = receiptOf(receipt);
  const dir = appDir(slug);
  if (own) {
    await fs.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
    await fs.mkdir(dir, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'EEXIST') throw new AgentError(409, `app ${slug} is already on this server`);
      throw e;
    });
    await writeReceipt(dir, own);
  }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const text = Object.entries(values)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const tmp = path.join(dir, `env.tmp-${process.pid}`);
  await fs.writeFile(tmp, text + (text ? '\n' : ''), { mode: 0o600 });
  await fs.rename(tmp, path.join(dir, 'env'));
  return { keys: Object.keys(values) };
}
