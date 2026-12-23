// CPU limits (Docker --cpus / compose `cpus:`): cores as a decimal, 0.1-64,
// at most two decimals. The panel checks the same; the agent checks again so
// nothing odd reaches a docker command line or a compose file.

import { AgentError } from '../supabase/projects.ts';

/** "0.5" / 1 / "2" -> "0.5" / "1" / "2"; undefined, null and "" -> undefined (no limit). */
export function parseCpus(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  if (!/^\d{1,2}(\.\d{1,2})?$/.test(s)) throw new AgentError(400, 'cpus like 0.5, 1 or 2');
  const n = Number(s);
  if (n < 0.1 || n > 64) throw new AgentError(400, 'cpus between 0.1 and 64');
  return String(n);
}

/** docker run/create arguments for a limit (none without one). */
export const cpusArgs = (cpus: string | undefined) => (cpus ? ['--cpus', cpus] : []);
