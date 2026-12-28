// Host metrics and where the memory goes. Read-only.
// /proc inside the agent container shows host-wide values (meminfo, stat,
// loadavg, uptime are not namespaced), and the Hangar folder is on the host
// disk, so statfs on it gives the disk usage.

import fs from 'node:fs/promises';
import os from 'node:os';
import { run } from '../lib/exec.ts';
import { HANGAR_HOME } from '../supabase/projects.ts';

type CpuSample = { idle: number; total: number };
let lastCpu: CpuSample | null = null;

async function cpuSample(): Promise<CpuSample> {
  const line = (await fs.readFile('/proc/stat', 'utf8')).split('\n')[0];
  const n = line.trim().split(/\s+/).slice(1).map(Number);
  const idle = n[3] + (n[4] ?? 0); // idle + iowait
  return { idle, total: n.reduce((a, b) => a + b, 0) };
}

async function cpuPercent(): Promise<number> {
  let prev = lastCpu;
  if (!prev) {
    prev = await cpuSample();
    await new Promise((r) => setTimeout(r, 500));
  }
  const cur = await cpuSample();
  lastCpu = cur;
  const dt = cur.total - prev.total;
  return dt > 0 ? Math.max(0, Math.min(100, (100 * (dt - (cur.idle - prev.idle))) / dt)) : 0;
}

export async function hostMetrics() {
  const mem: Record<string, number> = {};
  for (const l of (await fs.readFile('/proc/meminfo', 'utf8')).split('\n')) {
    const m = /^(\w+):\s+(\d+)/.exec(l);
    if (m) mem[m[1]] = Number(m[2]) * 1024;
  }
  const [l1, l5, l15] = (await fs.readFile('/proc/loadavg', 'utf8')).split(' ').map(Number);
  const uptime = Number((await fs.readFile('/proc/uptime', 'utf8')).split(' ')[0]);
  const st = await fs.statfs(HANGAR_HOME);
  return {
    cpuPercent: Math.round((await cpuPercent()) * 10) / 10,
    cpus: os.cpus().length,
    memTotal: mem.MemTotal,
    memUsed: mem.MemTotal - mem.MemAvailable,
    memAvailable: mem.MemAvailable,
    swapTotal: mem.SwapTotal ?? 0,
    swapUsed: (mem.SwapTotal ?? 0) - (mem.SwapFree ?? 0),
    load: [l1, l5, l15],
    uptimeSeconds: Math.round(uptime),
    diskTotal: st.blocks * st.bsize,
    diskUsed: (st.blocks - st.bfree) * st.bsize,
    diskFree: st.bavail * st.bsize,
  };
}

function parseSize(s: string): number {
  const m = /^([\d.]+)\s*([KMGT]?i?B)$/i.exec(s.trim());
  if (!m) return 0;
  const mult: Record<string, number> = {
    B: 1,
    KIB: 1024,
    MIB: 1024 ** 2,
    GIB: 1024 ** 3,
    TIB: 1024 ** 4,
    KB: 1e3,
    MB: 1e6,
    GB: 1e9,
    TB: 1e12,
  };
  return Math.round(parseFloat(m[1]) * (mult[m[2].toUpperCase()] ?? 1));
}

export type Group = {
  type: 'supabase' | 'app' | 'service' | 'vpn' | 'hangar' | 'other';
  name: string;
  memBytes: number;
  cpu: number;
  containers: number;
};

// Every running container on the host, grouped: Supabase projects, apps,
// Hangar itself, and everything else (other systems on the server, by
// compose project or container name).
export async function containerGroups(): Promise<Group[]> {
  const ps = await run(
    'docker',
    [
      'ps',
      '--format',
      '{{.ID}}\t{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "hangar.app"}}\t{{.Label "hangar.service"}}\t{{.Label "hangar.vpn"}}',
    ],
    { timeoutMs: 30_000 },
  );
  const meta = new Map<string, { type: Group['type']; name: string }>();
  for (const line of ps.stdout.split('\n')) {
    const [id, name, project, app, service, vpn] = line.split('\t');
    if (!id) continue;
    let g: { type: Group['type']; name: string };
    if (app) g = { type: 'app', name: app };
    else if (service) g = { type: 'service', name: service };
    else if (vpn) g = { type: 'vpn', name: 'WireGuard' };
    else if (project === 'hangar' || name.startsWith('buildx_buildkit_hangar')) g = { type: 'hangar', name: 'Hangar' };
    else if (project?.startsWith('hangar-')) g = { type: 'supabase', name: project.slice(7) };
    else g = { type: 'other', name: project || name };
    meta.set(id.slice(0, 12), g);
  }
  if (!meta.size) return [];
  const st = await run(
    'docker',
    ['stats', '--no-stream', '--format', '{{.ID}}\t{{.MemUsage}}\t{{.CPUPerc}}', ...meta.keys()],
    { timeoutMs: 60_000 },
  );
  const groups = new Map<string, Group>();
  for (const line of st.stdout.split('\n')) {
    const [id, mem, cpu] = line.split('\t');
    const g = id && meta.get(id.slice(0, 12));
    if (!g) continue;
    const key = `${g.type}:${g.name}`;
    const cur = groups.get(key) ?? { ...g, memBytes: 0, cpu: 0, containers: 0 };
    cur.memBytes += parseSize(mem.split('/')[0]);
    cur.cpu += parseFloat(cpu) || 0;
    cur.containers += 1;
    groups.set(key, cur);
  }
  return [...groups.values()].sort((a, b) => b.memBytes - a.memBytes);
}

export async function systemOverview() {
  const [host, groups] = await Promise.all([hostMetrics(), containerGroups()]);
  return { host, groups, at: new Date().toISOString() };
}

// State of every Hangar-managed container (Supabase projects and apps), for
// the core's watcher.
export async function managedContainers() {
  const r = await run(
    'docker',
    [
      'ps',
      '-a',
      '--format',
      '{{.Names}}\t{{.State}}\t{{.Status}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.service"}}\t{{.Label "hangar.app"}}\t{{.Label "hangar.service"}}',
    ],
    { timeoutMs: 30_000 },
  );
  const out: {
    name: string;
    state: string;
    health: string;
    project: string | null;
    service: string | null;
    app: string | null;
    svc: string | null;
  }[] = [];
  for (const line of r.stdout.split('\n')) {
    const [name, state, status, project, service, app, svc] = line.split('\t');
    if (!name) continue;
    const isProject = !svc && project?.startsWith('hangar-') && project !== 'hangar';
    if (!isProject && !app && !svc) continue;
    const health = /\(unhealthy\)/.test(status)
      ? 'unhealthy'
      : /\(healthy\)/.test(status)
        ? 'healthy'
        : /\(health: starting\)/.test(status)
          ? 'starting'
          : '';
    out.push({
      name,
      state,
      health,
      project: isProject ? project.slice(7) : null,
      service: service || null,
      app: app || null,
      svc: svc || null,
    });
  }
  return out;
}
