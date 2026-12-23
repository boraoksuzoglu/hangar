import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { askLinkState } from '../src/link-check.ts';

// A fake agent on a unix socket: /health answers with whatever `panel` holds.
const TOKEN = 'a'.repeat(64);
let panel: unknown = 'linked';
let status = 200;
let dir = '';
let sock = '';
let srv: http.Server;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-link-'));
  sock = path.join(dir, 'agent.sock');
  srv = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end('{"error":"unauthorized"}');
    if (req.url !== '/health') return res.writeHead(404).end('{}');
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, panel }));
  });
  await new Promise<void>((r) => srv.listen(sock, r));
});
after(() => {
  srv.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('askLinkState reports the link state from /health, not from any log line', async () => {
  for (const s of ['linked', 'refused', 'connecting'] as const) {
    panel = s;
    assert.equal(await askLinkState(sock, TOKEN), s);
  }
  panel = null; // a main server: no panel link
  assert.equal(await askLinkState(sock, TOKEN), 'not-joined');
  panel = 'linked';
});

test('askLinkState: wrong token, an error status or no agent are "no-answer"', async () => {
  assert.equal(await askLinkState(sock, 'wrong'), 'no-answer');
  status = 500;
  assert.equal(await askLinkState(sock, TOKEN), 'no-answer');
  status = 200;
  assert.equal(await askLinkState(path.join(dir, 'missing.sock'), TOKEN), 'no-answer');
});

test('the command exits 0 when linked, 3 when refused, 1 otherwise', async () => {
  const run = () =>
    new Promise<{ code: number; out: string }>((resolve) =>
      execFile(
        process.execPath,
        [path.join(import.meta.dirname, '../src/link-check.ts')],
        { env: { ...process.env, HANGAR_AGENT_SOCKET: sock, HANGAR_AGENT_TOKEN: TOKEN } },
        (err, stdout) => resolve({ code: err ? Number((err as { code?: number }).code) : 0, out: stdout.trim() }),
      ),
    );
  panel = 'linked';
  assert.deepEqual(await run(), { code: 0, out: 'linked' });
  panel = 'refused';
  assert.deepEqual(await run(), { code: 3, out: 'refused' });
  panel = 'connecting';
  assert.deepEqual(await run(), { code: 1, out: 'connecting' });
});
