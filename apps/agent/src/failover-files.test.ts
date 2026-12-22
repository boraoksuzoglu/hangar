// The Storage files of a protected project on two servers: real folders and
// the real link between them; who owns the group is set by hand.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hgff-'));
const at = (...p: string[]) => path.join(dir, ...p);
// Attributes by inode, like the real ones: they stay with a file that is renamed.
fs.mkdirSync(at('bin'));
fs.mkdirSync(at('attr'));
const tool = (name: string, body: string) => fs.writeFileSync(at('bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
const inode = `ino=$(ls -i "$f" | awk '{print $1}')`;
tool(
  'getfattr',
  `for f in "$@"; do :; done\n${inode}\necho "# file: $f"\ncat '${at('attr')}/'$ino 2>/dev/null\nexit 0`,
);
tool('setfattr', `read -r _ _ f\n${inode}\ncat > '${at('attr')}/'$ino`);
process.env.PATH = `${at('bin')}:${process.env.PATH}`;

const { Files } = await import('./failover-files.ts');
const { linkClient, linkServer } = await import('./failover-link.ts');
const { failoverStore } = await import('./failover-store.ts');

const APP = 'sb.shop';
const group = { id: 'g1', home: 'a', data: true, dbs: [], domains: [], apps: [{ slug: APP, ports: [], health: '/' }] };
const owner = { server: 'a', epoch: 1 };
const key = randomBytes(32);
let clock = 0;
let cut = Infinity; // the link breaks after this many bytes of a file

async function side(me: 'a' | 'b') {
  const peer = me === 'a' ? 'b' : 'a';
  const store = failoverStore(at(me), () => 'boot');
  const root = at(me, 'storage');
  const events: string[] = [];
  let to = 0;
  const files = new Files({
    store,
    root: () => root,
    now: () => clock,
    epoch: () => owner.epoch,
    theirs: () => owner.server === peer,
    mine: () => owner.server === me,
    stream: (name) => linkClient({ me, peer, key }, { host: '127.0.0.1', port: to }).stream(name),
    event: (type, _g, detail) => events.push(`${type} ${detail}`),
    settledMs: 0,
  });
  const server = linkServer(
    { me, peer, key },
    {
      ask: async () => null,
      stream: async (name, out) => {
        if (name.startsWith('file:') && cut < Infinity) {
          const write = out.write.bind(out);
          let left = cut;
          out.write = ((c: Buffer, ...rest: []) => {
            left -= c.length;
            if (left < 0) return (out.destroy(), false);
            return write(c, ...rest);
          }) as typeof out.write;
        }
        assert.ok(await files.send(name, [group], out));
      },
    },
  );
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  after(() => (server.close(), server.closeAllConnections()));
  return { files, store, root, events, port: (server.address() as AddressInfo).port, connect: (p: number) => (to = p) };
}
const a = await side('a');
const b = await side('b');
a.connect(b.port);
b.connect(a.port);
after(() => fs.rmSync(dir, { recursive: true, force: true }));

type Side = typeof a;
const put = (s: Side, file: string, text: string | Buffer, type = '') => {
  const f = path.join(s.root, file);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  fs.writeFileSync(at('attr', String(fs.statSync(f).ino)), type && `user.supabase.content-type=0s${type}\n`);
};
const list = (s: Side) =>
  fs.existsSync(s.root)
    ? (fs.readdirSync(s.root, { recursive: true }) as string[])
        .filter((f) => fs.statSync(path.join(s.root, f)).isFile())
        .sort()
    : [];
const typeOf = (s: Side, file: string) =>
  fs.readFileSync(at('attr', String(fs.statSync(path.join(s.root, file)).ino)), 'utf8').trim();
/** One comparison, as the clock would start it. */
async function compare(s: Side) {
  clock += 1_000_000;
  s.files.tick(group);
  for (let i = 0; (s.files as unknown as { busy: Map<string, unknown> }).busy.size; i++) {
    assert.ok(i < 500, 'timed out');
    await new Promise((ok) => setTimeout(ok, 10));
  }
  return s.files.problems.get(APP) ?? null;
}

beforeEach(() => {
  Object.assign(owner, { server: 'a', epoch: 1 });
  cut = Infinity;
  for (const s of [a, b]) {
    fs.rmSync(s.root, { recursive: true, force: true });
    fs.mkdirSync(s.root, { recursive: true });
    s.store.removeDesired(APP);
    s.store.saveDesired(APP, { container: 'gw', port: 1, workers: [], stopped: false, deploy: 0, files: true });
    s.events.length = 0;
  }
});

test('the copy gets every file with its type, and loses what is deleted', async () => {
  put(a, 'stub/pics/ü b.png/v1', 'png', 'aW1n');
  put(a, 'stub/pics/empty/v1', '');
  put(a, 'stub/docs/big/v1', randomBytes(3_000_000));
  assert.match(b.files.missing(group)[0], /not all of its files/);
  assert.equal(await compare(b), null);
  assert.deepEqual(list(b), list(a));
  assert.equal(typeOf(b, 'stub/pics/ü b.png/v1'), 'user.supabase.content-type=0saW1n');
  assert.ok(
    fs.readFileSync(at('a/storage/stub/docs/big/v1')).equals(fs.readFileSync(at('b/storage/stub/docs/big/v1'))),
  );
  assert.deepEqual(b.files.missing(group), []);
  assert.deepEqual(b.files.status(group), { complete: true, error: null });

  const before = fs.statSync(at('b/storage/stub/docs/big/v1')).ino;
  fs.rmSync(at('a/storage/stub/pics'), { recursive: true });
  put(a, 'stub/docs/new/v1', 'new');
  assert.equal(await compare(b), null);
  assert.deepEqual(list(b), ['stub/docs/big/v1', 'stub/docs/new/v1']);
  assert.equal(fs.statSync(at('b/storage/stub/docs/big/v1')).ino, before, 'not fetched again');
});

test('the connection breaks: nothing half in place, nothing removed, not complete', async () => {
  put(a, 'stub/docs/big/v1', randomBytes(3_000_000));
  put(b, 'stub/old/v1', 'old');
  cut = 1_000_000;
  assert.ok(await compare(b));
  assert.deepEqual(list(b), ['stub/old/v1']);
  assert.equal(b.files.complete(group), false);
  cut = Infinity;
  assert.equal(await compare(b), null);
  assert.deepEqual(list(b), ['stub/docs/big/v1']);
});

test('a planned switch waits for the last files', async () => {
  await compare(b);
  put(a, 'stub/docs/last/v1', 'last');
  await b.files.last(group);
  assert.deepEqual(list(b), ['stub/docs/last/v1']);
  cut = 1;
  put(a, 'stub/docs/later/v1', 'later');
  await assert.rejects(b.files.last(group));
});

test('after a crash: what only the lost server has comes back before it removes anything', async () => {
  put(a, 'stub/docs/one/v1', '1');
  put(a, 'stub/docs/two/v1', '2');
  await compare(b);
  // The lost server had been told about one more file, seconds before.
  await new Promise((ok) => setTimeout(ok, 20));
  put(a, 'stub/docs/three/v1', '3', 'dA==');
  Object.assign(owner, { server: 'b', epoch: 2 });
  b.files.tookOver(group);
  assert.match(b.events[0], /^files-until 20/);
  put(b, 'stub/docs/four/v1', '4');

  // The other server is back and compares first: it gets no list yet.
  assert.match((await compare(a))!, /come first/);
  assert.equal(list(a).length, 3);
  assert.equal(a.files.complete(group), false, 'nor may it take over again');

  assert.equal(await compare(b), null);
  assert.equal(b.events[1], 'files-rescued 1');
  assert.equal(typeOf(b, 'stub/docs/three/v1'), 'user.supabase.content-type=0sdA==');
  assert.equal(await compare(a), null);
  assert.deepEqual(list(a), list(b));
  assert.equal(list(a).length, 4);
  assert.equal(a.files.complete(group), true);
});

test('deleted after the takeover: it does not come back from the lost server', async () => {
  put(a, 'stub/docs/one/v1', '1');
  await compare(b);
  b.store.saveFiles(APP, { epoch: 1, at: Date.now() + 60_000 }); // compared long after the upload
  Object.assign(owner, { server: 'b', epoch: 2 });
  b.files.tookOver(group);
  fs.rmSync(at('b/storage/stub/docs/one/v1'));
  assert.equal(await compare(b), null);
  assert.deepEqual(list(b), []);
  assert.equal(await compare(a), null);
  assert.deepEqual(list(a), []);
});

test('only its own files, and only to the server that may have them', async () => {
  put(a, 'stub/docs/one/v1', '1');
  fs.writeFileSync(at('a/secret'), 'x');
  const ask = (name: string) =>
    linkClient({ me: 'b', peer: 'a', key }, { host: '127.0.0.1', port: a.port }).stream(name);
  for (const name of [`file:${APP}:../secret`, `file:${APP}:/etc/passwd`, `file:${APP}:stub`, 'files:sb.other'])
    await assert.rejects(ask(name), /unknown request|no such file/, name);
  await assert.rejects(ask(`rescue:${APP}`), /not taken over/);
  Object.assign(owner, { server: 'b', epoch: 2 });
  await assert.rejects(ask(`files:${APP}`), /does not run here/);
});

test('a file that was copied while its upload went on: the whole one is taken', async () => {
  put(a, 'stub/docs/slow/v1', 'half');
  await compare(b);
  await new Promise((ok) => setTimeout(ok, 20));
  put(a, 'stub/docs/slow/v1', 'half and the rest');
  Object.assign(owner, { server: 'b', epoch: 2 });
  b.files.tookOver(group);
  assert.equal(await compare(b), null);
  assert.equal(fs.readFileSync(at('b/storage/stub/docs/slow/v1'), 'utf8'), 'half and the rest');
});

test('what cannot be read does not pass for deleted', async () => {
  put(a, 'stub/docs/one/v1', '1');
  await compare(b);
  fs.renameSync(a.root, `${a.root}-away`); // a disk that is not mounted
  assert.ok(await compare(b));
  assert.deepEqual(list(b), ['stub/docs/one/v1']);
  fs.renameSync(`${a.root}-away`, a.root);
  fs.chmodSync(at('a/storage/stub/docs/one'), 0o600); // listed, but not to be looked at
  if (process.getuid!() !== 0) assert.ok(await compare(b));
  fs.chmodSync(at('a/storage/stub/docs/one'), 0o755);
  assert.deepEqual(list(b), ['stub/docs/one/v1']);
});

test('asked twice for the last files: one after the other', async () => {
  for (let i = 0; i < 20; i++) put(a, `stub/docs/${i}/v1`, String(i));
  await Promise.all([b.files.last(group), b.files.last(group)]);
  assert.equal(list(b).length, 20);
});

test('right after a hand-over: this server had everything and can take it back', async () => {
  put(a, 'stub/docs/one/v1', '1');
  await b.files.last(group);
  Object.assign(owner, { server: 'b', epoch: 2 });
  // Linux stamps files with a clock a few ms behind; the real margin is SETTLED_MS.
  a.files.handed(group, Date.now() - 50);
  assert.deepEqual(a.files.missing(group), []);
  // Uploaded there afterwards, then that server is lost before any comparison.
  put(b, 'stub/docs/two/v1', '2');
  Object.assign(owner, { server: 'a', epoch: 3 });
  a.files.tookOver(group);
  assert.equal(await compare(a), null);
  assert.deepEqual(list(a), ['stub/docs/one/v1', 'stub/docs/two/v1']);
});
