// A large file that changes a little all the time (a database): only the
// parts that are different go over the link, and only they are written.
//
// - The side that has an older copy sends the hashes of its blocks.
// - The other one answers with the blocks that differ and the hash of all.
// - They are on disk here in a file of their own first ("redo"). If the
//   machine stops while they are being written into the copy, the same is
//   simply written again: the copy is never left half old, half new.

import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const BLOCK = 32 * 1024;
const HASH = 16;
const END = 0xffffffff;
/** What fits into one request: hashes of 32 GB. */
export const MAX_HASHES = 16 * 1024 * 1024;

const hashOf = (b: Buffer) => createHash('sha256').update(b).digest().subarray(0, HASH);

async function* blocks(file: string): AsyncGenerator<Buffer> {
  const open = await fs.open(file, 'r');
  try {
    for (let at = 0; ; at += BLOCK) {
      const { bytesRead, buffer } = await open.read(Buffer.allocUnsafe(BLOCK), 0, BLOCK, at);
      if (!bytesRead) return;
      yield buffer.subarray(0, bytesRead);
      if (bytesRead < BLOCK) return;
    }
  } finally {
    await open.close();
  }
}

export async function hashes(file: string): Promise<Buffer> {
  const out: Buffer[] = [];
  for await (const b of blocks(file)) out.push(hashOf(b));
  return Buffer.concat(out);
}

/** The blocks of `file` that are not in `have`, then the hash of the whole file. */
export async function* difference(file: string, have: Buffer): AsyncGenerator<Buffer> {
  const all = createHash('sha256');
  let n = 0;
  for await (const b of blocks(file)) {
    all.update(b);
    if (!hashOf(b).equals(have.subarray(n * HASH, (n + 1) * HASH))) {
      const head = Buffer.alloc(8);
      head.writeUInt32BE(n, 0);
      head.writeUInt32BE(b.length, 4);
      yield Buffer.concat([head, b]);
    }
    n++;
  }
  const end = Buffer.alloc(8);
  end.writeUInt32BE(END, 0);
  yield Buffer.concat([end, all.digest()]);
}

/** Reads what difference() wrote; throws when it is not all there. */
async function* read(redo: string): AsyncGenerator<{ n: number; data: Buffer }> {
  const open = await fs.open(redo, 'r');
  try {
    const { size } = await open.stat();
    for (let at = 0; at + 8 <= size;) {
      const head = Buffer.alloc(8);
      await open.read(head, 0, 8, at);
      const [n, length] = [head.readUInt32BE(0), head.readUInt32BE(4)];
      const want = n === END ? 32 : length;
      if (want > BLOCK || at + 8 + want > size) break;
      const data = Buffer.alloc(want);
      await open.read(data, 0, want, at + 8);
      yield { n, data };
      if (n === END) return;
      at += 8 + want;
    }
    throw new Error('the changes broke off');
  } finally {
    await open.close();
  }
}

/** Saves the changes; they are only used once they are complete and on disk. */
export async function saveRedo(from: Readable, through: Transform[], redo: string) {
  await pipeline([from, ...through, createWriteStream(redo, { mode: 0o600 })]);
  for await (const _ of read(redo));
  const open = await fs.open(redo, 'r+');
  await open.sync().finally(() => open.close());
}

/** Writes the changes into the copy. Can be repeated. */
export async function applyRedo(redo: string, file: string, size: number, mtime: number) {
  const open = await fs.open(file, 'r+');
  let want: Buffer | null = null;
  try {
    for await (const { n, data } of read(redo)) {
      if (n === END) want = data;
      else await open.write(data, 0, data.length, n * BLOCK);
    }
    await open.truncate(size);
    await open.sync();
  } finally {
    await open.close();
  }
  const all = createHash('sha256');
  for await (const b of blocks(file)) all.update(b);
  // The next time it comes as a whole.
  if (!all.digest().equals(want!)) return false;
  await fs.utimes(file, new Date(), new Date(mtime));
  return true;
}
