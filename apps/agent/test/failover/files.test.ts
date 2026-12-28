// The Storage files of a protected project on two servers: real folders and
// the real link between them; who owns the group is set by hand.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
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

const { Files } = await import('../../src/failover/files.ts');
const { linkClient, linkServer } = await import('../../src/failover/link.ts');
const { failoverStore } = await import('../../src/failover/store.ts');

const APP = 'sb.shop';
const group = { id: 'g1', home: 'a', data: true, dbs: [], domains: [], apps: [{ slug: APP, ports: [], health: '/' }] };
// An app with a persistent folder, and one whose new files are uploads.
const SHOP = 'shop@data';
const shop = { ...group, id: 'g2', apps: [{ slug: 'shop', ports: [], health: '/' }] };
const owner = { server: 'a', epoch: 1 };
const key = randomBytes(32);
let clock = 0;
let cut = Infinity; // the link breaks after this many bytes of a file

async function side(me: 'a' | 'b') {
  const peer = me === 'a' ? 'b' : 'a';
  const store = failoverStore(at(me), () => 'boot');
  const root = at(me, 'storage');
  const data = at(me, 'data');
  const events: string[] = [];
  const asked: string[] = [];
  let to = 0;
  const files = new Files({
    store,
    root: () => root,
    now: () => clock,
    epoch: () => owner.epoch,
    theirs: () => owner.server === peer,
    mine: () => owner.server === me,
    stream: async (name, have) => {
      asked.push(`${have ? 'changes ' : ''}${name}`);
      return linkClient({ me, peer, key }, { host: '127.0.0.1', port: to }).stream(name, have);
    },
    event: (type, _g, detail) => events.push(`${type} ${detail}`),
    settledMs: 0,
  });
  const server = linkServer(
    { me, peer, key },
    {
      ask: async () => null,
      stream: async (name, out, have) => {
        if (name.startsWith('file:') && cut < Infinity) {
          const write = out.write.bind(out);
          let left = cut;
          out.write = ((c: Buffer, ...rest: []) => {
            left -= c.length;
            if (left < 0) return (out.destroy(), false);
            return write(c, ...rest);
          }) as typeof out.write;
        }
        assert.ok(await files.send(name, [group, shop], out, have));
      },
    },
  );
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  after(() => (server.close(), server.closeAllConnections()));
  return {
    files,
    store,
    root,
    data,
    events,
    asked,
    port: (server.address() as AddressInfo).port,
    connect: (p: number) => (to = p),
  };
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
/** The first time, what a stop of the machine cut off is finished before anything else. */
async function use(s: Side, g: typeof group) {
  for (let i = 0; !s.files.settledDown(g); i++) {
    assert.ok(i < 500, 'timed out');
    await new Promise((ok) => setTimeout(ok, 5));
  }
  s.files.tick(g);
}
/** One comparison, as the clock would start it. */
async function compare(s: Side, g = group, key = APP) {
  clock += 1_000_000;
  await use(s, g);
  for (let i = 0; (s.files as unknown as { busy: Map<string, unknown> }).busy.size; i++) {
    assert.ok(i < 500, 'timed out');
    await new Promise((ok) => setTimeout(ok, 10));
  }
  return s.files.problems.get(key) ?? null;
}

beforeEach(() => {
  Object.assign(owner, { server: 'a', epoch: 1 });
  cut = Infinity;
  for (const s of [a, b]) {
    fs.rmSync(s.root, { recursive: true, force: true });
    fs.mkdirSync(s.root, { recursive: true });
    s.store.removeDesired(APP);
    s.store.saveDesired(APP, { container: 'gw', port: 1, workers: [], stopped: false, deploy: 0, files: true });
    s.store.removeDesired('shop');
    fs.rmSync(s.data, { recursive: true, force: true });
    fs.mkdirSync(s.data);
    fs.rmSync(path.join(s.store.dir, 'kept'), { recursive: true, force: true });
    const folders = [{ id: 'data', path: s.data, rescue: 'uploads/' }];
    s.store.saveDesired('shop', { container: 'c', port: 1, workers: [], stopped: false, deploy: 1, folders });
    s.events.length = 0;
    s.asked.length = 0;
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

// ---------------- a folder whose files change in place ----------------

const mirror = (s: Side) => compare(s, shop, SHOP);
const write = (s: Side, file: string, text: string, mode = 0o644) => {
  const f = path.join(s.data, file);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  fs.chmodSync(f, mode);
};
const read = (s: Side, file: string) => fs.readFileSync(path.join(s.data, file), 'utf8');
const tree = (s: Side) =>
  (fs.readdirSync(s.data, { recursive: true }) as string[]).sort().map((f) => {
    const x = fs.lstatSync(path.join(s.data, f));
    const kind = x.isDirectory() ? 'd' : x.isSymbolicLink() ? 'l' : 'f';
    return `${f} ${kind} ${(x.mode & 0o777).toString(8)}`;
  });
const keptIn = (s: Side) => {
  const dir = path.join(s.store.dir, 'kept');
  return fs.existsSync(dir)
    ? (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(dir, f)).isFile())
    : [];
};
const pause = () => new Promise((ok) => setTimeout(ok, 20));

test('folders: contents, rights, links and empty folders are the same, also after changes', async () => {
  write(a, 'one.txt', 'one');
  write(a, 'run.sh', 'x', 0o755);
  write(a, 'deep/er/two', '2', 0o600);
  fs.mkdirSync(path.join(a.data, 'empty'), { mode: 0o700 });
  fs.chmodSync(a.data, 0o750);
  fs.symlinkSync('one.txt', path.join(a.data, 'link'));
  assert.equal(b.files.complete(shop), false);
  assert.equal(await mirror(b), null);
  assert.ok(b.files.complete(shop));
  assert.deepEqual(tree(b), tree(a));
  assert.equal(fs.statSync(b.data).mode & 0o777, 0o750);
  await pause();
  write(a, 'one.txt', 'ONE'); // the same length
  fs.chmodSync(path.join(a.data, 'run.sh'), 0o644);
  fs.unlinkSync(path.join(a.data, 'link'));
  fs.symlinkSync('run.sh', path.join(a.data, 'link'));
  fs.rmSync(path.join(a.data, 'deep'), { recursive: true });
  write(a, 'deep', 'a file by now');
  fs.rmdirSync(path.join(a.data, 'empty'));
  assert.equal(await mirror(b), null);
  assert.deepEqual(tree(b), tree(a));
  assert.deepEqual([read(b, 'one.txt'), read(b, 'link'), read(b, 'deep')], ['ONE', 'x', 'a file by now']);
  assert.deepEqual(keptIn(b), [], 'nothing is kept while all is well');
});

test('folders: a SQLite database in use arrives whole, with what is still in its log', async () => {
  const file = path.join(a.data, 'app.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (x TEXT, y TEXT)');
  const add = (n: number) => {
    // Both rows, or none.
    db.exec(`BEGIN; INSERT INTO t VALUES ('a', '${n}'); INSERT INTO t VALUES ('b', '${n}'); COMMIT`);
  };
  for (let i = 0; i < 200; i++) add(i);
  const rows = (s: Side) => {
    const d = new DatabaseSync(path.join(s.data, 'app.db'), { readOnly: true });
    const n = d.prepare('SELECT count(*) n, count(DISTINCT y) m FROM t').get() as { n: number; m: number };
    assert.equal((d.prepare('PRAGMA integrity_check').get() as Record<string, string>).integrity_check, 'ok');
    d.close();
    assert.equal(n.n, n.m * 2);
    return n.m;
  };
  assert.equal(await mirror(b), null);
  assert.deepEqual(
    tree(b).map((x) => x.split(' ')[0]),
    ['app.db'],
  );
  assert.equal(rows(b), 200);
  // Written to all the time.
  let n = 200;
  const busy = setInterval(() => add(n++), 1);
  for (let i = 0; i < 5; i++) {
    assert.equal(await mirror(b), null);
    assert.ok(rows(b) >= 200);
  }
  clearInterval(busy);
  // Stopped without closing: the last changes are in the log only.
  add(n++);
  await b.files.last(shop);
  assert.equal(rows(b), n);
  db.close();
  await b.files.last(shop);
  assert.equal(rows(b), n);
  assert.equal(read(a, 'app.db').length, read(b, 'app.db').length);
});

test('folders: of a large database only the changes come, also when the last time was cut off', async () => {
  const db = new DatabaseSync(path.join(a.data, 'big.db'));
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (n INTEGER PRIMARY KEY, x TEXT)');
  const add = db.prepare('INSERT INTO t (x) VALUES (?)');
  for (let i = 0; i < 300; i++) add.run('x'.repeat(2000));
  const rows = () => {
    const d = new DatabaseSync(path.join(b.data, 'big.db'), { readOnly: true });
    const { n } = d.prepare('SELECT count(*) n FROM t').get() as { n: number };
    assert.equal((d.prepare('PRAGMA integrity_check').get() as Record<string, string>).integrity_check, 'ok');
    d.close();
    return n;
  };
  assert.equal(await mirror(b), null);
  assert.equal(rows(), 300);
  assert.deepEqual(b.asked.slice(-1), [`file:${SHOP}:big.db`]);
  await pause();
  add.run('one more');
  assert.equal(await mirror(b), null);
  assert.deepEqual(b.asked.slice(-1), [`changes file:${SHOP}:big.db`]);
  assert.equal(rows(), 301);
  assert.ok(!fs.existsSync(at('b', '.hangar-copy')));
  // The machine stopped while it was written into the copy.
  await pause();
  add.run('and one');
  const file = path.join(b.data, 'big.db');
  const before = fs.readFileSync(file);
  fs.mkdirSync(at('b', '.hangar-copy'));
  const redo = at('b', '.hangar-copy/redo-1-1');
  const { Readable } = await import('node:stream');
  const { BLOCK, difference, hashes, saveRedo } = await import('../../src/failover/blocks.ts');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const from = path.join(a.data, 'big.db');
  await saveRedo(Readable.from(difference(from, await hashes(file))), [], redo);
  const s = fs.statSync(from);
  fs.writeFileSync(`${redo}.json`, JSON.stringify({ file: 'big.db', size: s.size, mtime: Math.floor(s.mtimeMs) }));
  // Half of a block that is different.
  const now = fs.readFileSync(from);
  const block = [...Array(Math.floor(before.length / BLOCK)).keys()].find(
    (n) => !before.subarray(n * BLOCK, (n + 1) * BLOCK).equals(now.subarray(n * BLOCK, (n + 1) * BLOCK)),
  )!;
  fs.writeFileSync(file, before.fill(0, block * BLOCK, block * BLOCK + BLOCK / 2));
  const again = new Files({ ...(b.files as unknown as { d: ConstructorParameters<typeof Files>[0] }).d });
  assert.equal(again.settledDown(shop), false, 'nothing may use it before that');
  while (!again.settledDown(shop)) await pause();
  assert.equal(rows(), 302);
  assert.ok(again.complete(shop));
  assert.ok(!fs.existsSync(at('b', '.hangar-copy')));
  // The same, but it does not fit: it has to come as a whole, and nothing starts before.
  fs.mkdirSync(at('b', '.hangar-copy'));
  await saveRedo(Readable.from(difference(from, Buffer.alloc(0))), [], redo);
  const cutOff = JSON.stringify({ file: 'big.db', size: s.size - 4096, mtime: 0 });
  fs.writeFileSync(`${redo}.json`, cutOff);
  const third = new Files({ ...(b.files as unknown as { d: ConstructorParameters<typeof Files>[0] }).d });
  while (!third.settledDown(shop)) await pause();
  assert.equal(third.complete(shop), false);
  assert.equal(await mirror(b), null);
  assert.ok(b.files.complete(shop));
  assert.equal(rows(), 302);
  db.close();
});

test('folders: taken over while a copy was being written, it is finished first', async () => {
  const { saveRedo, difference } = await import('../../src/failover/blocks.ts');
  const { Readable } = await import('node:stream');
  const file = path.join(a.data, 'big.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE t (x TEXT)');
  const add = db.prepare('INSERT INTO t VALUES (?)');
  for (let i = 0; i < 200; i++) add.run('x'.repeat(2000));
  db.close();
  assert.equal(await mirror(b), null);
  assert.ok(b.files.complete(shop));
  // Stopped half-way: the file is of no use without what is in TMP.
  const tmp = at('b', '.hangar-copy');
  fs.mkdirSync(tmp);
  await saveRedo(Readable.from(difference(file, Buffer.alloc(0))), [], path.join(tmp, 'redo-1-1'));
  const { size, mtimeMs } = fs.statSync(file);
  const redo = JSON.stringify({ file: 'big.db', size, mtime: Math.floor(mtimeMs) });
  fs.writeFileSync(path.join(tmp, 'redo-1-1.json'), redo);
  const copy = path.join(b.data, 'big.db');
  fs.writeFileSync(copy, fs.readFileSync(copy).fill(0, 0, 50_000));
  const later = new Files((b.files as unknown as { d: ConstructorParameters<typeof Files>[0] }).d);
  assert.equal(later.complete(shop), false, 'not before it was looked at');
  assert.ok(later.missing(shop).length);
  later.tookOver(shop);
  await pause();
  while (!later.settledDown(shop)) await pause();
  assert.ok(fs.readFileSync(copy).equals(fs.readFileSync(file)));
  assert.ok(!fs.existsSync(tmp));
});

test('folders: without a database it is not complete', async () => {
  const db = new DatabaseSync(path.join(a.data, 'app.db'));
  db.exec('CREATE TABLE t (x TEXT)');
  db.close();
  const files = b.files as unknown as { fetch: () => Promise<boolean> };
  const fetch = files.fetch;
  files.fetch = async () => false; // it cannot be read there
  assert.match(String(await mirror(b)), /app\.db could not be read there/);
  assert.equal(b.files.complete(shop), false);
  files.fetch = fetch;
  assert.equal(await mirror(b), null);
  assert.ok(b.files.complete(shop));
});

test('folders: what a folder leaves out stays where it is', async () => {
  const folders = [{ id: 'data', path: b.data, skip: ['uploads'] }];
  for (const s of [a, b])
    s.store.saveDesired('shop', {
      ...{ container: 'c', port: 1, workers: [], stopped: false, deploy: 1 },
      folders: [{ ...folders[0], path: s.data }],
    });
  write(a, 'one', '1');
  write(a, 'uploads/a', 'a');
  write(b, 'uploads/b', 'b');
  assert.equal(await mirror(b), null);
  assert.deepEqual(tree(b), ['one f 644', 'uploads d 755', 'uploads/b f 644']);
  await assert.rejects(b.files.send(`file:${SHOP}:uploads/b`, [group, shop], new PassThrough()), /unknown request/);
});

test('folders: what is different on the lost server is kept there, and only new uploads are taken over', async () => {
  write(a, 'config', 'v1');
  write(a, 'uploads/old.jpg', 'old');
  write(a, 'gone', 'x');
  await use(a, shop); // it is used here
  await mirror(b);
  await pause();
  // The last moments of the server that is lost.
  write(a, 'config', 'v2, never copied');
  write(a, 'uploads/new.jpg', 'new');
  write(a, 'cache/tmp', 'tmp');
  Object.assign(owner, { server: 'b', epoch: 2 });
  b.files.tookOver(shop);
  fs.rmSync(path.join(b.data, 'gone'));
  assert.match((await mirror(a))!, /come first/);
  assert.equal(await mirror(b), null);
  assert.ok(b.events.includes('files-rescued 1'));
  assert.equal(read(b, 'uploads/new.jpg'), 'new');
  assert.ok(!fs.existsSync(path.join(b.data, 'cache')) && !fs.existsSync(path.join(b.data, 'gone')));
  assert.equal(await mirror(a), null);
  assert.deepEqual(tree(a), tree(b));
  assert.equal(read(a, 'config'), 'v1');
  assert.deepEqual(keptIn(a).sort(), ['shop@data-2/cache/tmp', 'shop@data-2/config', 'shop@data-2/gone']);
  assert.match(a.events.at(-1)!, /^files-kept 3, /);
  assert.equal(await mirror(a), null);
  assert.equal(a.events.filter((e) => e.startsWith('files-kept')).length, 1);
});

test('folders: after a planned switch nothing is kept, and nothing is missing', async () => {
  write(a, 'one', '1');
  await use(a, shop);
  await mirror(b);
  // A file is on its way there: not good for a sudden switch, no reason against a planned one, which waits for it.
  const placing = (b.files as unknown as { placing: Map<string, number> }).placing;
  placing.set('shop@data', 1);
  assert.match(b.files.missing(shop)[0], /not all of its files/);
  assert.deepEqual(b.files.missing(shop, true), []);
  setTimeout(() => placing.set('shop@data', 0), 300);
  await pause();
  write(a, 'one', '1, just before');
  await b.files.last(shop);
  assert.equal(placing.get('shop@data'), 0);
  Object.assign(owner, { server: 'b', epoch: 2 });
  a.files.handed(shop, Date.now());
  assert.equal(read(b, 'one'), '1, just before');
  await pause();
  write(b, 'one', '2');
  assert.equal(await mirror(a), null);
  assert.equal(read(a, 'one'), '2');
  assert.deepEqual(keptIn(a), []);
});

test('folders: nothing outside the folder is read or written', async () => {
  const outside = at('outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret'), 'secret');
  // The app swaps a folder for a link after it was listed.
  write(a, 'dir/secret', 'mine');
  fs.symlinkSync(outside, path.join(a.data, 'way-out'));
  const ask = (name: string) =>
    linkClient({ me: 'b', peer: 'a', key }, { host: '127.0.0.1', port: a.port })
      .stream(name)
      .then(
        () => 'sent',
        (e: Error) => e.message,
      );
  assert.equal(await ask(`file:${SHOP}:dir/secret`), 'sent');
  assert.match(await ask(`file:${SHOP}:way-out/secret`), /not in the folder/);
  assert.match(await ask(`file:${SHOP}:way-out`), /no such file/);
  assert.match(await ask(`file:${SHOP}:../storage/x`), /unknown request/);
  // On the other side a link is only ever a link.
  assert.equal(await mirror(b), null);
  fs.unlinkSync(path.join(a.data, 'way-out'));
  write(a, 'way-out/secret', 'not over the one outside');
  assert.equal(await mirror(b), null);
  assert.equal(fs.readFileSync(path.join(outside, 'secret'), 'utf8'), 'secret');
  assert.equal(read(b, 'way-out/secret'), 'not over the one outside');
});

test('folders: what an app prepares for the copy in its own folder leads nowhere', async () => {
  const outside = at('outside2');
  fs.mkdirSync(outside, { recursive: true });
  const target = path.join(outside, 'target');
  fs.writeFileSync(target, 'as it was');
  fs.writeFileSync(`${target}-wal`, 'as it was');
  const { saveRedo, difference } = await import('../../src/failover/blocks.ts');
  const { Readable } = await import('node:stream');
  write(b, 'evil', 'written by the app');
  const plant = async (dir: string, file: string) => {
    fs.mkdirSync(dir, { recursive: true });
    await saveRedo(
      Readable.from(difference(path.join(b.data, 'evil'), Buffer.alloc(0))),
      [],
      path.join(dir, 'redo-1-1'),
    );
    fs.writeFileSync(path.join(dir, 'redo-1-1.json'), JSON.stringify({ file, size: 18, mtime: 1 }));
  };
  const start = async () => {
    const s = new Files((b.files as unknown as { d: ConstructorParameters<typeof Files>[0] }).d);
    while (!s.settledDown(shop)) await pause();
    return s;
  };
  const untouched = () => {
    assert.equal(fs.readFileSync(target, 'utf8'), 'as it was');
    assert.equal(fs.readFileSync(`${target}-wal`, 'utf8'), 'as it was');
  };
  fs.symlinkSync(target, path.join(b.data, 'link'));
  for (const [owns, file] of [
    ['b', '../../outside2/target'],
    ['b', 'link'],
    ['a', '../../outside2/target'],
    ['a', 'link'],
  ]) {
    owner.server = owns;
    await plant(path.join(b.data, '.hangar-copy'), file);
    const s = await start();
    untouched();
    assert.ok(!fs.existsSync(path.join(b.data, '.hangar-copy')));
    // Where it runs, its app cannot keep itself from starting. Where it is a copy, all of it comes again.
    if (owns === 'a') assert.equal(s.complete(shop), false);
  }
  // A link in place of the folder.
  owner.server = 'a';
  fs.symlinkSync(outside, path.join(b.data, '.hangar-copy'));
  write(a, 'new', 'x');
  assert.equal(await mirror(b), null);
  assert.deepEqual(fs.readdirSync(outside).sort(), ['target', 'target-wal']);
  untouched();
});

test("folders: the panel's is no volume, so nothing is ever written beside it", async () => {
  const d = b.store.desired('shop')!;
  b.store.saveDesired('shop', { ...d, folders: d.folders!.map((f) => ({ ...f, inside: true as const })) });
  // As the guard sees it: a mount of its own, in a file system it cannot write to.
  const beside = at('b', '.hangar-copy');
  fs.writeFileSync(beside, 'not a folder');
  write(a, 'hangar.db', 'x');
  assert.equal(await mirror(b), null);
  assert.equal(read(b, 'hangar.db'), 'x');
  assert.equal(fs.readFileSync(beside, 'utf8'), 'not a folder');
  assert.ok(!fs.existsSync(path.join(b.data, '.hangar-copy')));
  fs.rmSync(beside);
});

test('folders: a file is put in its place by the folder that was checked', async () => {
  const { putInside, snapshot } = await import('../../src/failover/folders.ts');
  const outside = at('outside3');
  fs.mkdirSync(outside, { recursive: true });
  write(a, 'dir/one', '1');
  const from = at('a', 'from');
  fs.writeFileSync(from, 'new');
  await putInside(a.data, 'dir/one', from);
  assert.equal(read(a, 'dir/one'), 'new');
  fs.writeFileSync(from, 'new');
  fs.symlinkSync(outside, path.join(a.data, 'out'));
  await assert.rejects(putInside(a.data, 'out/one', from));
  assert.deepEqual(fs.readdirSync(outside), []);
  // SQLite follows links by itself.
  const db = new DatabaseSync(path.join(outside, 'theirs.db'));
  db.exec('CREATE TABLE secret (x)');
  db.close();
  fs.symlinkSync(path.join(outside, 'theirs.db'), path.join(a.data, 'mine.db'));
  // One that cannot be used: an error, and no wait for ever.
  const { execFileSync } = await import('node:child_process');
  const own = new DatabaseSync(path.join(a.data, 'own.db'));
  own.exec('CREATE TABLE t (x); INSERT INTO t VALUES (1)');
  own.close();
  assert.equal(await snapshot(a.data, 'own.db', at('a', 'to')), true);
  execFileSync('mkfifo', [path.join(a.data, 'own.db-journal')]);
  await assert.rejects(snapshot(a.data, 'own.db', at('a', 'to2'), 1_000), /own\.db: SQLite/);
  assert.equal(await snapshot(a.data, 'mine.db', at('a', 'to')), false);
  await assert.rejects(snapshot(a.data, 'out/theirs.db', at('a', 'to')), /not in the folder/);
});

test('folders: a file that claims to be larger than the disk does not fill it', async () => {
  fs.writeFileSync(path.join(a.data, 'huge'), '');
  fs.truncateSync(path.join(a.data, 'huge'), 8 * 1024 ** 4);
  await assert.rejects(
    mirror(b).then((e) => assert.equal(e, null)),
    /not enough free space/,
  );
  assert.ok(!fs.existsSync(path.join(b.data, 'huge')));
});
