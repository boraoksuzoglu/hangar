// The direct connection between two paired servers (failover): one port on
// each, TLS 1.3 with a key only these two have. Without the key nothing
// answers, not even an error page: the handshake fails.
//
//   POST /<name>     short questions (JSON), e.g. "do you promise not to
//                    take over?"
//   GET /<name>      a stream (an image)
//   PUT /<name>      the same, for one that depends on what is here already
//   CONNECT <name>   a tunnel to something on the other server, e.g. an app's
//                    port for a visitor who still arrives at the old address
//
// Every request has a connection of its own, so a large copy never sits in
// front of a question.

import http from 'node:http';
import https from 'node:https';
import type { Duplex, Readable, Writable } from 'node:stream';
import { MAX_HASHES } from './blocks.ts';
import type { Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';

export type LinkEnd = { host: string; port: number };
export type LinkKey = { me: string; peer: string; key: Buffer };

const TLS = {
  // A pre-shared key replaces certificates: nothing to issue, renew or trust.
  // TLS 1.3 adds a fresh key exchange to it, so a key that leaks later does
  // not open recorded traffic.
  minVersion: 'TLSv1.3' as const,
  ciphers: 'TLS_AES_128_GCM_SHA256:TLS_CHACHA20_POLY1305_SHA256',
};
const MAX_BODY = 1024 * 1024;
const HANDSHAKE_MS = 5_000;
const MAX_STRANGERS = 500; // connections that have not shown the key yet
const IDLE_MS = 5 * 60_000; // Docker may take its time with a large layer

export type LinkHandlers = {
  ask: (name: string, body: unknown) => Promise<unknown>;
  /** Writes the stream itself; throws before the first byte when there is none. */
  stream?: (name: string, out: Writable, have?: Buffer) => Promise<void>;
  /** A connection to what `name` stands for, or null when it is not here. */
  tunnel?: (name: string) => Promise<Duplex | null>;
};

/**
 * Joins two connections. When one closes, the other still gets everything
 * that was sent before; a broken one breaks the other.
 */
export function join(a: Duplex, b: Duplex) {
  const pass = (from: Duplex, to: Duplex) => {
    // Half-closed connections stay usable (an HTTP client that has sent
    // everything still waits for its answer).
    from.pipe(to);
    from.on('error', () => to.destroy());
    from.on('close', () => {
      if (!from.readableEnded || to.writableFinished) to.destroy();
      else to.once('finish', () => to.destroy());
    });
  };
  pass(a, b);
  pass(b, a);
}

const nameOf = (url: string | undefined) => decodeURIComponent((url ?? '').replace(/^\//, ''));

export function linkServer(k: LinkKey, handlers: LinkHandlers) {
  const server = https.createServer(
    {
      ...TLS,
      pskCallback: (_s: TLSSocket, identity: string) => (identity === k.peer ? k.key : null),
      handshakeTimeout: HANDSHAKE_MS,
    },
    async (req, res) => {
      const answer = (status: number, body: unknown) => {
        if (res.headersSent) return res.destroy();
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body ?? null));
      };
      try {
        if (req.method === 'POST') {
          let raw = '';
          for await (const c of req) {
            raw += c;
            if (raw.length > MAX_BODY) return req.destroy();
          }
          return answer(200, await handlers.ask(nameOf(req.url), raw ? JSON.parse(raw) : {}));
        }
        if (req.method === 'PUT' && handlers.stream) {
          const have: Buffer[] = [];
          let size = 0;
          for await (const c of req) {
            have.push(c as Buffer);
            if ((size += (c as Buffer).length) > MAX_HASHES) return req.destroy();
          }
          return await handlers.stream(nameOf(req.url), res, Buffer.concat(have));
        }
        if (req.method === 'GET' && handlers.stream) return await handlers.stream(nameOf(req.url), res);
        answer(404, { error: 'unknown request' });
      } catch (e) {
        answer(500, { error: (e as Error).message });
      }
    },
  );
  // A server that is gone says nothing: its connections end by themselves.
  server.on('connection', (s) => (s as Socket).setKeepAlive(true, 10_000));
  server.on('connect', async (req: http.IncomingMessage, socket: Duplex) => {
    socket.on('error', () => socket.destroy());
    const to = await (async () => handlers.tunnel?.(nameOf(req.url)))().catch(() => null);
    if (!to || socket.destroyed) {
      to?.destroy();
      return socket.end('HTTP/1.1 503 Not here\r\n\r\n');
    }
    socket.write('HTTP/1.1 200 OK\r\n\r\n');
    join(socket, to);
  });
  // Anyone can knock on the port; a failed handshake costs nothing further.
  server.on('tlsClientError', (_e, s) => s.destroy());
  // Nor do many who say nothing: only the other server ever gets past the
  // handshake, so whoever comes from its address is not counted with them.
  let strangers = 0;
  let peer: string | undefined;
  server.on('secureConnection', (s) => (peer = s.remoteAddress));
  server.prependListener('connection', (s: Socket) => {
    if (s.remoteAddress === peer && peer) return;
    if (strangers >= MAX_STRANGERS) return void s.destroy();
    strangers++;
    let counted = true;
    const known = () => {
      if (counted) strangers--;
      counted = false;
    };
    s.once('close', known);
    setTimeout(known, HANDSHAKE_MS).unref();
  });
  server.maxConnections = 5_000;
  server.requestTimeout = 60_000;
  return server;
}

function request(k: LinkKey, to: LinkEnd, options: https.RequestOptions) {
  return https.request({
    ...TLS,
    host: to.host,
    port: to.port,
    agent: false,
    pskCallback: () => ({ psk: k.key, identity: k.me }),
    // There is no certificate to look at: the key is what proves it.
    checkServerIdentity: () => undefined,
    ...options,
  } as https.RequestOptions);
}

export function linkClient(k: LinkKey, to: LinkEnd) {
  const open = (method: 'POST' | 'GET' | 'PUT', name: string, body: string | Buffer | undefined, connectMs: number) =>
    new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = request(k, to, {
        method,
        path: `/${encodeURIComponent(name)}`,
        ...(body !== undefined
          ? { headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }
          : {}),
      });
      const timer = setTimeout(() => req.destroy(new Error('the other server did not answer')), connectMs);
      req.on('response', (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      req.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      req.end(body);
    });
  return {
    async ask<T>(name: string, body: unknown = {}, timeoutMs = 8_000): Promise<T> {
      const res = await open('POST', name, JSON.stringify(body), timeoutMs);
      res.setTimeout(timeoutMs, () => res.destroy(new Error('the other server stopped answering')));
      let raw = '';
      for await (const c of res) raw += c;
      const out = JSON.parse(raw);
      if (res.statusCode !== 200) throw new Error(out?.error ?? `HTTP ${res.statusCode}`);
      return out as T;
    },
    async stream(name: string, have?: Buffer, connectMs = 30_000): Promise<Readable> {
      const res = await open(have ? 'PUT' : 'GET', name, have, connectMs);
      res.setTimeout(IDLE_MS, () => res.destroy(new Error('the other server stopped sending')));
      if (res.statusCode === 200) return res;
      let raw = '';
      for await (const c of res) raw += c;
      throw new Error((JSON.parse(raw) as { error?: string }).error ?? `HTTP ${res.statusCode}`);
    },
    /** null: the other server answered that it does not have it. */
    tunnel(name: string, timeoutMs = 8_000): Promise<Socket | null> {
      return new Promise((resolve, reject) => {
        const req = request(k, to, { method: 'CONNECT', path: encodeURIComponent(name) });
        const timer = setTimeout(() => req.destroy(new Error('the other server did not answer')), timeoutMs);
        req.on('connect', (res, socket, head) => {
          clearTimeout(timer);
          if (res.statusCode !== 200) {
            socket.destroy();
            return resolve(null);
          }
          if (head.length) socket.unshift(head);
          socket.on('error', () => socket.destroy());
          (socket as Socket).setKeepAlive(true, 10_000);
          resolve(socket as Socket);
        });
        req.on('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
        req.end();
      });
    },
  };
}

export type Link = ReturnType<typeof linkClient>;
