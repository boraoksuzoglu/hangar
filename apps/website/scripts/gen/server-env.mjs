// Importing server modules (to read tool definitions or the error catalog)
// opens the registry database at import time. Point it at a throwaway
// directory so a generator never touches real data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO } from './util.mjs';

let dir = null;
export function scratchServerEnv() {
  if (dir) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-docs-gen-'));
  process.env.HANGAR_DATA = dir;
  process.env.HANGAR_TEMPLATES ??= path.join(REPO, 'templates');
  process.env.HANGAR_PANEL_URL ??= 'https://hangar.example.com';
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
}
