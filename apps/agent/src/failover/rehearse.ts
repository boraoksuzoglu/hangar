// Could a copy that stands by really be started? Every container of it is
// tried once as a twin of its own: the same image, command, settings and
// files, but without a network (it reaches no database, no other service and
// no visitor) and with every folder read-only. A few seconds later it is
// removed again.
//
// Most apps give up without their database, so how a twin ends says little;
// that it cannot be started at all (a damaged image, one for another
// processor, a file that is missing) says everything.

import { existsSync } from 'node:fs';
import path from 'node:path';
import { SITES } from '../apps/static-sites.ts';
import { AgentError } from '../supabase/projects.ts';
import { dockerApi, PANEL, type DockerApi } from './docker.ts';
import { store } from './local.ts';

type Inspected = {
  Image: string;
  Config: Record<string, unknown> & { Labels?: Record<string, string> | null };
  HostConfig: Record<string, unknown>;
  Mounts: { Type: string; Source: string; Name?: string; Destination: string }[];
};
type State = { Running: boolean; ExitCode: number; Error: string };

const LABEL = 'hangar.rehearsal';
const WATCH_MS = 5_000;
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/** What the twin is made of: nothing of the original's names, labels, ports, networks or restart rule. */
export function twinOf(c: Inspected) {
  const pick = (from: Record<string, unknown>, keys: string[]) =>
    Object.fromEntries(keys.filter((k) => from[k] !== undefined && from[k] !== null).map((k) => [k, from[k]]));
  return {
    Image: c.Image,
    ...pick(c.Config, ['Env', 'Cmd', 'Entrypoint', 'User', 'WorkingDir', 'Tty']),
    // Those of the image come on top: with one that says it is a container of Hangar it would be taken for that.
    Labels: { ...Object.fromEntries(Object.keys(c.Config.Labels ?? {}).map((l) => [l, ''])), [LABEL]: '1' },
    HostConfig: {
      ...pick(c.HostConfig, [
        'Memory',
        'MemorySwap',
        'NanoCpus',
        'PidsLimit',
        'ShmSize',
        'Tmpfs',
        'Ulimits',
        'Init',
        'LogConfig',
      ]),
      ...pick(c.HostConfig, ['CapAdd', 'CapDrop', 'SecurityOpt', 'ReadonlyRootfs']),
      NetworkMode: 'none',
      RestartPolicy: { Name: 'no' },
      Binds: c.Mounts.filter((m) => m.Type === 'bind' || m.Type === 'volume').map(
        (m) => `${m.Type === 'volume' ? m.Name : m.Source}:${m.Destination}:ro`,
      ),
    },
  };
}

const remove = (docker: DockerApi, id: string) => docker.call('DELETE', `/containers/${id}?force=1&v=1`, 30_000);

/** What an agent that was stopped in the middle left behind. */
export async function dropTwins(docker = dockerApi()) {
  const filters = encodeURIComponent(JSON.stringify({ label: [LABEL] }));
  for (const c of (await docker.call('GET', `/containers/json?all=1&filters=${filters}`, 10_000)) as { Id: string }[])
    await remove(docker, c.Id).catch(() => {});
}

/** Why one of these containers could not be started; null: all could. */
export async function rehearse(docker: DockerApi, names: string[], watchMs = WATCH_MS): Promise<string | null> {
  await dropTwins(docker);
  for (const name of names) {
    const c = (await docker.call('GET', `/containers/${encodeURIComponent(name)}/json`, 10_000)) as Inspected;
    const { Id } = (await docker.call('POST', '/containers/create', 30_000, twinOf(c))) as { Id: string };
    try {
      await docker.call('POST', `/containers/${Id}/start`, 60_000);
      for (const until = Date.now() + watchMs; Date.now() < until; await sleep(200)) {
        const { State: s } = (await docker.call('GET', `/containers/${Id}/json`, 10_000)) as { State: State };
        if (s.Running) continue;
        // 126, 127: its command cannot be run, or is not there.
        if (s.ExitCode === 126 || s.ExitCode === 127) return `${name}: ${s.Error || `exit code ${s.ExitCode}`}`;
        break;
      }
    } catch (e) {
      return `${name}: ${(e as Error).message}`;
    } finally {
      await remove(docker, Id).catch(() => {});
    }
  }
  return null;
}

/** The core asks for it, on the server that stands by. */
export async function rehearseCopies(input: { apps?: unknown }) {
  const slugs = Array.isArray(input.apps) ? input.apps.map(String) : [];
  const docker = dockerApi();
  for (const slug of slugs) {
    // Never beside what runs: this server may have taken over a moment ago.
    if ((await docker.list(slugs)).some((b) => b.running))
      throw new AgentError(409, 'it runs on this server', 'FAILOVER_RUNS_HERE');
    const d = store.desired(slug);
    // The panel's copy is the image this agent runs from.
    if (!d || slug === PANEL) continue;
    const names = [d.container, ...d.workers].filter((n) => n !== null);
    if (!d.container && !names.length && !existsSync(path.join(SITES, slug, String(d.deploy))))
      return { error: `${slug}: its files are missing` };
    const error = await rehearse(docker, names);
    if (error) return { error };
  }
  return { error: null };
}
