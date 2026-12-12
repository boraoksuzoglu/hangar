// `node apps/agent/src/link-check.ts`, inside the agent container: asks the
// running agent (its socket, /health) whether this joined server's link to
// the panel is up. ./hangar up waits on it; unlike the agent's log lines it
// does not depend on HANGAR_LOG_LEVEL or HANGAR_LOG_FORMAT.
//
// Prints the state and exits 0 when linked, 3 when the panel refused the
// token, 1 otherwise (still connecting, agent not answering yet, not joined).

import http from 'node:http';
import path from 'node:path';

export type LinkState = 'linked' | 'refused' | 'connecting' | 'not-joined' | 'no-answer';

/** The agent's answer at `socket` (a unix socket path, or a localhost port). */
export function askLinkState(socket: string, token: string, timeoutMs = 3_000): Promise<LinkState> {
  return new Promise((resolve) => {
    const where = /^\d+$/.test(socket) ? { host: '127.0.0.1', port: Number(socket) } : { socketPath: socket };
    const req = http.get(
      { ...where, path: '/health', headers: { authorization: `Bearer ${token}` }, timeout: timeoutMs },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (raw += c));
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve('no-answer');
          try {
            const panel = (JSON.parse(raw) as { panel?: unknown }).panel;
            resolve(panel === 'linked' || panel === 'refused' || panel === 'connecting' ? panel : 'not-joined');
          } catch {
            resolve('no-answer');
          }
        });
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve('no-answer'));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const state = await askLinkState(process.env.HANGAR_AGENT_SOCKET ?? '', process.env.HANGAR_AGENT_TOKEN ?? '');
  process.stdout.write(state + '\n');
  process.exit(state === 'linked' ? 0 : state === 'refused' ? 3 : 1);
}
