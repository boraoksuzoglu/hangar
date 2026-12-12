// On a joined server: the agent dials out to the panel over a WebSocket and
// answers its requests with the same handlers the unix socket uses. Nothing
// listens on the network; the panel's token check happens on the first
// message. Reconnects with backoff when the connection drops.

import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HANGAR_HOME } from './projects.ts';
import { agentConfig } from './config.ts';
import { log } from './log.ts';

/** A file the panel keeps under its data dir (uploads/...), downloaded to `dest`. */
export async function fetchFromPanel(name: string, dest: string) {
  const panel = agentConfig().panelUrl;
  const token = agentConfig().nodeToken;
  if (!panel || !token) throw new Error(`${name} not found`);
  const res = await fetch(`${panel}/api/nodes/files?name=${encodeURIComponent(name)}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(600_000),
  });
  if (!res.ok) throw new Error(`download of ${name} from the panel failed: HTTP ${res.status}`);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.writeFile(dest, Buffer.from(await res.arrayBuffer()), { mode: 0o644 });
}

/** Reads and removes a file this agent wrote under data/uploads (so the panel can stream it). */
export async function takeFile(input: { name?: unknown }) {
  const name = typeof input.name === 'string' ? input.name : '';
  if (!/^uploads\/[a-z0-9-]+\.(tgz|zip)$/.test(name)) throw new Error('invalid file');
  const file = path.join(HANGAR_HOME, 'data', name);
  const data = await fs.readFile(file);
  await fs.rm(file, { force: true });
  return { data: data.toString('base64') };
}

// The server's public addresses (for DNS records of what runs here):
// HANGAR_PUBLIC_IP(V6) if set, else the first public address on an interface.
function publicIps() {
  const all = Object.values(os.networkInterfaces())
    .flat()
    .filter((a): a is os.NetworkInterfaceInfo => !!a && !a.internal);
  const v4 =
    all.find(
      (a) =>
        a.family === 'IPv4' &&
        !/^(10\.|127\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
          a.address,
        ),
    )?.address ?? null;
  const v6 = all.find((a) => a.family === 'IPv6' && /^[23]/.test(a.address))?.address ?? null;
  return { ipv4: agentConfig().publicIp || v4, ipv6: agentConfig().publicIpv6 || v6 };
}

let linked = false;
let refused = false;
/** Whether the WebSocket to the panel is up (the panel welcomed this server). */
export const panelLinked = () => linked;
/**
 * A joined server's link to the panel, for /health (./hangar up waits on it):
 * 'linked' once welcomed, 'refused' after the panel rejected the token,
 * 'connecting' otherwise; null on a server that is not joined.
 */
export function panelLinkState(): 'linked' | 'refused' | 'connecting' | null {
  if (!agentConfig().panelUrl || !agentConfig().nodeToken) return null;
  return linked ? 'linked' : refused ? 'refused' : 'connecting';
}

export type Dispatch = (method: string, path: string, body: unknown) => Promise<{ status: number; body: unknown }>;

export function connectPanel(dispatch: Dispatch, proxyMode: string) {
  const panel = agentConfig().panelUrl;
  const token = agentConfig().nodeToken;
  if (!panel || !token) return;
  const url = panel.replace(/^http/, 'ws') + '/api/nodes/connect';
  let delay = 1_000;

  const info = async () => ({
    hostname: os.hostname(),
    arch: process.arch,
    cpus: os.cpus().length,
    memTotal: os.totalmem(),
    os: `${os.type()} ${os.release()}`,
    proxyMode,
    ...publicIps(),
    // The commit this agent runs (baked into its image), not the source folder's:
    // after an update that stopped half-way the folder is newer than the code.
    commit:
      agentConfig().buildCommit ||
      (await fs.readFile(path.join(agentConfig().src, '.hangar-commit'), 'utf8').catch(() => '')).trim() ||
      null,
    // Its Hangar version, from the image as well (the VERSION file in the image otherwise).
    version:
      agentConfig().buildVersion ||
      (await fs.readFile(path.resolve(import.meta.dirname, '../../../VERSION'), 'utf8').catch(() => '')).trim() ||
      null,
  });

  const open = () => {
    let last = Date.now();
    let welcomed = false;
    const ws = new WebSocket(url);
    // The panel pings every 25 s; silence for 75 s means the link is gone.
    const watch = setInterval(() => {
      if (Date.now() - last > 75_000) ws.close();
    }, 10_000);
    ws.onopen = async () => {
      ws.send(JSON.stringify({ t: 'hello', token, info: await info() }));
    };
    ws.onmessage = async (ev) => {
      last = Date.now();
      let m: any;
      try {
        m = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (m.t === 'welcome') {
        welcomed = true;
        linked = true;
        refused = false;
        delay = 1_000;
        log.info('node', `connected to ${panel} as "${m.name}"`);
      } else if (m.t === 'ping') ws.send(JSON.stringify({ t: 'pong' }));
      else if (m.t === 'req') {
        const r = await dispatch(String(m.method), String(m.path), m.body).catch((e) => ({
          status: 500,
          body: { error: (e as Error).message },
        }));
        if (ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({ t: 'res', id: m.id, status: r.status, body: r.body }));
      }
    };
    ws.onclose = (ev) => {
      clearInterval(watch);
      linked = false;
      refused = ev.code === 4401;
      if (ev.code === 4401)
        log.error(
          'node',
          `the panel refused this server's token (removed from the panel?); retrying in ${Math.round(Math.max(delay, 300_000) / 1000)} s`,
        );
      else if (welcomed) log.error('node', `connection to the panel closed (${ev.code}); reconnecting`);
      const wait = ev.code === 4401 ? Math.max(delay, 300_000) : delay;
      delay = Math.min(delay * 2, 60_000);
      setTimeout(open, wait).unref?.();
    };
    ws.onerror = () => {};
  };
  open();
}
