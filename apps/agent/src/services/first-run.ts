// What some services need once, after their first start.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { tail } from '../lib/exec.ts';
import { AgentError } from '../supabase/projects.ts';
import { spawnLogged } from '../backups/backup.ts';
import { readEnv, serviceDir } from './common.ts';

export async function waitHttp(port: number, p: string, timeoutMs: number) {
  const until = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < until) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
      if (r.status < 500) return;
      last = `HTTP ${r.status}`;
    } catch (e) {
      last = (e as Error).message;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`web check ${p}: ${last}`);
}

// Umami starts with admin / umami. Replace that with the generated password
// before the address is published (the proxy is set up after this).
export async function umamiSetup(slug: string) {
  const env = await readEnv(slug);
  const base = `http://127.0.0.1:${env.get('HANGAR_PORT')}`;
  const pw = env.get('HANGAR_ADMIN_PASSWORD');
  if (!pw) throw new Error('no generated password');
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'umami' }),
  });
  if (!login.ok) throw new Error(`login with the default password: HTTP ${login.status}`);
  const { token } = (await login.json()) as { token: string };
  const change = await fetch(`${base}/api/me/password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ currentPassword: 'umami', newPassword: pw }),
  });
  if (!change.ok) throw new Error(`password change: HTTP ${change.status}`);
}

// WordPress' web installer makes whoever opens it first the admin, and bots
// look for those: the template blocks it (apache.conf), and Hangar runs
// WordPress' own install function in the container, with the generated
// password. Once per service (the marker file); an installed site is left as it is.
const WP_DONE = '.hangar-installed';

const WP_INSTALL = `<?php
define('WP_INSTALLING', true);
require '/var/www/html/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/upgrade.php';
$has_admin = fn() => (bool) get_users(array('role' => 'administrator', 'number' => 1));
// Installed without an admin: an earlier try was cut off half-way.
if (!is_blog_installed() || !$has_admin()) {
  $r = wp_install('WordPress', 'admin', getenv('HANGAR_SETUP_EMAIL'), true, '', getenv('HANGAR_SETUP_PASSWORD'));
  wp_set_password(getenv('HANGAR_SETUP_PASSWORD'), $r['user_id']);
  update_option('permalink_structure', '/%postname%/');
}
wp_cache_flush();
echo is_blog_installed() && $has_admin() ? 'hangar:installed' : 'hangar:missing';
`;

export async function wordpressSetup(slug: string) {
  const done = path.join(serviceDir(slug), WP_DONE);
  if (existsSync(done)) return;
  const env = await readEnv(slug);
  const pw = env.get('HANGAR_ADMIN_PASSWORD');
  if (!pw) throw new AgentError(500, 'WordPress setup: no generated password');
  // Passed by name: the values stay out of the process list.
  const vars = {
    ...process.env,
    HANGAR_SETUP_PASSWORD: pw,
    HANGAR_SETUP_EMAIL: env.get('HANGAR_ADMIN_EMAIL') || 'admin@example.com',
  };
  const p = spawnLogged(
    'docker',
    // prettier-ignore
    ['compose', 'exec', '-T', '-u', 'www-data', '-e', 'HANGAR_SETUP_PASSWORD', '-e', 'HANGAR_SETUP_EMAIL', 'wordpress', 'php'],
    { cwd: serviceDir(slug), env: vars },
  );
  let out = '';
  p.child.stdout!.on('data', (d) => (out += d));
  p.child.stdin!.end(WP_INSTALL);
  await p.done.catch((e) => {
    throw new AgentError(500, `WordPress setup failed: ${(e as Error).message}`);
  });
  if (!out.trim().endsWith('hangar:installed')) throw new AgentError(500, `WordPress setup failed: ${tail(out)}`);
  await fs.writeFile(done, '', { mode: 0o600 });
}
