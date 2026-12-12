// Client for the agent's JSON API on its unix socket.

import http from 'node:http';
import { config } from './config.ts';

export class AgentRequestError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Apps and services can live on a joined server: their calls
// (/apps/<slug>/..., /services/<slug>/...) go to that server's agent.
type Remote = {
  serverFor: (path: string) => number | null;
  send: (server: number, method: string, path: string, body: unknown, timeoutMs: number) => Promise<any>;
};
let remote: Remote | null = null;
export function setRemote(r: Remote) {
  remote = r;
}

export function agent<T = any>(method: string, path: string, body?: unknown, timeoutMs = 900_000): Promise<T> {
  const server = remote?.serverFor(path);
  if (server) return remote!.send(server, method, path, body, timeoutMs);
  return localAgent<T>(method, path, body, timeoutMs);
}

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
            return reject(new AgentRequestError(502, 'agent returned invalid JSON'));
          }
          if ((res.statusCode ?? 500) >= 400)
            reject(new AgentRequestError(res.statusCode ?? 500, json.error ?? 'agent error'));
          else resolve(json as T);
        });
      },
    );
    req.on('timeout', () => req.destroy(new AgentRequestError(504, 'agent timeout')));
    req.on('error', (e) =>
      reject(e instanceof AgentRequestError ? e : new AgentRequestError(502, `agent unreachable: ${e.message}`)),
    );
    if (payload) req.write(payload);
    req.end();
  });
}
