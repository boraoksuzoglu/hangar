// Pairing two servers.

import { randomBytes } from 'node:crypto';
import { audit, db, kvSet, type User } from '../../lib/db.ts';
import { config } from '../../lib/config.ts';
import { HttpError } from '../../lib/errors.ts';
import { decrypt, encrypt } from '../../users/security.ts';
import * as nodes from '../nodes.ts';
import { serverIps } from '../../domains/dns.ts';
import { log } from '../../../../agent/src/lib/log.ts';
import { alone } from './protect.ts';
import {
  same,
  pairOf,
  label,
  online,
  DEFAULT_PORT,
  type Pair,
  type Server,
  nameOn,
  other,
  type Status,
  ask,
  working,
  LEASE_OK_MS,
  pairById,
  groupsOf,
  seen,
} from './model.ts';
import { overview } from './view.ts';
import { certsOn } from './addresses.ts';
import { toForget } from './follow.ts';

const HOST_RE = /^[A-Za-z0-9.:-]{1,253}$/;

// ---------------- pairing ----------------

/** Two servers from now on watch each other. */
export async function pair(
  user: User,
  input: { a?: unknown; b?: unknown; hostA?: unknown; hostB?: unknown; port?: unknown; bucket?: unknown },
) {
  return alone('pairing', () => pairNow(user, input));
}

async function pairNow(user: User, input: Parameters<typeof pair>[1]) {
  const [a, b] = [nodes.resolveServer(input.a), nodes.resolveServer(input.b)];
  if (same(a, b)) throw new HttpError(400, 'FAILOVER_SAME_SERVER');
  for (const s of [a, b]) {
    if (pairOf(s)) throw new HttpError(409, 'FAILOVER_ALREADY_PAIRED', { server: label(s) });
    if (!online(s)) throw new HttpError(503, 'SERVER_NOT_CONNECTED');
  }
  const port = Number(input.port ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new HttpError(400, 'FAILOVER_PORT_INVALID');
  const [hostA, hostB] = [await hostOf(a, input.hostA), await hostOf(b, input.hostB)];

  const bucket = ownBucket(input.bucket);

  await checkBucket([a, b], bucket);

  const p: Pair = {
    id: 0,
    tag: `p${randomBytes(5).toString('hex')}`,
    server_a: a,
    server_b: b,
    host_a: hostA,
    host_b: hostB,
    port,
    key_enc: encrypt(randomBytes(32).toString('base64')),
    bucket_enc: bucket ? encrypt(JSON.stringify(bucket)) : null,
  };
  const done: Server[] = []; // one that belongs to another pair keeps it
  try {
    for (const s of [a, b]) {
      await pairOn(p, s);
      done.push(s);
    }
    await linkUp(p);
  } catch (e) {
    await Promise.all(
      done.map((s) => nodes.agentOn(s, 'DELETE', '/failover', undefined, 60_000).catch(() => undefined)),
    );
    throw e;
  }
  db.prepare(
    'INSERT INTO failover_pairs (tag, server_a, server_b, host_a, host_b, port, key_enc, bucket_enc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(p.tag, a, b, hostA, hostB, port, p.key_enc, p.bucket_enc);
  audit(user.id, 'failover.pair', `${label(a)} + ${label(b)}`, `port ${port}`);
  return overview();
}

/** Both reach the same storage, and it can decide between them. */
async function checkBucket(servers: Server[], bucket: Record<string, string> | null) {
  const checks = await Promise.all(
    servers.map((s) =>
      nodes.agentOn<{ bucket: string }>(s, 'POST', '/failover/check', { bucket }, 60_000).catch((e: HttpError) => {
        if (e.status === 404) throw new HttpError(409, 'FAILOVER_SERVER_OUTDATED', { server: label(s) });
        throw e;
      }),
    ),
  );
  // An agent from before 0.8.4 does not know about it and checks the backup storage.
  const old = servers.find((_, i) => bucket && !checks[i].bucket.endsWith(`/${bucket.bucket}`));
  if (old !== undefined) throw new HttpError(409, 'FAILOVER_SERVER_OUTDATED', { server: label(old) });
  if (checks[0].bucket !== checks[1].bucket) throw new HttpError(409, 'FAILOVER_BUCKETS_DIFFER');
}

/** New access keys for a pair's own bucket; what is protected stays protected. */
export async function renewKeys(user: User, id: number, input: { accessKeyId?: unknown; secretAccessKey?: unknown }) {
  return alone('pairing', async () => {
    const p = pairById(id);
    if (!p) throw new HttpError(404, 'FAILOVER_PAIR_NOT_FOUND');
    if (!p.bucket_enc) throw new HttpError(409, 'FAILOVER_BUCKET_NOT_OWN');
    const { accessKeyId, secretAccessKey } = ownBucket(input) ?? {};
    if (!accessKeyId || !secretAccessKey) throw new HttpError(400, 'FAILOVER_BUCKET_INVALID');
    const servers = [p.server_a, p.server_b];
    for (const s of servers) if (!online(s)) throw new HttpError(503, 'SERVER_NOT_CONNECTED');
    const bucket = { ...(JSON.parse(decrypt(p.bucket_enc)) as object), accessKeyId, secretAccessKey };
    await checkBucket(servers, bucket as Record<string, string>);
    const bucket_enc = encrypt(JSON.stringify(bucket));
    db.prepare('UPDATE failover_pairs SET bucket_enc = ? WHERE id = ?').run(bucket_enc, id);
    for (const s of servers) await pairOn({ ...p, bucket_enc }, s);
    audit(user.id, 'failover.keys', `${label(p.server_a)} + ${label(p.server_b)}`);
    return overview();
  });
}

const BUCKET_FIELDS = ['bucket', 'endpoint', 'region', 'accessKeyId', 'secretAccessKey'] as const;

/** A bucket of its own for the records. The agents check it (failover/place.ts). */
function ownBucket(input: unknown): Record<string, string> | null {
  if (!input || typeof input !== 'object') return null;
  const given = input as Record<string, unknown>;
  return Object.fromEntries(
    BUCKET_FIELDS.map((k) => [k, typeof given[k] === 'string' ? given[k].trim() : '']).filter(([, v]) => v),
  );
}

/** The servers that can still be paired, and what the panel can say about them beforehand. */
export async function candidates() {
  const main = await serverIps();
  const target = await nodes
    .agentOn<{ bucket: string }>(null, 'GET', '/backup/target', undefined, 8_000)
    .catch(() => null);
  return {
    storage: target ? !!target.bucket : true, // unknown: the check when pairing decides
    servers: [
      {
        id: null,
        name: 'main',
        online: online(null),
        address: main.v4 ?? main.v6,
        arch: config.coreOn ? null : process.arch,
      },
      ...nodes.listServers().map((s) => ({
        id: s.id,
        name: s.name,
        online: s.online,
        address: s.info.ipv4 ?? s.info.ipv6 ?? null,
        arch: s.info.arch ?? null,
      })),
    ]
      .filter((s) => !pairOf(s.id))
      .map(({ id, ...s }) => ({ ...s, label: label(id) })),
  };
}

async function hostOf(s: Server, given: unknown): Promise<string> {
  const host = typeof given === 'string' ? given.trim() : '';
  if (host) {
    if (!HOST_RE.test(host)) throw new HttpError(400, 'FAILOVER_HOST_INVALID');
    return host;
  }
  const ips = s ? nodes.serverIps(s) : await serverIps();
  const found = ips.v4 ?? ips.v6;
  if (!found) throw new HttpError(400, 'FAILOVER_HOST_UNKNOWN', { server: label(s) });
  return found;
}

export const pairOn = (p: Pair, s: Server) =>
  nodes.agentOn(
    s,
    'PUT',
    '/failover',
    {
      me: nameOn(p, s),
      peer: nameOn(p, other(p, s)),
      key: decrypt(p.key_enc),
      bucket: p.bucket_enc ? JSON.parse(decrypt(p.bucket_enc)) : null,
      listen: { host: '::', port: p.port },
      to: { host: same(s, p.server_a) ? p.host_b : p.host_a, port: p.port },
    },
    120_000,
  );

/** Both have reached the storage and each other: otherwise nothing could be protected. */
async function linkUp(p: Pair) {
  let last: (Status | null)[] = [];
  for (let i = 0; i < 45; i++) {
    last = await Promise.all([ask(p.server_a), ask(p.server_b)]);
    if (last.every((s) => working(s) && (s!.guard!.health.promise ?? Infinity) < LEASE_OK_MS)) return;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  if (!last.every(working)) throw new HttpError(502, 'FAILOVER_GUARD_NOT_READY');
  throw new HttpError(502, 'FAILOVER_LINK_BLOCKED', { port: p.port });
}

export async function unpair(user: User, id: number) {
  const p = pairById(id);
  if (!p) throw new HttpError(404, 'FAILOVER_PAIR_NOT_FOUND');
  if (groupsOf(p).length) throw new HttpError(409, 'FAILOVER_PAIR_IN_USE', { count: groupsOf(p).length });
  // First here, or the clockwork would pair them again meanwhile. One that
  // cannot be reached now is told when it comes back (forgotten()).
  db.prepare('DELETE FROM failover_pairs WHERE id = ?').run(id);
  const have = certsOn();
  for (const s of [p.server_a, p.server_b]) delete have[String(s ?? 0)];
  kvSet('failover_certs', JSON.stringify(have));
  for (const s of [p.server_a, p.server_b]) {
    await nodes.agentOn(s, 'POST', '/failover/retire', {}, 60_000).catch(() => undefined);
    await nodes.agentOn(s, 'DELETE', '/failover', undefined, 60_000).catch((e: Error) => {
      toForget.add(s);
      log.warn('failover', `unpairing ${label(s)}: ${e.message}`);
    });
    seen.delete(String(s ?? 0));
  }
  audit(user.id, 'failover.unpair', `${label(p.server_a)} + ${label(p.server_b)}`);
}
