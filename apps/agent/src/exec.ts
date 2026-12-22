import { spawn } from 'node:child_process';

// truncated: stdout went past the cap (2 MB, or `maxOutput`) and was cut; output that is
// parsed as a whole (JSON) must not be trusted then.
export type ExecResult = { code: number; stdout: string; stderr: string; truncated?: boolean };

// Run a command without a shell. Output is captured, never echoed: compose
// output can contain environment values on errors, so callers decide what
// (trimmed) part of stderr to return.
export function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; input?: string; env?: NodeJS.ProcessEnv; maxOutput?: number } = {},
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {});
    let stdout = '';
    let stderr = '';
    const cap = opts.maxOutput ?? 2_000_000;
    let truncated = false;
    child.stdout.on('data', (d) => {
      if (stdout.length < cap) stdout += d;
      else truncated = true;
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < 2_000_000) stderr += d;
    });
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          stderr += `\n[timeout after ${opts.timeoutMs} ms]`;
          child.kill('SIGTERM');
        }, opts.timeoutMs)
      : undefined;
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: String(e) });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, ...(truncated ? { truncated } : {}) });
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

export async function runOk(cmd: string, args: string[], opts: Parameters<typeof run>[2] = {}): Promise<string> {
  const r = await run(cmd, args, opts);
  if (r.code !== 0) throw new Error(`${cmd} ${args[0] ?? ''} failed (${r.code}): ${tail(r.stderr || r.stdout)}`);
  return r.stdout;
}

export function tail(s: string, lines = 8): string {
  return s.trim().split('\n').slice(-lines).join('\n');
}

// One operation at a time per key (project).
const locks = new Map<string, Promise<unknown>>();
export function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.then(fn);
  const entry: Promise<unknown> = next
    .catch(() => {})
    .finally(() => {
      if (locks.get(key) === entry) locks.delete(key);
    });
  locks.set(key, entry);
  return next;
}
