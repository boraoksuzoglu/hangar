// A snapshot of a SQLite database an app is using, in a process of its own:
// `node snapshot.ts <folder> <file> <to>` (started by folders.ts).
//
// The app can put anything into its folder, also a pipe where SQLite expects
// a file. Opening that waits for ever, and would hold up the whole guard.

import fs from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

const [root, file, to] = process.argv.slice(2);
// As the owner of the file SQLite makes what lies beside it, if it has to.
const db = new DatabaseSync(path.join(root, file), { readOnly: true, timeout: 5_000 });
// SQLite opens by name: the app may have put a link there since it was
// checked. Links on the way are followed first, and the last part is never
// opened through one (nor is what lies beside it).
const opened = (db.prepare('PRAGMA database_list').get() as { file: string }).file;
const fds = fs.existsSync('/proc/self/fd') ? fs.readdirSync('/proc/self/fd') : null; // (macOS: development only)
const held = fds?.map((fd) => {
  try {
    return fs.readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    return ''; // the one that listed them
  }
});
if (!opened.startsWith(`${fs.realpathSync(root)}/`) || (held && !held.includes(opened)))
  throw new Error('not in the folder');
// In one go: it would start over with every write in between.
await backup(db, to, { rate: 1_000_000_000 });
db.close();
