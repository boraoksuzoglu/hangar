// Which device used which database (or other address) of a VPN, and when.
// The server's agent says who used what in the last minutes; here that
// becomes a record. Never what was asked, and never a website: only addresses
// in the VPN are counted (agent vpn/rules.ts).

import { db } from '../lib/db.ts';

export type Use = { device: string; address: string; port: number; ago: number };
type Kind = 'project' | 'service' | 'container' | 'server';
type Row = {
  id: number;
  device: string;
  kind: Kind;
  name: string;
  port: number | null;
  started_at: number;
  last_at: number;
};

/** Quiet for longer: the next time is a use of its own. */
const GAP_S = 15 * 60;
const KEEP_S = 90 * 86_400;
/** Used within this time: it is being used. */
const NOW_S = 180;
const SHOWN = 200;

/** Names as the panel shows them, from the registry. */
export function databaseNames() {
  const list = <T>(sql: string) => db.prepare(sql).all() as T[];
  const projects = new Map(
    list<{ slug: string; name: string }>('SELECT slug, name FROM projects').map((p) => [p.slug, p.name]),
  );
  const services = new Map(
    list<{ slug: string; name: string; template: string }>('SELECT slug, name, template FROM services').map((s) => [
      s.slug,
      s,
    ]),
  );
  return {
    title: (t: { kind: Kind; name: string }) =>
      (t.kind === 'project' ? projects.get(t.name) : t.kind === 'service' ? services.get(t.name)?.name : null) ??
      t.name,
    template: (t: { kind: Kind; name: string }) =>
      t.kind === 'project' ? 'supabase' : t.kind === 'service' ? (services.get(t.name)?.template ?? null) : null,
  };
}

export function recordUses(vpn: number, uses: Use[]) {
  const now = Math.floor(Date.now() / 1000);
  for (const u of uses) {
    const at = now - Math.round(u.ago);
    // An address can be a newer device's: what was before it is not its own.
    const d = db
      .prepare(
        `SELECT id, name FROM vpn_devices WHERE vpn_id = ? AND address = ? AND CAST(strftime('%s', created_at) AS INTEGER) <= ?`,
      )
      .get(vpn, u.device, at) as { id: number; name: string } | undefined;
    const t = db
      .prepare('SELECT kind, name, port FROM vpn_targets WHERE vpn_id = ? AND address = ? AND vpn_port = ?')
      .get(vpn, u.address, u.port) as { kind: Kind; name: string; port: number | null } | undefined;
    if (!d || !t) continue;
    const last = db
      .prepare(
        `SELECT id, last_at FROM vpn_uses WHERE vpn_id = ? AND device_id = ? AND kind = ? AND name = ? AND port IS ?
         ORDER BY last_at DESC LIMIT 1`,
      )
      .get(vpn, d.id, t.kind, t.name, t.port) as { id: number; last_at: number } | undefined;
    if (last && at - last.last_at <= GAP_S)
      db.prepare('UPDATE vpn_uses SET last_at = max(last_at, ?), device = ? WHERE id = ?').run(at, d.name, last.id);
    else
      db.prepare(
        'INSERT INTO vpn_uses (vpn_id, device_id, device, kind, name, port, started_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(vpn, d.id, d.name, t.kind, t.name, t.port, at, at);
  }
  db.prepare('DELETE FROM vpn_uses WHERE vpn_id = ? AND last_at < ?').run(vpn, now - KEEP_S);
}

/** The newest first. */
export function listUses(vpn: number) {
  const names = databaseNames();
  const now = Date.now() / 1000;
  return (
    db
      .prepare(
        `SELECT u.id, coalesce(d.name, u.device) device, u.kind, u.name, u.port, u.started_at, u.last_at
         FROM vpn_uses u LEFT JOIN vpn_devices d ON d.id = u.device_id
         WHERE u.vpn_id = ? ORDER BY u.last_at DESC, u.id DESC LIMIT ?`,
      )
      .all(vpn, SHOWN) as Row[]
  ).map((u) => ({
    id: u.id,
    device: u.device,
    kind: u.kind,
    title: names.title(u),
    port: u.port,
    from: new Date(u.started_at * 1000).toISOString(),
    to: new Date(u.last_at * 1000).toISOString(),
    now: now - u.last_at < NOW_S,
  }));
}
