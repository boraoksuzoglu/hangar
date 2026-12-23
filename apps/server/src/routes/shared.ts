// What several route files need: cookies, the client's address, errors, who may do what.

import { type Context } from 'hono';
import { getCookie } from 'hono/cookie';
import type http from 'node:http';
import { config } from '../lib/config.ts';
import { clientIp } from '../lib/client-ip.ts';
import { db, type User } from '../lib/db.ts';
import { errorBody, type ErrorCode, type ErrorParams } from '../lib/errors.ts';
import * as svc from '../services/services.ts';
import { runningCommit } from '../system/releases.ts';
import * as groups from '../groups/groups.ts';
import {
  isBusy,
  componentsOf,
  projectForUser,
  publicUrl,
  localAddress,
  statusTone,
  PRIMARY_DOMAIN_TEXT,
} from '../supabase/projects.ts';
import { studioRunning } from '../supabase/studio.ts';
import * as nodes from '../servers/nodes.ts';
import * as sec from '../users/security.ts';
import { appForUser } from '../apps/apps.ts';

export type Env = { Variables: { user: User } };

export const SESSION_COOKIE = config.secureCookies ? '__Host-hangar_session' : 'hangar_session';

export const REMEMBER_COOKIE = config.secureCookies ? '__Host-hangar_device' : 'hangar_device';

// The client's address: X-Real-IP / X-Forwarded-For only from a proxy that
// sets them (client-ip.ts), else the socket's address.
const IP_TRUST = { proxyMode: config.proxyMode, trusted: config.trustedProxies };

export const ipOf = (c: Context) =>
  clientIp(
    (c.env as { incoming?: http.IncomingMessage } | undefined)?.incoming?.socket?.remoteAddress,
    (n) => c.req.header(n),
    IP_TRUST,
  );

// An error answer from a route or middleware (same shape as thrown errors).
export const fail = (c: Context, status: number, code: ErrorCode, params?: ErrorParams) =>
  c.json(errorBody(code, params), status as 400);

export const body = async (c: Context): Promise<Record<string, any>> => {
  try {
    const b = await c.req.json();
    return b && typeof b === 'object' ? b : {};
  } catch {
    return {};
  }
};

// Accounts that must use 2-step login can only set it up until they do.
export const needs2faSetup = (c: Context, user: User) =>
  sec.requires2fa(user) && !sec.hasSecondFactor(user.id) && !sec.isTrustedIp(ipOf(c));

export const fresh = (c: Context<Env>) => sec.requireFresh(c.get('user'), getCookie(c, SESSION_COOKIE), ipOf(c));

export const adminOnly = async (c: Context<Env>, next: () => Promise<void>) => {
  if (c.get('user').role !== 'admin') return fail(c, 403, 'ADMIN_REQUIRED');
  await next();
};

// ---- projects ----

export function projectView(
  p: ReturnType<typeof projectForUser> & { owner_email?: string | null },
  live?: { memBytes: number; services: Record<string, unknown> },
) {
  return {
    server: p.server_id ?? null,
    serverName: nodes.serverName(p.server_id),
    components: componentsOf(p),
    group: groups.groupRef(p),
    slug: p.slug,
    name: p.name,
    domain: p.domain,
    url: publicUrl(p),
    // Where its gateway listens on its server (proxy mode none: your proxy forwards here).
    localAddress: localAddress(p),
    status: p.status,
    statusMessage: p.status_message,
    statusTone: statusTone(p.status_message),
    primaryDomainChanged: !!p.status_message?.startsWith(PRIMARY_DOMAIN_TEXT),
    busy: isBusy(p.slug),
    ownerEmail: p.owner_email ?? null,
    createdAt: p.created_at,
    memBytes: live?.memBytes ?? null,
    containers: live ? Object.keys(live.services).length : 0,
    studio: studioRunning(p),
    cpus: p.cpus ?? null,
  };
}

// ---- app jobs: cron and workers ----
export const appOf = (c: Context<Env>) => appForUser(c.get('user'), c.req.param('slug') ?? '');

// Template and category of every service. Category "app" is a ready-made web
// app (Umami, Plausible, Uptime Kuma…: the panel lists it with the apps); any
// other category (database, queue, cache, storage…) is infrastructure the
// apps use, listed under Servisler.
export async function serviceKinds() {
  const tpls = await svc.templates().catch(() => [] as svc.Template[]);
  const rows = db.prepare('SELECT slug, template FROM services').all() as { slug: string; template: string }[];
  return new Map(
    rows.map((r) => [
      r.slug,
      { template: r.template, category: tpls.find((t) => t.id === r.template)?.category ?? 'app' },
    ]),
  );
}

/** Like the main server; while that is lost and cannot be asked, like this core. */
export const sameCommit = (commit: string | null | undefined, main: { commit?: string | null } | null) =>
  !!commit && commit === (main ? main.commit : runningCommit());
