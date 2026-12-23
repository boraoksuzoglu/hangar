// A project in the registry, who may see it, and what runs on it now.

import { db, type Project } from '../lib/db.ts';
import { runningMove } from '../servers/move-journal.ts';
import { publicDetail } from '../../../agent/src/lib/log.ts';

export function getProject(slug: string): Project | undefined {
  return db.prepare('SELECT * FROM projects WHERE slug = ?').get(slug) as Project | undefined;
}

export function publicUrl(p: Pick<Project, 'domain' | 'gw_port'>) {
  return p.domain ? `https://${p.domain}` : `http://127.0.0.1:${p.gw_port}`;
}

// The status text after a primary-domain change starts with this; the panel
// shows its own (translated) notice for it.
export const PRIMARY_DOMAIN_TEXT = 'The main domain is now ';

// Status messages are shown to everyone with access to the resource and
// often quote an agent's report: cleaned like an error text (log.ts).
export function setStatus(id: number, status: string, message = '') {
  db.prepare('UPDATE projects SET status = ?, status_message = ? WHERE id = ?').run(
    status,
    publicDetail(message, 2000),
    id,
  );
}

export const jobs = new Map<string, Promise<void>>();

/**
 * A job of the project runs in this process, or a move of it runs (in any
 * process: the move journal is the fence). Nothing else may start, stop,
 * change or delete it meanwhile.
 */
export function busy(slug: string) {
  return jobs.has(slug) || !!runningMove(db, 'project', slug);
}
