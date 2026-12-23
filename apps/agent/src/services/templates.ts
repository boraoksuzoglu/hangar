// The templates services are made from (templates/services).

import fs from 'node:fs/promises';
import path from 'node:path';
import { composeVolumes, type ComposeVolume } from './compose-volumes.ts';
import { sizingOf, type ServiceSizing } from './sizes.ts';
import { TPL } from './common.ts';

export type Step =
  | { type: 'pg_dump'; service: string; user: string; db: string; file: string }
  | { type: 'mongodump'; service: string; user: string; password: string; file: string }
  // Password and database come from the container's own MARIADB_* variables.
  | { type: 'mariadb_dump'; service: string; file: string }
  | { type: 'redis'; service: string; file: string }
  // live: read through the running service instead of stopping it (files that
  // may change one by one, not a database). A move's last backup still stops it.
  | {
      type: 'volume';
      volume: string;
      stop?: string[];
      live?: { service: string; path: string; exclude?: string[] };
      file: string;
    };

export type Manifest = {
  id: string;
  name: string;
  // "app": a ready-made web app (Umami…), shown with the apps in the panel.
  // Anything else ("database", later "queue", "cache", "storage"…): a service
  // the apps use behind the scenes, shown under Servisler.
  category: string;
  description: string;
  main: string;
  tcp?: { port: number };
  web?: { port: number; health?: string };
  memory: string;
  defaults: Record<string, string>;
  secrets: Record<string, 'hex12' | 'hex24' | 'hex32' | 'b64_32' | 'b64_48'>;
  connection?: { url: string; env: string[]; fields: string[] };
  login?: { user: string; passwordVar: string };
  setup?: 'umami' | 'wordpress';
  firstRun?: string;
  backup: Step[];
};

// What GET /service-templates gives: the manifest, where the template has
// them its size presets, and its named volumes (from compose.yml).
export type TemplateInfo = Manifest & Partial<ServiceSizing> & { volumes: ComposeVolume[] };

export async function listTemplates(): Promise<TemplateInfo[]> {
  const out: TemplateInfo[] = [];
  for (const e of await fs.readdir(TPL, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    try {
      const volumes = composeVolumes(await fs.readFile(path.join(TPL, e.name, 'compose.yml'), 'utf8').catch(() => ''));
      out.push({ ...(await templateManifest(e.name)), ...sizingOf(e.name), volumes });
    } catch {}
  }
  const order = ['postgres', 'mariadb', 'mongodb', 'redis', 'wordpress', 'umami', 'plausible', 'uptime-kuma'];
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  // Databases, then the other services, then ready-made web apps.
  const group = (c: string) => (c === 'database' ? 0 : c === 'app' ? 2 : 1);
  return out.sort(
    (a, b) => group(a.category) - group(b.category) || rank(a.id) - rank(b.id) || a.name.localeCompare(b.name),
  );
}

export async function templateManifest(id: string): Promise<Manifest> {
  return { ...(JSON.parse(await fs.readFile(path.join(TPL, id, 'service.json'), 'utf8')) as Manifest), id };
}
