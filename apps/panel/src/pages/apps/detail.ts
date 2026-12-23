// An app as the API shows it.

import { type AppItem } from './Apps.tsx';

// A push that waits for (or was skipped by) its commit's GitHub checks.
export type CheckItem = {
  name: string;
  kind: 'check' | 'status';
  state: 'pending' | 'success' | 'failure';
  detail: string;
  url: string | null;
};

export type ChecksState = {
  sha: string;
  required: string[];
  items: CheckItem[];
  busySuites: string[];
  checkedAt: number | null;
  note: string;
  error: string;
};

export type Deployment = {
  id: number;
  status: 'waiting' | 'queued' | 'building' | 'live' | 'failed' | 'superseded' | 'cancelled' | 'skipped';
  checks?: ChecksState | null;
  trigger: string;
  rollback_of: number | null;
  commit_sha: string;
  commit_message: string;
  image: string | null;
  kind: string;
  error: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

export type DomainState = { state: string; message: string } | null;

export type Detail = {
  app: AppItem;
  deployments: Deployment[];
  domainStatus: DomainState;
  redirectStatus?: Record<string, DomainState>;
  catchAllStatus?: DomainState;
};
