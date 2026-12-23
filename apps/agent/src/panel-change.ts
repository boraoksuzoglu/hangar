// `node apps/agent/src/panel-change.ts begin|end`, inside the agent container:
// ./hangar asks this around everything that replaces the panel's container
// while failover protects it. The guard starts and stops it then, and has to
// keep its hands off meanwhile.
//
// begin prints "here" when the panel may run on this server, "away" when the
// other one runs it. Exit code 1: the guard does not answer.

import { agentConfig } from './lib/config.ts';
import { run } from './lib/exec.ts';
import { PANEL } from './failover/docker.ts';
import { guardCall } from './failover/local.ts';
import { hangarImage } from './system/maintenance.ts';

const WAIT_MS = 90_000;
const PAUSE_MS = 5 * 60_000;
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/** The guard of this version: after an update the agent replaces the old one. */
async function current() {
  const id = async (...args: string[]) => (await run('docker', args, { timeoutMs: 20_000 })).stdout.trim();
  const own = await id('image', 'inspect', '-f', '{{.Id}}', await hangarImage());
  return own !== '' && own === (await id('inspect', '-f', '{{.Image}}', 'hangar-guard'));
}

async function begin() {
  let why = 'the guard is not running';
  for (const until = Date.now() + WAIT_MS; Date.now() < until; await sleep(1_000)) {
    try {
      if (!(await current())) continue;
      const r = await guardCall<{ protected: boolean; allowed: boolean }>('POST', '/pause', {
        app: PANEL,
        ms: PAUSE_MS,
      });
      return r.allowed || !r.protected ? 'here' : 'away';
    } catch (e) {
      why = (e as Error).message;
    }
  }
  throw new Error(why);
}

agentConfig();
try {
  if (process.argv[2] === 'begin') console.log(await begin());
  else await guardCall('POST', '/pause', { app: PANEL, ms: 0 });
} catch (e) {
  console.error(`failover: ${(e as Error).message}`);
  process.exit(1);
}
