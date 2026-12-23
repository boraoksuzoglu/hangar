// Moving an app, a service or a Supabase project to another server.
//
// - App: its env (and, for upload apps, its source) is copied to the target,
//   it is built and started there, then the domain follows (proxy + DNS).
//   The old container keeps serving until the new one is live and the proxy
//   took the address; then it stops. If the build fails the app stays where
//   it was. An app with data in persistent folders stops first: a fresh
//   backup of them is restored on the target before it is built there (as a
//   service, this needs the backup's private key); if anything fails it
//   starts again where it was.
// - Service / Supabase project: writes stop first, then a fresh backup on the
//   old server is restored on the target (the backup is encrypted; restoring
//   needs the backup's private key, which Hangar never keeps), then the
//   address follows. So that nothing written after the backup is lost, a
//   project stops completely (its database runs alone for the backup); a
//   service's apps and its own web front (Umami…) stop before its backup and
//   the rest of it right after. A service open to the internet is refused
//   (clients outside Hangar cannot be stopped). Apps that use a moved service
//   move with it (they must share a server); the move is refused up front if
//   one of them could not follow. A project's restore is accepted strictly
//   (agent backup.ts `strict`: every counted row, its own rules on Auth,
//   Storage and Vault tables, Vault's secrets readable).
//
// A move never removes the original. It is marked with the move's id (agent
// receipts.ts) before anything stops, and stays on the old server, stopped,
// until an admin removes it (removeKept) once nothing depends on it any
// more, or starts it again (startOriginal) if the move turned out wrong.
//
// Every move is journalled (move-journal.ts): after a restart of the core a
// half-done move is reported with what to do; while a move runs, the journal
// fences the resource for every other operation (projects.ts, services.ts,
// apps.ts); and a copy a move left on a server is the only kind of existing
// copy a later move may remove (its own unfinished one, by its receipt).

export { moveApp } from './move/app.ts';
export { copySource, changedSecrets, moveService } from './move/service.ts';
export { settleMoves, type KeptView, keptCopies, type KeptTarget, removeKept, startOriginal } from './move/kept.ts';
export { moveProject } from './move/project.ts';
