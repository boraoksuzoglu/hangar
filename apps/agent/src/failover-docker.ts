// The few Docker calls the guard makes, straight to its API on the unix
// socket: every second, in milliseconds, with short time limits and without
// starting a process (a machine short of memory may not be able to).

import fs from 'node:fs';
import http from 'node:http';

export type Box = {
  name: string;
  running: boolean;
  /** The app it belongs to: its containers, workers and running jobs. */
  app: string;
};

const SOCKET = '/var/run/docker.sock';

export function dockerApi(socketPath = SOCKET) {
  const call = (method: string, path: string, timeoutMs: number) =>
    new Promise<unknown>((resolve, reject) => {
      const req = http.request({ socketPath, method, path, agent: false }, async (res) => {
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
      req.end();
    });
  const at = (name: string) => `/containers/${encodeURIComponent(name)}`;
  return {
    /** Every container of the given apps, running or not. */
    async list(apps: string[]): Promise<Box[]> {
      if (!apps.length) return [];
      const boxes: Box[] = [];
      for (const label of ['hangar.app', 'hangar.appjob']) {
        const filters = encodeURIComponent(JSON.stringify({ label: [label] }));
        const all = (await call('GET', `/containers/json?all=1&filters=${filters}`, 5_000)) as {
          Names: string[];
          State: string;
          Labels: Record<string, string>;
        }[];
        for (const c of all)
          if (apps.includes(c.Labels[label]))
            boxes.push({
              name: c.Names[0].replace(/^\//, ''),
              // Paused and restarting ones count: they can go on at any moment.
              running: !['created', 'exited', 'dead'].includes(c.State),
              app: c.Labels[label],
            });
      }
      return boxes;
    },
    start: (name: string) => call('POST', `${at(name)}/start`, 60_000),
    stop: (name: string, graceS: number) => call('POST', `${at(name)}/stop?t=${graceS}`, (graceS + 10) * 1000),
    kill: (name: string) => call('POST', `${at(name)}/kill`, 5_000),
    async pid(name: string): Promise<number> {
      const c = (await call('GET', `${at(name)}/json`, 5_000)) as { State: { Pid: number } };
      return c.State.Pid;
    },
  };
}
export type Docker = ReturnType<typeof dockerApi>;

/** Something that tells a process from another one that got its number later. */
export function processStart(pid: number): string | null {
  try {
    // Field 22; the name in brackets before it may contain anything.
    return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop()!.split(' ')[19];
  } catch {
    return null;
  }
}
