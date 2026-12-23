// Copies that are left to remove, also on a server that is away now.

import { kvGet, kvSet } from '../../lib/db.ts';
import * as nodes from '../nodes.ts';
import { getApp } from '../../apps/apps.ts';
import { getService } from '../../services/services.ts';
import { getProject } from '../../supabase/projects.ts';
import { log } from '../../../../agent/src/lib/log.ts';
import { type Kind, type Server, same, thePanel, groupOfMember, online, label } from './model.ts';

// What is left to do on a server that may be away right now: remove a copy,
// or (own) make it an ordinary app or service again where it runs.
type Cleanup = { server: number; slug: string; kind: Kind; own: boolean };

const cleanups = () => JSON.parse(kvGet('failover_cleanup') ?? '[]') as Cleanup[];

export const addCleanup = (s: Server, slug: string, kind: Kind, own = false) =>
  kvSet('failover_cleanup', JSON.stringify([...cleanups(), { server: s ?? 0, slug, kind, own }]));

const cleanupPath = (c: Cleanup) =>
  ({
    app: ['apps', 'copies'],
    service: ['services', 'service-copies'],
    project: ['projects', 'project-copies'],
    panel: ['panels', 'panel-copies'],
  })[c.kind][c.own ? 0 : 1];

export async function cleanUp(only?: Server) {
  for (const c of cleanups()) {
    const s = c.server || null;
    if (only !== undefined && !(c.own && same(s, only))) continue;
    const x = { app: getApp, service: getService, project: getProject, panel: thePanel }[c.kind](c.slug);
    // Protected again, or (a copy) it lives there by now.
    const keep = !!x && (!!groupOfMember(c.kind, c.slug) || (!c.own && same(x.server_id, s)));
    if (!keep) {
      if (!online(s)) continue;
      try {
        await nodes.agentOn(s, 'DELETE', `/failover/${cleanupPath(c)}/${c.slug}`, undefined, 20 * 60_000);
      } catch (e) {
        log.warn('failover', `cleaning up ${c.slug} on ${label(s)}: ${(e as Error).message}`);
        continue;
      }
    }
    const done = JSON.stringify(c);
    kvSet('failover_cleanup', JSON.stringify(cleanups().filter((y) => JSON.stringify(y) !== done)));
  }
}
