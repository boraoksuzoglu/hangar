// Which GitHub repositories an app may use.

import { db, type User } from '../lib/db.ts';
import { type App } from './app.ts';

/**
 * GitHub repos a member may use through the GitHub App (its installation
 * token): only those their own apps already use with it. The App can read
 * every repo of its installations, so anything else would let a member
 * build (and read) a private repo they have no access to on GitHub. Public
 * repos need no App: they are cloned without a token. Admins: every repo.
 * Lower-case names.
 */
export function memberRepos(user: Pick<User, 'id'>): Set<string> {
  const rows = db
    .prepare(
      `SELECT DISTINCT lower(github_repo) AS r FROM apps WHERE owner_id = ? AND github_repo IS NOT NULL AND github_repo != '' AND github_installation_id IS NOT NULL`,
    )
    .all(user.id) as { r: string }[];
  return new Set(rows.map((x) => x.r));
}

/** Whether an app of this owner may get the GitHub App's token for this repo. */
export function mayUseInstallation(ownerId: number | null, fullName: string) {
  if (ownerId === null) return false;
  const role = (db.prepare('SELECT role FROM users WHERE id = ?').get(ownerId) as { role: string } | undefined)?.role;
  return role === 'admin' || memberRepos({ id: ownerId }).has(fullName.toLowerCase());
}

export const installationForUser = (user: User, fullName: string) =>
  user.role === 'admin' || memberRepos(user).has(fullName.toLowerCase())
    ? githubInstallationFor(fullName)
    : Promise.resolve(null);

// Filled in by the GitHub integration (7.2).
let githubInstallationFor: (fullName: string) => Promise<number | null> = async () => null;

export function setGithubInstallationResolver(fn: (fullName: string) => Promise<number | null>) {
  githubInstallationFor = fn;
}

export let githubTokenFor: (a: App) => Promise<string | null> = async () => null;

export function setGithubTokenProvider(fn: (a: App) => Promise<string | null>) {
  githubTokenFor = fn;
}
