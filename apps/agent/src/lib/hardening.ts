import { agentConfig } from './config.ts';
// Extra limits for containers that run users' own code (apps, workers, cron
// jobs). Docker's default set of Linux capabilities includes a few that web
// apps never need but an attacker could use (raw sockets for ARP spoofing or
// packet sniffing on the bridge, creating device nodes, changing file
// capabilities, chroot tricks). They are dropped; the rest (chown, setuid/
// setgid, binding low ports…) stay so images that start as root and switch to
// their own user keep working. The default seccomp profile stays on, and
// no-new-privileges is set by the callers.
//
// HANGAR_APP_CAP_DROP overrides the list (comma-separated capability names),
// or "none" to drop nothing extra.

const DEFAULT_DROP = ['NET_RAW', 'MKNOD', 'AUDIT_WRITE', 'SETFCAP', 'SETPCAP', 'SYS_CHROOT'];

export function capDropList(env: string | undefined = agentConfig().appCapDrop): string[] {
  if (env === undefined || env.trim() === '') return DEFAULT_DROP;
  if (env.trim().toLowerCase() === 'none') return [];
  return env
    .split(',')
    .map((c) => c.trim().toUpperCase().replace(/^CAP_/, ''))
    .filter((c) => /^[A-Z_]{2,32}$/.test(c));
}

export function hardeningArgs(env?: string): string[] {
  return capDropList(env).flatMap((c) => ['--cap-drop', c]);
}
