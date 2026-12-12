// Ownership receipts of copies a move makes on a server. The core gives the
// move's id when it asks for the copy (a service, a restored project, an
// app's folder); the agent writes it into the new folder, and only when it
// created that folder itself. Removing the copy later with the same id
// succeeds only if the folder carries it: a failed or interrupted move can
// clean up exactly what it made, never something that was there before or
// that another operation put there. A request without a receipt keeps the
// old behaviour (older cores).

import fs from 'node:fs/promises';
import path from 'node:path';
import { AgentError } from './projects.ts';

const FILE = '.hangar-receipt';
const RECEIPT_RE = /^[a-z0-9-]{8,120}$/;

/** The receipt of a request, if it has one. */
export function receiptOf(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || !RECEIPT_RE.test(v)) throw new AgentError(400, 'invalid receipt');
  return v;
}

/** Marks a folder this agent just created as the copy of that move. */
export async function writeReceipt(dir: string, receipt: string | undefined) {
  if (receipt) await fs.writeFile(path.join(dir, FILE), `${receipt}\n`, { mode: 0o600 });
}

/** Refuses (409) unless the folder is the copy of that move. */
export async function requireReceipt(dir: string, receipt: string | undefined) {
  if (!receipt) return;
  const have = (await fs.readFile(path.join(dir, FILE), 'utf8').catch(() => '')).trim();
  if (have !== receipt) throw new AgentError(409, 'this copy was not made by that move', 'MOVE_RECEIPT_MISMATCH');
}
