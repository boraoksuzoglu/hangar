// "Is this a new login?": every browser gets a random device id (cookie);
// a login from a device or a network (IPv4 /24, IPv6 /48) not seen in the
// last 180 days sends a notification. A user's very first login only
// records them.

import { createHash, randomBytes } from 'node:crypto';
import { getCookie, setCookie } from 'hono/cookie';
import type { Context } from 'hono';
import { audit, db } from './db.ts';
import { config } from './config.ts';
import { notify } from './notify.ts';

// Not the "remember this device" cookie (that one skips 2-step login).
const COOKIE = config.secureCookies ? '__Host-hangar_seen' : 'hangar_seen';
const KEEP_DAYS = 180;
const hash = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 32);

export function netOf(ip: string) {
  if (ip.includes(':')) return ip.split(':').slice(0, 3).join(':') + '::/48';
  const p = ip.split('.');
  return p.length === 4 ? `${p[0]}.${p[1]}.${p[2]}.0/24` : ip;
}

export function describeAgent(ua: string) {
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : 'bilinmeyen tarayıcı';
  const os = /iPhone|iPad/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac OS X|Macintosh/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Linux/.test(ua)
            ? 'Linux'
            : 'bilinmeyen sistem';
  return `${browser} / ${os}`;
}

export function onLogin(c: Context, user: { id: number; email: string }, ip: string) {
  let device = getCookie(c, COOKIE) ?? '';
  if (!/^[a-f0-9]{48}$/.test(device)) {
    device = randomBytes(24).toString('hex');
  }
  setCookie(c, COOKIE, device, {
    path: '/',
    secure: config.secureCookies,
    httpOnly: true,
    sameSite: 'Lax',
    maxAge: 400 * 86400,
  });

  const since = `-${KEEP_DAYS} days`;
  const known = (kind: string, value: string) =>
    !!db
      .prepare(
        `SELECT 1 FROM known_logins WHERE user_id = ? AND kind = ? AND value = ? AND last_seen >= datetime('now', ?)`,
      )
      .get(user.id, kind, value, since);
  const first = !db.prepare('SELECT 1 FROM known_logins WHERE user_id = ?').get(user.id);
  const net = netOf(ip);
  const newDevice = !known('device', hash(device));
  const newNet = ip !== 'local' && !known('net', net);
  const save = db.prepare(
    `INSERT INTO known_logins (user_id, kind, value) VALUES (?, ?, ?) ON CONFLICT (user_id, kind, value) DO UPDATE SET last_seen = datetime('now')`,
  );
  save.run(user.id, 'device', hash(device));
  if (ip !== 'local') save.run(user.id, 'net', net);
  db.prepare(`DELETE FROM known_logins WHERE last_seen < datetime('now', ?)`).run(`-${KEEP_DAYS * 2} days`);

  if (first || (!newDevice && !newNet)) return;
  const agent = describeAgent(c.req.header('user-agent') ?? '');
  const what = newDevice && newNet ? 'yeni bir cihazdan ve ağdan' : newDevice ? 'yeni bir cihazdan' : 'yeni bir ağdan';
  audit(user.id, 'login.new', user.email, `${agent} · ${ip}`);
  notify(
    'login_new',
    {
      title: `${user.email} panele ${what} giriş yaptı`,
      text: 'Sen değilsen: panel → Hesabım → “Bütün cihazları unut ve diğer oturumları kapat”, sonra şifreni değiştir.',
      severity: 'warn',
      icon: '🔑',
      link: config.panelUrl,
      fields: [
        { name: 'Cihaz', value: agent },
        { name: 'IP', value: ip },
      ],
    },
    { key: `login:${user.id}:${hash(device)}:${net}`, everyMs: 0 },
  );
}
