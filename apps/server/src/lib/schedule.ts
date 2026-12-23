// Periodic background jobs: every(name, ms, fn).
// - A run never overlaps the previous one (a slow tick is skipped, not stacked).
// - Errors are logged, never thrown into the timer (one failing tick must not
//   kill the core).
// - Timers are unref'd (they do not keep the process alive on shutdown).
// - The last run, duration and error stay in memory (jobHealth()).

import { log } from '../../../agent/src/lib/log.ts';

export type JobHealth = {
  name: string;
  everyMs: number;
  running: boolean;
  runs: number;
  skipped: number;
  lastStart: string | null;
  lastMs: number | null;
  lastError: string | null;
};

const jobs = new Map<string, JobHealth>();

export function every(
  name: string,
  ms: number,
  fn: () => unknown,
  opts: { firstAfter?: number } = {},
): { stop: () => void; runNow: () => Promise<void> } {
  const h: JobHealth = {
    name,
    everyMs: ms,
    running: false,
    runs: 0,
    skipped: 0,
    lastStart: null,
    lastMs: null,
    lastError: null,
  };
  jobs.set(name, h);
  const tick = async () => {
    if (h.running) {
      h.skipped++;
      return;
    }
    h.running = true;
    const started = Date.now();
    h.lastStart = new Date(started).toISOString();
    try {
      await fn();
      h.lastError = null;
    } catch (e) {
      h.lastError = (e as Error)?.message ?? String(e);
      log.error(name, e);
    } finally {
      h.runs++;
      h.lastMs = Date.now() - started;
      h.running = false;
    }
  };
  const timer = setInterval(() => void tick(), ms);
  timer.unref();
  let first: NodeJS.Timeout | null = null;
  if (opts.firstAfter !== undefined) {
    first = setTimeout(() => void tick(), opts.firstAfter);
    first.unref();
  }
  return {
    stop() {
      clearInterval(timer);
      if (first) clearTimeout(first);
      jobs.delete(name);
    },
    runNow: tick,
  };
}

/** Health of every scheduled job (for the System page and debugging). */
export function jobHealth(): JobHealth[] {
  return [...jobs.values()].map((h) => ({ ...h }));
}
