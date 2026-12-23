// Weekly: are the apps built on a base image (node:22-alpine, caddy…) that
// has a newer version now (same tag, new digest, usually security fixes)?
// A redeploy picks it up. Shown in the panel and sent as a notification.

import { agent } from '../lib/agent.ts';
import { db, kvGet, kvSet } from '../lib/db.ts';
import { config } from '../lib/config.ts';
import { esc, notify } from '../monitoring/notify.ts';
import { notifyT } from '../lib/locale.ts';
import { log } from '../../../agent/src/lib/log.ts';
import { heldBack, inRehearsal } from '../backups/rehearsal.ts';

export type Outdated = { image: string; built: string; now: string };
type State = { checkedAt: string | null; apps: Record<string, Outdated[]>; notified: string[] };

const load = (): State => JSON.parse(kvGet('app_updates') ?? '{"checkedAt":null,"apps":{},"notified":[]}') as State;

export function appUpdates() {
  return load();
}

export function outdatedFor(slug: string): Outdated[] {
  return load().apps[slug] ?? [];
}

let running = false;
export async function checkAppUpdates() {
  if (running) return load();
  running = true;
  try {
    const rows = db
      .prepare(
        `SELECT a.slug, d.base_images FROM apps a JOIN deployments d ON d.id = a.live_deployment_id WHERE a.live_deployment_id IS NOT NULL`,
      )
      .all() as {
      slug: string;
      base_images: string;
    }[];
    const built = rows.map((r) => ({
      slug: r.slug,
      images: JSON.parse(r.base_images || '{}') as Record<string, string>,
    }));
    const refs = [...new Set(built.flatMap((b) => Object.keys(b.images)))];
    const now = refs.length
      ? await agent<Record<string, string | null>>('POST', '/images/digests', { refs }, 15 * 60_000)
      : {};
    const apps: Record<string, Outdated[]> = {};
    for (const b of built) {
      const list = Object.entries(b.images)
        .filter(([ref, d]) => now[ref] && now[ref] !== d)
        .map(([ref, d]) => ({ image: ref, built: d, now: now[ref]! }));
      if (list.length) apps[b.slug] = list;
    }
    const prev = load();
    // Tell once per new finding (app + image + new digest).
    const keys = Object.entries(apps).flatMap(([slug, l]) => l.map((o) => `${slug}|${o.image}|${o.now}`));
    const fresh = keys.filter((k) => !prev.notified.includes(k));
    if (fresh.length) {
      const lines = Object.entries(apps).map(
        ([slug, l]) => `• <b>${esc(slug)}</b>: ${l.map((o) => esc(o.image)).join(', ')}`,
      );
      notify(
        'app_updates',
        `🧩 ${notifyT('apps:baseImageUpdates')}\n${lines.join('\n')}\n${esc(config.panelUrl)}/apps`,
        {
          key: `app_updates:${fresh.join(',')}`,
          everyMs: 0,
        },
      );
    }
    const state: State = { checkedAt: new Date().toISOString(), apps, notified: keys };
    kvSet('app_updates', JSON.stringify(state));
    return state;
  } finally {
    running = false;
  }
}

// Mondays after 06:00 UTC, once.
export function startAppUpdates() {
  setInterval(() => {
    const now = new Date();
    const s = load();
    if (now.getUTCDay() !== 1 || now.getUTCHours() < 6) return;
    if (inRehearsal()) return heldBack('update checks');
    if (s.checkedAt && now.getTime() - new Date(s.checkedAt).getTime() < 3 * 86400_000) return;
    checkAppUpdates().catch((e) => log.error('appupdates', `app updates: ${(e as Error).message}`));
  }, 30 * 60_000).unref();
}
