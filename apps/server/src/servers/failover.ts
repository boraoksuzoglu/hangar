// Failover (optional): two servers watch each other, and what is protected
// starts on the other one when its own is lost. The decision and the switch
// itself are the guards' work (apps/agent/src/failover/guard.ts): they need
// neither this panel nor each other to be there. The core
//   - pairs two servers and tells them what is protected,
//   - keeps the copy on the standby server ready (same version, same ports),
//     its certificates and its proxy sites; a database there is filled and
//     followed by the guards,
//   - follows: when a group moved, the registry says where it is,
//   - starts the way back (by hand, or at night if the admin wants that).

import { type App } from '../apps/apps.ts';
import { groupOfApp, inGuard, ask } from './failover/model.ts';
export { DEFAULT_PORT, pairOf, type Protectable, panel, groupOfApp } from './failover/model.ts';
export { notProtected, projectNotProtected, protectedDomains, addStandbySites } from './failover/addresses.ts';
export { candidates, pair, renewKeys, unpair } from './failover/pairs.ts';
export { protect, unprotect } from './failover/protect.ts';
export { follow, switchOver, mayReturn, wayBack, startFailover } from './failover/follow.ts';
export { overview, failoverCard, failoverView } from './failover/view.ts';

/** Before a deploy: whether the app may run on the server the registry names. */
export async function mayDeploy(a: App): Promise<boolean> {
  const g = groupOfApp(a.slug);
  return !g || inGuard(await ask(a.server_id), g)?.mayRun === true;
}
