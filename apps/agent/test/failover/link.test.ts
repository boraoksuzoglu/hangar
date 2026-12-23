import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import tls from 'node:tls';
import { join, linkClient, linkServer, type LinkHandlers } from '../../src/failover/link.ts';

const key = randomBytes(32);
const open: { close: () => unknown }[] = [];
after(() => open.forEach((s) => s.close()));

async function listen(handlers: LinkHandlers) {
  const s = linkServer({ me: 'b', peer: 'a', key }, handlers);
  open.push(s);
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
  return { host: '127.0.0.1', port: (s.address() as AddressInfo).port };
}

test('questions, answers and errors', async () => {
  const at = await listen({
    async ask(name, body) {
      if (name === 'promise') return { ok: (body as { epoch: number }).epoch === 7 };
      throw new Error('not now');
    },
  });
  const link = linkClient({ me: 'a', peer: 'b', key }, at);
  assert.deepEqual(await link.ask('promise', { epoch: 7 }), { ok: true });
  await assert.rejects(link.ask('other'), /not now/);
});

test('without the key nothing is asked or answered', async () => {
  let asked = 0;
  const at = await listen({ ask: async () => ++asked, tunnel: async () => (asked++, null) });
  await assert.rejects(linkClient({ me: 'a', peer: 'b', key: randomBytes(32) }, at).ask('x'));
  await assert.rejects(linkClient({ me: 'somebody', peer: 'b', key }, at).ask('x'));
  await assert.rejects(linkClient({ me: 'a', peer: 'b', key: randomBytes(32) }, at).tunnel('x'));
  // A TLS client without any key, and one that only speaks an older version.
  for (const extra of [{}, { maxVersion: 'TLSv1.2' as const }])
    await assert.rejects(
      new Promise((ok, no) => {
        const s = tls.connect({ ...at, rejectUnauthorized: false, ...extra }, () => ok(s.destroy()));
        s.on('error', no);
      }),
    );
  assert.equal(asked, 0);
});

test('many who connect and say nothing do not keep the other server out', async () => {
  const at = await listen({ ask: async () => 'here' });
  const link = linkClient({ me: 'a', peer: 'b', key }, { ...at, host: '127.0.0.1' });
  assert.equal(await link.ask('x'), 'here');
  // From another address than the other server's.
  const knock = () =>
    new Promise<net.Socket>((ok) => {
      const s = net.connect({ ...at, localAddress: '127.0.0.1', host: '127.0.0.1' }, () => ok(s));
      s.on('error', () => ok(s));
    });
  const server = open.at(-1) as unknown as net.Server;
  const strange = (s: net.Socket) => Object.defineProperty(s, 'remoteAddress', { value: '192.0.2.9' });
  server.prependListener('connection', strange);
  const all = await Promise.all([...Array(600)].map(knock));
  await new Promise((ok) => setTimeout(ok, 200));
  assert.equal(await new Promise((ok) => server.getConnections((_e, n) => ok(n <= 502))), true);
  server.off('connection', strange);
  assert.equal(await link.ask('x'), 'here');
  all.forEach((s) => s.destroy());
});

test('a client does not talk to a server without the key', async () => {
  const s = linkServer({ me: 'b', peer: 'a', key: randomBytes(32) }, { ask: async () => 'fooled' });
  open.push(s);
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
  const at = { host: '127.0.0.1', port: (s.address() as AddressInfo).port };
  await assert.rejects(linkClient({ me: 'a', peer: 'b', key }, at).ask('x'));
});

test('a server that accepts and says nothing: an error in time, not a wait for ever', async () => {
  const s = net.createServer(() => {});
  open.push(s);
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
  const at = { host: '127.0.0.1', port: (s.address() as AddressInfo).port };
  const link = linkClient({ me: 'a', peer: 'b', key }, at);
  const t = Date.now();
  await assert.rejects(link.ask('x', {}, 200), /did not answer/);
  await assert.rejects(link.tunnel('x', 200), /did not answer/);
  assert.ok(Date.now() - t < 2_000);
});

test('a tunnel carries everything both ways, or says it is not here', async () => {
  const echo = net.createServer((s) => s.pipe(s));
  open.push(echo);
  await new Promise<void>((ok) => echo.listen(0, '127.0.0.1', ok));
  const at = await listen({
    ask: async () => null,
    tunnel: async (name) =>
      name === 'app:shop' ? net.connect((echo.address() as AddressInfo).port, '127.0.0.1') : null,
  });
  const link = linkClient({ me: 'a', peer: 'b', key }, at);
  assert.equal(await link.tunnel('app:other'), null);
  // As a visitor sees it: a local port whose connections go through the link.
  const door = net.createServer({ allowHalfOpen: true }, async (s) => join(s, (await link.tunnel('app:shop'))!));
  open.push(door);
  await new Promise<void>((ok) => door.listen(0, '127.0.0.1', ok));
  const sent = randomBytes(3_000_000);
  const got = createHash('sha256');
  await new Promise<void>((ok, no) => {
    let n = 0;
    const c = net.connect((door.address() as AddressInfo).port, '127.0.0.1');
    c.on('error', no).on('data', (d) => {
      got.update(d);
      if ((n += d.length) === sent.length) ok(c.destroy() as unknown as void);
    });
    c.write(sent);
  });
  assert.equal(got.digest('hex'), createHash('sha256').update(sent).digest('hex'));
});

test('a stream, and the reason when there is none', async () => {
  const data = randomBytes(2_000_000);
  const at = await listen({
    ask: async () => null,
    async stream(name, out) {
      if (name !== 'image') throw new Error('no such image');
      out.end(data);
    },
  });
  const link = linkClient({ me: 'a', peer: 'b', key }, at);
  const got: Buffer[] = [];
  for await (const c of await link.stream('image')) got.push(c as Buffer);
  assert.ok(Buffer.concat(got).equals(data));
  await assert.rejects(link.stream('other'), /no such image/);
});

test('what was sent before a side closed still arrives', async () => {
  const last = randomBytes(5_000_000);
  const app = net.createServer((s) => s.end(last));
  open.push(app);
  await new Promise<void>((ok) => app.listen(0, '127.0.0.1', ok));
  const to = { host: '127.0.0.1', port: (app.address() as AddressInfo).port };
  const door = net.createServer({ allowHalfOpen: true }, (s) => join(s, net.connect({ ...to, allowHalfOpen: true })));
  open.push(door);
  await new Promise<void>((ok) => door.listen(0, '127.0.0.1', ok));
  const c = net.connect((door.address() as AddressInfo).port, '127.0.0.1');
  let n = 0;
  for await (const d of c) {
    n += (d as Buffer).length;
    if (n < 1_000_000) await new Promise((ok) => setTimeout(ok, 5)); // a slow reader
  }
  assert.equal(n, last.length);
});
