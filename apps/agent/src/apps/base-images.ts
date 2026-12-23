// Base images of app builds: which image a Dockerfile starts FROM, and the
// registry digest of that tag now. When a tag gets a new digest (security
// fixes in node:22-alpine…), apps built on the old one should be redeployed.

import fs from 'node:fs/promises';
import { run } from '../lib/exec.ts';

// FROM lines of a Dockerfile, without build stages, scratch and ARG-based refs.
export async function fromImages(dockerfile: string): Promise<string[]> {
  const text = await fs.readFile(dockerfile, 'utf8').catch(() => '');
  const stages = new Set<string>();
  const refs: string[] = [];
  for (const line of text.split('\n')) {
    const m = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (!m) continue;
    const ref = m[1];
    if (!stages.has(ref.toLowerCase()) && ref !== 'scratch' && !ref.includes('$') && !refs.includes(ref))
      refs.push(ref);
    if (m[2]) stages.add(m[2].toLowerCase());
  }
  return refs;
}

export async function digestOf(ref: string): Promise<string | null> {
  if (!/^[a-z0-9][a-z0-9._/:@-]{0,250}$/i.test(ref)) return null;
  const r = await run('docker', ['buildx', 'imagetools', 'inspect', ref], { timeoutMs: 60_000 });
  return r.code === 0 ? (/^Digest:\s+(sha256:[a-f0-9]{64})/m.exec(r.stdout)?.[1] ?? null) : null;
}

export async function digests(input: { refs?: unknown }) {
  const refs = Array.isArray(input.refs)
    ? input.refs.filter((x): x is string => typeof x === 'string').slice(0, 100)
    : [];
  const out: Record<string, string | null> = {};
  for (const ref of refs) out[ref] = await digestOf(ref);
  return out;
}
