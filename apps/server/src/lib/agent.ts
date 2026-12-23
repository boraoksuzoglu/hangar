// Client for the agent's JSON API on its unix socket.

import http from 'node:http';
import { config } from './config.ts';
import { HttpError, isErrorCode, type ErrorCode, type ErrorParams } from './errors.ts';
import { publicDetail } from '../../../agent/src/lib/log.ts';

/**
 * An error answered by an agent (local or on a joined server). Agent messages
 * are English; they pass through as AGENT_ERROR with the text in
 * params.detail, unless the agent sent a catalog code of its own. The text is
 * cleaned once more here (an older agent sends it raw): no diagnostics
 * section, no secrets, capped (log.ts publicDetail). It ends up in API
 * answers, status messages and notifications; the agent's log keeps the
 * whole message for the operator.
 */
export class AgentRequestError extends HttpError {
  constructor(status: number, code: ErrorCode, params?: ErrorParams) {
    super(status, code, params);
    this.name = 'AgentRequestError';
  }
  /** From an agent's error body: {error, code?, params?}. */
  static fromBody(status: number, json: { error?: unknown; code?: unknown; params?: unknown }) {
    if (isErrorCode(json.code)) {
      const params = json.params && typeof json.params === 'object' ? (json.params as ErrorParams) : undefined;
      const clean = params
        ? Object.fromEntries(Object.entries(params).map(([k, v]) => [k, typeof v === 'string' ? publicDetail(v) : v]))
        : undefined;
      return new AgentRequestError(status, json.code, clean);
    }
    return new AgentRequestError(status, 'AGENT_ERROR', { detail: publicDetail(String(json.error ?? 'agent error')) });
  }
}

// Apps and services can live on a joined server: their calls
// (/apps/<slug>/..., /services/<slug>/...) go to that server's agent. What
// belongs to no server (undefined) is asked where the core runs.
type Remote = {
  serverFor: (path: string) => number | null | undefined;
  send: (server: number | null, method: string, path: string, body: unknown, timeoutMs: number) => Promise<any>;
};
let remote: Remote | null = null;
export function setRemote(r: Remote) {
  remote = r;
}

/** The agent for `path`: on the server of the app, service or project it names. */
export function agent<T = any>(method: string, path: string, body?: unknown, timeoutMs = 900_000): Promise<T> {
  const server = remote?.serverFor(path);
  if (server !== undefined) return remote!.send(server, method, path, body, timeoutMs);
  return localAgent<T>(method, path, body, timeoutMs);
}

/** The agent on the machine the core runs on. */
export function localAgent<T = any>(method: string, path: string, body?: unknown, timeoutMs = 900_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const target = config.agentSocket.startsWith('/')
      ? { socketPath: config.agentSocket }
      : { host: '127.0.0.1', port: Number(config.agentSocket) };
    const req = http.request(
      {
        ...target,
        method,
        path,
        headers: {
          'content-type': 'application/json',
          ...(config.agentToken ? { authorization: `Bearer ${config.agentToken}` } : {}),
          ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (data += d));
        res.on('end', () => {
          let json: any;
          try {
            json = data ? JSON.parse(data) : {};
          } catch {
            return reject(new AgentRequestError(502, 'AGENT_INVALID_RESPONSE'));
          }
          if ((res.statusCode ?? 500) >= 400) reject(AgentRequestError.fromBody(res.statusCode ?? 500, json));
          else resolve(json as T);
        });
      },
    );
    req.on('timeout', () => req.destroy(new AgentRequestError(504, 'AGENT_TIMEOUT')));
    req.on('error', (e) =>
      reject(
        e instanceof AgentRequestError ? e : new AgentRequestError(502, 'AGENT_UNREACHABLE', { detail: e.message }),
      ),
    );
    if (payload) req.write(payload);
    req.end();
  });
}
