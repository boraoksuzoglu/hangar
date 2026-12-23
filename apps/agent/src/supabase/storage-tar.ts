// Writes a tar archive the way GNU tar does with --xattrs, from files that
// are not on this disk (the objects of a bucket). It opens like one made of
// a project's Storage folder.

const BLOCK = 512;

export type Entry = { name: string; size: number; attributes: Record<string, string> };

function header(name: string, size: number, type: string): Buffer {
  const b = Buffer.alloc(BLOCK);
  const octal = (v: number, at: number, length: number) =>
    b.write(`${v.toString(8).padStart(length - 1, '0')}\0`, at, 'latin1');
  b.write(name, 0, 100, 'utf8');
  octal(type === '5' ? 0o755 : 0o644, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  // Past 8 GB the real size is in the extended header.
  octal(size < 8 ** 11 ? size : 0, 124, 12);
  octal(0, 136, 12);
  b.write('        ', 148, 'latin1');
  b.write(type, 156, 'latin1');
  b.write('ustar\x0000', 257, 'latin1');
  let sum = 0;
  for (const x of b) sum += x;
  b.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return b;
}

export const padding = (size: number) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

/** "<length> <key>=<value>\n", where the length counts itself. */
function record(key: string, value: string): string {
  const rest = Buffer.byteLength(` ${key}=${value}\n`);
  let n = rest + String(rest).length;
  if (rest + String(n).length !== n) n = rest + String(n).length;
  return `${n} ${key}=${value}\n`;
}

/** What comes before the content of a file. */
export function entryHeader({ name, size, attributes }: Entry): Buffer {
  const more = Buffer.from(
    [
      record('path', name),
      record('size', String(size)),
      ...Object.entries(attributes).map(([k, v]) => record(`SCHILY.xattr.${k}`, v)),
    ].join(''),
  );
  return Buffer.concat([
    header('././@PaxHeader', more.length, 'x'),
    more,
    padding(more.length),
    header('file', size, '0'),
  ]);
}

export const directory = (name: string) => header(`${name}/`, 0, '5');
export const END = Buffer.alloc(2 * BLOCK);
