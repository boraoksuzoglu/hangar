// Version of the core's registry (apps/server/src/lib/db.ts: one step per
// migration). Here because the agent and the guard have to know which
// registry the core of their image can open (failover/panel.ts).
export const REGISTRY_SCHEMA = 39;
