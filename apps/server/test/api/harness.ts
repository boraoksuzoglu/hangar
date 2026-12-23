// Starts the real core against the fakes, and calls it.

import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { before, after } from 'node:test';
import { CORE_PORT, dir, GITHUB_PORT, AGENT_PORT, PANEL, HEAD } from './state.ts';
import { fakeAgent } from './fake-agent.ts';
import { fakeGithub } from './fake-github.ts';

// The core's CLI (cli.ts) against the same registry and fake agent: output and exit code.
export function cli(args: string[], input = ''): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/cli.ts', ...args], {
      cwd: path.resolve(import.meta.dirname, '../..'),
      env: coreEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    c.stdout!.on('data', (d) => (out += d));
    c.stderr!.on('data', (d) => (out += d));
    c.on('close', (code) => resolve({ code, out }));
    c.stdin!.end(input);
  });
}

export async function startCore() {
  core = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/main.ts'], {
    cwd: path.resolve(import.meta.dirname, '../..'),
    env: coreEnv,
    stdio: process.env.CORE_LOG ? 'inherit' : 'ignore',
  });
  for (let i = 0; i < 200; i++) {
    try {
      await fetch(`http://127.0.0.1:${CORE_PORT}/api/state`, { headers: { 'x-forwarded-host': 'panel.example.com' } });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error('core did not start');
}

// docker stop: SIGTERM, then wait until the process is gone.
export async function stopCore() {
  const c = core;
  if (c.exitCode !== null || c.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    c.once('exit', () => resolve());
    c.kill('SIGTERM');
  });
}

type Opts = { method?: string; body?: unknown; cookie?: string; host?: string; noCsrf?: boolean; ip?: string };

export async function call(p: string, o: Opts = {}) {
  // fetch() cannot set Host; the core reads X-Forwarded-Host (set by nginx).
  const headers: Record<string, string> = {
    'x-forwarded-host': o.host ?? 'panel.example.com',
    'content-type': 'application/json',
  };
  if (!o.noCsrf) headers['x-hangar'] = '1';
  if (o.cookie) headers.cookie = o.cookie;
  if (o.ip) headers['x-real-ip'] = o.ip;
  const res = await fetch(`http://127.0.0.1:${CORE_PORT}${p}`, {
    method: o.method ?? 'GET',
    headers,
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
    redirect: 'manual',
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  const setCookie = res.headers.get('set-cookie') ?? '';
  return {
    status: res.status,
    json,
    text,
    setCookie,
    location: res.headers.get('location') ?? '',
    headers: res.headers,
  };
}

export const cookieOf = (setCookie: string) => setCookie.split(';')[0];

export const cookiesOf = (setCookie: string) =>
  Object.fromEntries(
    setCookie
      .split(/,(?=\s*[^;=]+=)/)
      .map((x) => x.trim().split(';')[0])
      .map((kv) => [kv.split('=')[0], kv]),
  );

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function totp(secret: string, offset = 0) {
  let bits = 0,
    val = 0;
  const bytes: number[] = [];
  for (const ch of secret) {
    val = (val << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((val >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offset));
  const h = crypto.createHmac('sha1', Buffer.from(bytes)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export async function mcp(token: string, method: string, params: unknown = {}, query = '') {
  const res = await fetch(`http://127.0.0.1:${CORE_PORT}/mcp${query}`, {
    method: 'POST',
    headers: {
      'x-forwarded-host': 'panel.example.com',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(method === 'initialize' ? {} : { 'mcp-protocol-version': '2025-06-18' }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  const dataLine = text.split('\n').find((l) => l.startsWith('data: '));
  let json: any = null;
  try {
    json = JSON.parse(dataLine ? dataLine.slice(6) : text);
  } catch {}
  return { status: res.status, json, text };
}

export async function waitApp(slug: string, cookie: string, pred: (j: any) => boolean) {
  for (let i = 0; i < 200; i++) {
    const j = (await call(`/api/apps/${slug}`, { cookie })).json;
    if (pred(j)) return j;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(
    `app ${slug} did not reach the expected state: ${JSON.stringify((await call(`/api/apps/${slug}`, { cookie })).json).slice(0, 600)}`,
  );
}

// What the agent's install step leaves for dr apply (recover.ts): without
// it, dr apply refuses (there is no staged restore to apply).
export const drMarker = (rdb: DatabaseSync) =>
  rdb
    .prepare(
      `INSERT INTO kv (key, value) VALUES ('restore_all', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(JSON.stringify({ since: new Date().toISOString() }));

export async function waitFor(fn: () => boolean | Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}

let core: ChildProcess;
let coreEnv: NodeJS.ProcessEnv = {};

before(async () => {
  await new Promise<void>((r) => fakeAgent.listen(AGENT_PORT, '127.0.0.1', r));
  await new Promise<void>((r) => fakeGithub.listen(GITHUB_PORT, '127.0.0.1', r));
  // Notification settings from before channels (one Telegram chat, one
  // webhook, event switches): they become channels on first use.
  fs.writeFileSync(
    path.join(dir, 'notify.json'),
    JSON.stringify({
      telegram: {
        token: '123456:ABCdefGHIjklMNOpqrSTUvwxYZ0123456789',
        botName: 'hangar_test_bot',
        chatId: '4242',
        chatName: 'Ada',
      },
      webhook: { url: `http://127.0.0.1:${GITHUB_PORT}/hooks/legacy` },
      events: { deploy_ok: true, quota: false },
    }),
    { mode: 0o600 },
  );
  coreEnv = {
    ...process.env,
    HANGAR_DATA: dir,
    HANGAR_CORE_PORT: String(CORE_PORT),
    HANGAR_AGENT_SOCKET: String(AGENT_PORT),
    HANGAR_PANEL_URL: PANEL,
    HANGAR_PROXY_MODE: 'nginx',
    HANGAR_DOMAIN_BLOCKLIST: 'www.example.com,api.example.com',
    HANGAR_GITHUB_API: `http://127.0.0.1:${GITHUB_PORT}`,
    HANGAR_TELEGRAM_API: `http://127.0.0.1:${GITHUB_PORT}`,
    // The fake Discord / Slack / ntfy / webhook endpoints run on this machine.
    HANGAR_NOTIFY_ALLOW_PRIVATE: '127.0.0.1',
    // So is the monitored test site.
    HANGAR_UPTIME_ALLOW_PRIVATE: '127.0.0.1',
    HANGAR_NOTIFY_TIMEOUT_MS: '1500',
    HANGAR_SUPABASE_API: `http://127.0.0.1:${GITHUB_PORT}`,
    HANGAR_CLOUDFLARE_API: `http://127.0.0.1:${GITHUB_PORT}`,
    HANGAR_PUBLIC_IP: '203.0.113.7',
    HANGAR_STATS_INTERVAL_MS: '2000',
    HANGAR_SERVER_GRACE_MS: '2500',
    HANGAR_ERROR_ALERT_INTERVAL_MS: '500',
    HANGAR_LOG_ALERT_INTERVAL_MS: '500',
    HANGAR_DNS_SERVERS: '127.0.0.1:53999',
    HANGAR_PANEL_DIST: path.join(dir, 'nope'),
    HANGAR_CHECKS_POLL_MS: '300',
    HANGAR_CHECKS_GRACE_MS: '1500',
    HANGAR_CHECKS_TIMEOUT_MS: '6000',
    // The version and commit baked into the image (./hangar passes them).
    HANGAR_BUILD_VERSION: '0.2.0',
    HANGAR_BUILD_COMMIT: HEAD,
  };
  await startCore();
});

after(() => {
  core?.kill();
  fakeAgent.close();
  fakeGithub.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
