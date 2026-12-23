// The few Docker calls the guard makes, straight to its API on the unix
// socket: every second, in milliseconds, with short time limits and without
// starting a process (a machine short of memory may not be able to).

import fs from 'node:fs';
import http from 'node:http';

export type Box = {
  name: string;
  running: boolean;
  /** The app it belongs to: its containers, workers and running jobs. */
  app: string; // empty: a container asked for by name
};

const SOCKET = '/var/run/docker.sock';

type Container = { Names: string[]; State: string; Labels: Record<string, string> };
const nameOf = (c: Container) => c.Names[0].replace(/^\//, '');
// Paused and restarting ones count: they can go on at any moment.
// Containers of a Supabase project or a service, as an app of this name
// (failover/projects.ts, failover/services.ts).
const COMPOSED: [project: string, app: string][] = [
  ['hangar-', 'sb.'],
  ['hangar_svc_', 'svc.'],
];
const COMPOSE = 'com.docker.compose.';
/** The panel itself (failover/panel.ts): one container, known by its name. */
export const PANEL = 'hg.core';
export const PANEL_BOX = 'hangar-core-1';
const runs = (c: Container) => !['created', 'exited', 'dead'].includes(c.State);

export function dockerApi(socketPath = SOCKET) {
  const call = (method: string, path: string, timeoutMs: number, body?: unknown) =>
    new Promise<unknown>((resolve, reject) => {
      const headers = body === undefined ? {} : { 'content-type': 'application/json' };
      const req = http.request({ socketPath, method, path, headers, agent: false }, async (res) => {
        try {
          let raw = '';
          for await (const c of res) raw += c;
          // 304: it is already started or stopped.
          if ((res.statusCode ?? 500) >= 400) {
            let message = raw;
            try {
              message = (JSON.parse(raw) as { message: string }).message;
            } catch {}
            return reject(Object.assign(new Error(message.trim().slice(0, 500)), { status: res.statusCode }));
          }
          resolve(raw ? JSON.parse(raw) : null);
        } catch (e) {
          reject(e as Error);
        } finally {
          clearTimeout(timer);
        }
      });
      const timer = setTimeout(() => req.destroy(new Error('Docker did not answer')), timeoutMs);
      req.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  const at = (name: string) => `/containers/${encodeURIComponent(name)}`;
  return {
    /** Every container of the given apps, running or not, and those with the given names. */
    async list(apps: string[], names: string[] = []): Promise<Box[]> {
      const boxes: Box[] = [];
      if (names.length) {
        const filters = encodeURIComponent(JSON.stringify({ name: names }));
        const all = (await call('GET', `/containers/json?all=1&filters=${filters}`, 5_000)) as Container[];
        // Docker's filter also finds names that only contain it.
        for (const c of all) if (names.includes(nameOf(c))) boxes.push({ name: nameOf(c), running: runs(c), app: '' });
      }
      if (apps.includes(PANEL)) {
        const [box] = await this.list([], [PANEL_BOX]);
        if (box) boxes.push({ ...box, app: PANEL });
        apps = apps.filter((a) => a !== PANEL);
      }
      if (!apps.length) return boxes;
      const labels = ['hangar.app', 'hangar.appjob'];
      if (apps.some((a) => COMPOSED.some(([, app]) => a.startsWith(app)))) labels.push(`${COMPOSE}project`);
      for (const label of labels) {
        const filters = encodeURIComponent(JSON.stringify({ label: [label] }));
        const all = (await call('GET', `/containers/json?all=1&filters=${filters}`, 5_000)) as Container[];
        for (const c of all) {
          let app = c.Labels[label];
          if (label === `${COMPOSE}project`) {
            // Its database is not one of them: a copy of it runs all the time.
            const of = COMPOSED.find(([project]) => app.startsWith(project));
            if (!of || c.Labels[`${COMPOSE}service`] === 'db') continue;
            app = of[1] + app.slice(of[0].length);
          }
          if (apps.includes(app)) boxes.push({ name: nameOf(c), running: runs(c), app });
        }
      }
      return boxes;
    },
    call,
    start: (name: string) => call('POST', `${at(name)}/start`, 60_000),
    stop: (name: string, graceS: number) => call('POST', `${at(name)}/stop?t=${graceS}`, (graceS + 10) * 1000),
    kill: (name: string) => call('POST', `${at(name)}/kill`, 5_000),
    async pid(name: string): Promise<number> {
      const c = (await call('GET', `${at(name)}/json`, 5_000)) as { State: { Pid: number } };
      return c.State.Pid;
    },
    /** Its address on the first of its networks that has one. */
    async ip(name: string): Promise<string | null> {
      const c = (await call('GET', `${at(name)}/json`, 5_000)) as {
        NetworkSettings: { Networks: Record<string, { IPAddress: string }> };
      };
      return Object.values(c.NetworkSettings.Networks).find((n) => n.IPAddress)?.IPAddress ?? null;
    },
  };
}
export type DockerApi = ReturnType<typeof dockerApi>;
/** What the guard uses of it. */
export type Docker = Omit<DockerApi, 'call'>;

/** Something that tells a process from another one that got its number later. */
export function processStart(pid: number): string | null {
  try {
    // Field 22; the name in brackets before it may contain anything.
    return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop()!.split(' ')[19];
  } catch {
    return null;
  }
}
