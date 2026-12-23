// Deletes the lines of Docker's json-file logs that are older than a moment,
// in place. Runs in a short-lived container that sees only the log folders
// it is given (log-retention.ts):
//   node log-trim.ts <ISO time> <folder>
//
// Docker keeps a container's current log file open and appends to it, so the
// file can be neither replaced nor shortened from the front without losing
// lines written meanwhile. The old lines are overwritten with spaces instead:
// their content is gone at once, nothing that is being written is touched,
// and Docker skips the blanks when it reads the log. Docker's own rotation
// gives the space back. Rotated files are finished: one with only old lines
// is removed.

import fs from 'node:fs/promises';
import path from 'node:path';

const CHUNK = 1024 * 1024;
// {"log":"…","stream":"stdout","time":"2026-12-16T03:00:00.123456789Z"}
const TIME = /"time":"([^"]+)"\}\s*$/;

export type Trimmed = { lines: number; bytes: number };

/** Blanks the lines before `cutoff`; `all`: the file has no newer line. */
export async function blankOldLines(file: string, cutoff: number): Promise<Trimmed & { all: boolean }> {
  const fh = await fs.open(file, 'r+');
  try {
    let pos = 0; // where the next read starts
    let rest = Buffer.alloc(0); // an unfinished line from the last read
    let end = 0; // everything before this offset is old
    let lines = 0;
    let kept = false;
    const buf = Buffer.alloc(CHUNK);
    while (!kept) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK, pos);
      if (!bytesRead) break;
      const data = Buffer.concat([rest, buf.subarray(0, bytesRead)]);
      const start = pos - rest.length;
      pos += bytesRead;
      let from = 0;
      for (let nl = data.indexOf(10, from); nl !== -1; nl = data.indexOf(10, from)) {
        const at = Date.parse(TIME.exec(data.toString('utf8', Math.max(from, nl - 200), nl))?.[1] ?? '');
        if (at >= cutoff) {
          kept = true;
          break;
        }
        // A line without a time (blanked before, or damaged) goes with an old one after it.
        if (!Number.isNaN(at)) {
          lines++;
          end = start + nl + 1;
        }
        from = nl + 1;
      }
      rest = Buffer.from(data.subarray(from));
    }
    if (lines) {
      const blank = Buffer.alloc(Math.min(CHUNK, end), 32);
      for (let at = 0; at < end; at += blank.length) {
        const n = Math.min(blank.length, end - at);
        if (at + n === end) blank[n - 1] = 10;
        await fh.write(blank, 0, n, at);
      }
    }
    return { lines, bytes: lines ? end : 0, all: !kept && lines > 0 && !rest.length };
  } finally {
    await fh.close();
  }
}

/** Every log file of the containers whose log folders are in `root`. */
export async function trimFolder(root: string, cutoff: number): Promise<Trimmed & { files: number }> {
  const total = { files: 0, lines: 0, bytes: 0 };
  for (const dir of await fs.readdir(root)) {
    for (const f of await fs.readdir(path.join(root, dir))) {
      const m = /^[0-9a-f]+-json\.log(\.\d+)?(\.gz)?$/.exec(f);
      if (!m) continue;
      const file = path.join(root, dir, f);
      try {
        if (m[2]) {
          // Compressed by Docker when it was rotated: last changed with its newest line.
          const st = await fs.stat(file);
          if (st.mtimeMs >= cutoff) continue;
          await fs.rm(file);
          total.bytes += st.size;
        } else {
          const r = await blankOldLines(file, cutoff);
          if (!r.lines) continue;
          if (m[1] && r.all) await fs.rm(file);
          total.lines += r.lines;
          total.bytes += r.bytes;
        }
        total.files++;
      } catch (e) {
        // Rotated away meanwhile: the next run finds it under its new name.
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
  }
  return total;
}

if (import.meta.main) {
  const cutoff = Date.parse(process.argv[2] ?? '');
  if (Number.isNaN(cutoff) || !process.argv[3]) throw new Error('usage: log-trim.ts <ISO time> <folder>');
  console.log(JSON.stringify(await trimFolder(process.argv[3], cutoff)));
}
