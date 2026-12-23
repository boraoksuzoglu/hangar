// An app in the registry, and who may see it.

export type App = {
  id: number;
  slug: string;
  name: string;
  owner_id: number | null;
  repo_url: string;
  branch: string;
  root_dir: string;
  output_dir: string;
  build_type: 'auto' | 'dockerfile' | 'node' | 'php' | 'static';
  container_port: number | null;
  memory: string;
  health_path: string;
  domain: string | null;
  port_a: number;
  port_b: number;
  active_port: number | null;
  live_deployment_id: number | null;
  status: string;
  supabase_project: string | null;
  supabase_secret: number;
  auto_deploy: number;
  github_installation_id: number | null;
  github_repo: string | null;
  services: string; // JSON array of linked service slugs
  created_at: string;
  server_id: number | null;
  clean_urls: number;
  spa: 'auto' | 'on' | 'off';
  watch_paths: string; // JSON array of path prefixes (apps/watch-paths.ts)
  proxy_timeout_s: number | null; // own domain; null = the proxy's default
  deploy_strategy: 'overlap' | 'single'; // single: the old version stops before the new one starts
  files_live_hash: string | null; // secret files the live version was started with (secret-files.ts)
  // 1: host names no other site serves on its server go to this app (at most one per server).
  catch_all: number;
  // Push deploys wait for the commit's GitHub checks (apps/checks.ts).
  deploy_after_checks: number;
  required_checks: string; // JSON array of check names; [] = all
  cpus: number | null; // CPU limit (cores) of its containers, workers and cron jobs; null = none
  folders: string; // JSON array of persistent paths (apps/folders.ts)
  folders_hold: number; // 1: their data did not come back from a disaster yet
  release_command: string; // before a new version starts; '' = the framework's own
};

export const linkedServices = (a: Pick<App, 'services'>): string[] => {
  try {
    const v = JSON.parse(a.services ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

export type Deployment = {
  id: number;
  app_id: number;
  // waiting: a push waits for its commit's GitHub checks; skipped: they failed.
  status: 'waiting' | 'queued' | 'building' | 'live' | 'failed' | 'superseded' | 'cancelled' | 'skipped';
  trigger: 'manual' | 'push' | 'rollback' | 'create' | 'env';
  rollback_of: number | null;
  commit_sha: string;
  commit_message: string;
  image: string | null;
  container: string | null;
  container_port: number | null;
  host_port: number | null;
  kind: string;
  base_images: string;
  static: number; // 1: files served by the proxy, no container
  site: string; // JSON facts of a static build (spa detected, 404 page, rule counts)
  error: string;
  checks: string; // JSON state of the GitHub checks waited for ('' = none; apps/checks.ts)
  created_by: number | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

export const appUrl = (a: Pick<App, 'domain' | 'active_port'>) =>
  a.domain ? `https://${a.domain}` : a.active_port ? `http://127.0.0.1:${a.active_port}` : null;

// ---------------- static sites ----------------

export type SiteInfo = { spa: boolean; has404: boolean; redirects: number; headers: number; warnings: number };
