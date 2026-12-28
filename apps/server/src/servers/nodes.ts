// More servers (optional). Hangar runs on one server; others can join it.
// A joined server runs only the agent, which dials out to the panel over a
// WebSocket (wss://<panel>/api/nodes/connect) and answers the same requests
// the local agent answers on its unix socket. The joined server needs no open
// port, no VPN and no firewall change: only outgoing HTTPS to the panel.

import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { audit, db, kvGet, kvSet, type User } from '../lib/db.ts';
import { localAgent, setRemote, AgentRequestError } from '../lib/agent.ts';
import { HttpError } from '../lib/errors.ts';
import { config } from '../lib/config.ts';
import { clientIp } from '../lib/client-ip.ts';
import { SERVER_NAME_RE } from '../../../agent/src/lib/patterns.ts';

export type NodeInfo = {
  hostname?: string;
  arch?: string;
  cpus?: number;
  memTotal?: number;
  commit?: string | null;
  version?: string | null;
  proxyMode?: string;
  os?: string;
  ipv4?: string | null;
  ipv6?: string | null;
};
type Row = {
  id: number;
  name: string;
  token_hash: string;
  info: string;
  last_seen: string | null;
  last_ip: string | null;
  created_at: string;
};
type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };
type Conn = { ws: WebSocket; pending: Map<number, Pending>; seq: number; lastPong: number; info: NodeInfo };

const conns = new Map<number, Conn>();
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const NAME = SERVER_NAME_RE;

export function listServers() {
  return (db.prepare('SELECT * FROM servers ORDER BY id').all() as Row[]).map((r) => ({
    id: r.id,
    name: r.name,
    online: isOnline(r.id),
    info: JSON.parse(r.info) as NodeInfo,
    lastSeen: r.last_seen,
    lastIp: r.last_ip,
    createdAt: r.created_at,
  }));
}

export function serverExists(id: number) {
  return !!db.prepare('SELECT 1 FROM servers WHERE id = ?').get(id);
}

/** Adds a server and returns the one-line command to run on it (the token is shown once). */
export function addServer(user: User, input: { name?: unknown }) {
  const name = String(input.name ?? '')
    .trim()
    .toLowerCase();
  if (!NAME.test(name)) throw new HttpError(400, 'SERVER_NAME_INVALID');
  if (name === 'ana' || name === 'main' || name === 'local') throw new HttpError(400, 'SERVER_NAME_RESERVED');
  if (db.prepare('SELECT 1 FROM servers WHERE name = ?').get(name) || name === mainName())
    throw new HttpError(409, 'SERVER_NAME_TAKEN');
  const token = `hgn_${randomBytes(32).toString('base64url')}`;
  const r = db
    .prepare('INSERT INTO servers (name, token_hash, created_by) VALUES (?, ?, ?)')
    .run(name, sha(token), user.id);
  audit(user.id, 'server.add', name);
  return { id: Number(r.lastInsertRowid), name, token, command: joinCommand(token) };
}

export function joinCommand(token: string) {
  return `curl -fsSL ${config.panelUrl}/api/nodes/install.sh | sudo sh -s -- ${token}`;
}

// A joined server whose machine is gone: a new token for the same server
// (same name, same projects, services and apps), so a new machine can join
// in its place and be rebuilt from the backups (dr.ts startRebuild). The old
// token stops working at once.
export function rejoinServer(user: User, id: number) {
  const r = db.prepare('SELECT name FROM servers WHERE id = ?').get(id) as { name: string } | undefined;
  if (!r) throw new HttpError(404, 'SERVER_NOT_FOUND');
  const token = `hgn_${randomBytes(32).toString('base64url')}`;
  db.prepare('UPDATE servers SET token_hash = ? WHERE id = ?').run(sha(token), id);
  conns.get(id)?.ws.close(4401, 'token replaced');
  conns.delete(id);
  audit(user.id, 'server.rejoin', r.name);
  return { id, name: r.name, token, command: joinCommand(token) };
}

export function removeServer(user: User, id: number) {
  const r = db.prepare('SELECT name FROM servers WHERE id = ?').get(id) as { name: string } | undefined;
  if (!r) throw new HttpError(404, 'SERVER_NOT_FOUND');
  const n = (t: string) =>
    (db.prepare(`SELECT count(*) AS n FROM ${t} WHERE server_id = ?`).get(id) as { n: number }).n;
  const used = n('apps') + n('services') + n('projects') + n('vpns');
  if (used) throw new HttpError(409, 'SERVER_IN_USE', { count: used });
  if (db.prepare('SELECT 1 FROM failover_pairs WHERE server_a = ?1 OR server_b = ?1').get(id))
    throw new HttpError(409, 'SERVER_IN_FAILOVER_PAIR');
  db.prepare('DELETE FROM servers WHERE id = ?').run(id);
  conns.get(id)?.ws.close(4401, 'removed');
  conns.delete(id);
  audit(user.id, 'server.remove', r.name);
}

/** Server for a relay key (a joined server's proxy relaying Studio checks: the token's hash). */
export function serverForRelay(key: string): Row | undefined {
  if (!/^[0-9a-f]{64}$/.test(key)) return undefined;
  return db.prepare('SELECT * FROM servers WHERE token_hash = ?').get(key) as Row | undefined;
}

/** Server for a node token (the token is only ever compared as a hash). */
export function serverForToken(token: string): Row | undefined {
  if (!/^hgn_[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
  const h = sha(token);
  const r = db.prepare('SELECT * FROM servers WHERE token_hash = ?').get(h) as Row | undefined;
  return r && timingSafeEqual(Buffer.from(r.token_hash), Buffer.from(h)) ? r : undefined;
}

/**
 * Calls an agent: the one on this machine (server 0 / null) on its socket, a
 * joined one over its connection. Same paths, same answers. While failover has
 * the core run on a joined server it is the other way round: that one is here,
 * and the main server is reached over its connection.
 */
export function agentOn<T = any>(
  server: number | null | undefined,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = 900_000,
): Promise<T> {
  if (isHere(server)) return localAgent<T>(method, path, body, timeoutMs);
  const c = conns.get(server ?? 0);
  if (!c) return Promise.reject(new AgentRequestError(503, 'SERVER_NOT_CONNECTED'));
  const id = ++c.seq;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      c.pending.delete(id);
      reject(new AgentRequestError(504, 'AGENT_TIMEOUT'));
    }, timeoutMs);
    c.pending.set(id, { resolve, reject, timer });
    c.ws.send(JSON.stringify({ t: 'req', id, method, path, body }), (e) => {
      if (!e) return;
      clearTimeout(timer);
      c.pending.delete(id);
      reject(new AgentRequestError(502, 'SERVER_SEND_FAILED', { detail: e.message }));
    });
  });
}

/** The core and this server's agent share a disk. */
export const isHere = (server: number | null | undefined) => (server ?? 0) === config.coreOn;
export const isOnline = (id: number | null) => isHere(id) || conns.has(id ?? 0);
/** What only works from the main server: its Git checkout, its settings files. */
export function notAway() {
  if (config.coreOn) throw new HttpError(409, 'FAILOVER_PANEL_AWAY', { server: mainLabel() });
}

const MAIN_TOKEN = 'server.main.token_hash';
/** What the main server shows when it has to connect to a core that runs elsewhere. */
export function newMainToken() {
  const token = `hgn_${randomBytes(32).toString('base64url')}`;
  kvSet(MAIN_TOKEN, sha(token));
  return token;
}
export function isMainToken(token: string) {
  const [want, got] = [Buffer.from(kvGet(MAIN_TOKEN) ?? ''), Buffer.from(sha(token))];
  return config.coreOn > 0 && want.length === got.length && timingSafeEqual(want, got);
}

// Schema-diff plans are made and applied by the agent of the project's server.
const plans = new Map<string, number>();
export function rememberPlan(id: string, server: number | null) {
  if (server) plans.set(id, server);
}

// ---- names ----

/** The main server's name (renamable; '' = not named, shown as "Main server"). */
export function mainName() {
  return kvGet('server.main.name') ?? '';
}
export const mainLabel = () => mainName() || 'Main server';

/** Renames a server: 0 = the main one. Names are what MCP's "server" takes. */
export function renameServer(user: User, id: number, input: { name?: unknown }) {
  const name = String(input.name ?? '')
    .trim()
    .toLowerCase();
  if (!NAME.test(name)) throw new HttpError(400, 'SERVER_NAME_INVALID');
  const taken = (db.prepare('SELECT id FROM servers WHERE name = ?').get(name) as { id: number } | undefined)?.id;
  if ((taken && taken !== id) || (id !== 0 && name === mainName())) throw new HttpError(409, 'SERVER_NAME_TAKEN');
  if (id !== 0 && ['main', 'ana', 'local'].includes(name)) throw new HttpError(400, 'SERVER_NAME_RESERVED');
  if (id === 0) {
    kvSet('server.main.name', name === 'main' ? '' : name);
  } else {
    const r = db.prepare('UPDATE servers SET name = ? WHERE id = ?').run(name, id);
    if (!r.changes) throw new HttpError(404, 'SERVER_NOT_FOUND');
  }
  audit(user.id, 'server.rename', String(id), name);
  return { id, name };
}

/**
 * Where a new app or service goes: '' / null / 'main' = the main server, a
 * server's name or id = that one (it has to be connected).
 */
export function resolveServer(input: unknown): number | null {
  if (input === undefined || input === null || input === '' || input === 0 || input === 'main' || input === 'ana')
    return null;
  if (typeof input === 'string' && mainName() && input.trim().toLowerCase() === mainName()) return null;
  const r = (
    typeof input === 'number'
      ? db.prepare('SELECT id, name FROM servers WHERE id = ?').get(input)
      : db.prepare('SELECT id, name FROM servers WHERE name = ?').get(String(input).trim().toLowerCase())
  ) as { id: number; name: string } | undefined;
  if (!r)
    throw new HttpError(400, 'SERVER_UNKNOWN', {
      server: String(input),
      servers: [mainName() || 'main', ...listServers().map((s) => s.name)].join(', '),
    });
  if (!conns.has(r.id)) throw new HttpError(409, 'SERVER_OFFLINE', { server: r.name });
  return r.id;
}

export function serverName(id: number | null | undefined) {
  if (!id) return null;
  return (db.prepare('SELECT name FROM servers WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? null;
}

/** Runs the same request on the main server and every connected one (failures are skipped). */
export async function onEveryServer<T>(method: string, path: string, body?: unknown, timeoutMs = 60_000) {
  const ids: (number | null)[] = [
    null,
    ...listServers()
      .filter((s) => s.online)
      .map((s) => s.id),
  ];
  const out = await Promise.all(
    ids.map((id) =>
      agentOn<T>(id, method, path, body, timeoutMs).then(
        (r) => ({ server: id, r }),
        () => null,
      ),
    ),
  );
  return out.filter((x): x is { server: number | null; r: T } => x !== null);
}

/** Public addresses a joined server reported (for its DNS records). */
export function serverIps(id: number) {
  const r = db.prepare('SELECT info FROM servers WHERE id = ?').get(id) as { info: string } | undefined;
  const i = r ? (JSON.parse(r.info) as NodeInfo) : {};
  return { v4: i.ipv4 ?? null, v6: i.ipv6 ?? null };
}

/** The server an app or a service lives on (null = the main one). */
export function serverOf(kind: 'app' | 'service' | 'project', slug: string): number | null {
  const r = db
    .prepare(
      `SELECT server_id FROM ${kind === 'app' ? 'apps' : kind === 'service' ? 'services' : 'projects'} WHERE slug = ?`,
    )
    .get(slug) as { server_id: number | null } | undefined;
  return r?.server_id ?? null;
}

setRemote({
  serverFor(path) {
    // /projects/<slug>/..., /apps/<slug>/..., /services/<slug>/... and
    // /schema-diff/<plan>/... (a plan lives where it was made).
    const m = /^\/(apps|services|projects)\/([^/?]+)/.exec(path);
    if (m)
      return serverOf(m[1] === 'apps' ? 'app' : m[1] === 'services' ? 'service' : 'project', decodeURIComponent(m[2]));
    const plan = /^\/schema-diff\/([^/?]+)/.exec(path);
    return plan ? (plans.get(decodeURIComponent(plan[1])) ?? null) : undefined;
  },
  send: (server, method, path, body, timeoutMs) => agentOn(server, method, path, body, timeoutMs),
});

// ---- connections ----

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024 });
type Hello = (id: number, info: NodeInfo) => void;
const helloHooks: Hello[] = [];
const mainHooks: (() => void)[] = [];
/** The main server has connected (only while the core runs elsewhere). */
export function onMainHello(fn: () => void) {
  mainHooks.push(fn);
}
export function onNodeHello(fn: Hello) {
  helloHooks.push(fn);
}

export function attachNodes(server: http.Server) {
  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname !== '/api/nodes/connect') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => accept(ws, ipOfReq(req)));
  });
  // Ping every 25 s (Cloudflare closes idle WebSockets after 100 s); drop
  // connections that stopped answering.
  setInterval(() => {
    for (const [id, c] of conns) {
      if (Date.now() - c.lastPong > 75_000) {
        c.ws.terminate();
        drop(id, c);
      } else c.ws.send(JSON.stringify({ t: 'ping' }));
    }
  }, 25_000).unref();
}

// Shown as the server's last address: the same rule as the panel's logins (client-ip.ts).
function ipOfReq(req: http.IncomingMessage) {
  const h = (k: string) => {
    const v = req.headers[k];
    return Array.isArray(v) ? v[0] : v;
  };
  const ip = clientIp(req.socket.remoteAddress, h, { proxyMode: config.proxyMode, trusted: config.trustedProxies });
  return ip === 'local' ? '' : ip;
}

function drop(id: number, c: Conn) {
  if (conns.get(id) === c) conns.delete(id);
  for (const p of c.pending.values()) {
    clearTimeout(p.timer);
    p.reject(new AgentRequestError(502, 'SERVER_CONNECTION_LOST'));
  }
  c.pending.clear();
}

function accept(ws: WebSocket, ip: string) {
  let server: Pick<Row, 'id' | 'name'> | undefined;
  let conn: Conn | undefined;
  // The first message must be the hello with the token.
  const helloTimer = setTimeout(() => ws.close(4400, 'hello expected'), 10_000);
  ws.on('message', (raw) => {
    let m: any;
    try {
      m = JSON.parse(String(raw));
    } catch {
      return ws.close(4400, 'bad message');
    }
    if (!conn) {
      clearTimeout(helloTimer);
      const token = m?.t === 'hello' && typeof m.token === 'string' ? (m.token as string) : '';
      server = isMainToken(token) ? { id: 0, name: mainLabel() } : serverForToken(token);
      if (!server) return ws.close(4401, 'unknown token');
      const info: NodeInfo = sanitize(m.info);
      const old = conns.get(server.id);
      if (old) {
        old.ws.close(4409, 'replaced');
        drop(server.id, old);
      }
      conn = { ws, pending: new Map(), seq: 0, lastPong: Date.now(), info };
      conns.set(server.id, conn);
      db.prepare("UPDATE servers SET info = ?, last_seen = datetime('now'), last_ip = ? WHERE id = ?").run(
        JSON.stringify(info),
        ip,
        server.id,
      );
      ws.send(JSON.stringify({ t: 'welcome', name: server.name }));
      if (!server.id) for (const fn of mainHooks) fn();
      else for (const fn of helloHooks) fn(server.id, info);
      return;
    }
    conn.lastPong = Date.now();
    if (m?.t === 'res') {
      const p = conn.pending.get(m.id);
      if (!p) return;
      conn.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.status >= 400) p.reject(AgentRequestError.fromBody(m.status, m.body ?? {}));
      else p.resolve(m.body);
    }
  });
  ws.on('close', () => {
    clearTimeout(helloTimer);
    if (server && conn) {
      drop(server.id, conn);
      db.prepare("UPDATE servers SET last_seen = datetime('now') WHERE id = ?").run(server.id);
    }
  });
  ws.on('error', () => {});
}

function sanitize(v: any): NodeInfo {
  const s = (x: unknown, n = 80) => (typeof x === 'string' ? x.slice(0, n) : undefined);
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : undefined);
  const ip = (x: unknown, re: RegExp) => (typeof x === 'string' && re.test(x) ? x : null);
  return {
    hostname: s(v?.hostname),
    arch: s(v?.arch, 16),
    cpus: num(v?.cpus),
    memTotal: num(v?.memTotal),
    commit: s(v?.commit, 40) ?? null,
    version:
      typeof v?.version === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?$/.test(v.version) ? v.version : null,
    proxyMode: s(v?.proxyMode, 16),
    os: s(v?.os),
    ipv4: ip(v?.ipv4, /^\d{1,3}(\.\d{1,3}){3}$/),
    ipv6: ip(v?.ipv6, /^[0-9a-f:]{3,39}$/i),
  };
}

// ---- install script ----

/** The script behind the join command: downloads Hangar from this panel and runs install.sh as a node. */
export function installScript() {
  const panel = config.panelUrl.replace(/'/g, '');
  return `#!/bin/sh
# Hangar: join this server to ${panel}.
# Usage: curl -fsSL ${panel}/api/nodes/install.sh | sudo sh -s -- <token>
set -eu
TOKEN="\${1:-}"
PANEL='${panel}'
[ -n "$TOKEN" ] || { echo "usage: curl -fsSL $PANEL/api/nodes/install.sh | sudo sh -s -- <token>" >&2; exit 2; }
[ "$(id -u)" = 0 ] || { echo "run as root (sudo)" >&2; exit 1; }
command -v curl >/dev/null || { echo "curl is required" >&2; exit 1; }
command -v tar >/dev/null || { echo "tar is required" >&2; exit 1; }
HANGAR_HOME="\${HANGAR_HOME:-/opt/hangar}"
SRC="$HANGAR_HOME/src"
if [ -e "$SRC/.git" ] || { [ -f "$HANGAR_HOME/hangar.env" ] && ! grep -qs '^HANGAR_ROLE=node' "$HANGAR_HOME/hangar.env"; }; then
  echo "$HANGAR_HOME already holds a main Hangar; a server cannot be both" >&2; exit 1
fi
mkdir -p "$HANGAR_HOME"
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
echo "Downloading Hangar from $PANEL ..."
curl -fsS -H "Authorization: Bearer $TOKEN" "$PANEL/api/nodes/source.tgz" -o "$tmp" || { echo "download failed (is the token right? it is shown once when the server is added)" >&2; exit 1; }
rm -rf "$SRC.new" && mkdir -p "$SRC.new"
tar xzf "$tmp" -C "$SRC.new"
rm -rf "$SRC" && mv "$SRC.new" "$SRC"
cd "$SRC"
HANGAR_ROLE=node HANGAR_PANEL_URL="$PANEL" HANGAR_NODE_TOKEN="$TOKEN" HANGAR_HOME="$HANGAR_HOME" sh ./install.sh </dev/null
`;
}
