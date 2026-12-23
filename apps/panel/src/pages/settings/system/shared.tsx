// What the sections of the system page use.

import { formatDate } from '../../../i18n/format.ts';
import { SettingsSection } from '../../../components/ui/index.ts';

type Commit = { commit: string; date: string; author: string; subject: string };

export type Version = {
  git: boolean;
  src: string;
  branch?: string;
  commit?: string;
  date?: string;
  subject?: string;
  version?: string | null;
  remote?: string;
  githubRepo?: string | null;
};

export type Channel = 'main' | 'stable';

type ReleaseNote = { version: string; date: string | null; body: string; source: 'changelog' | 'release' | 'none' };

export type Check = Version & {
  channel?: Channel;
  current?: { version: string; commit: string | null };
  available?: { version: string | null; commit: string; tag: string | null } | null;
  latestRelease?: string | null;
  behind: Commit[];
  ahead: number;
  dirty: string[];
  notes?: ReleaseNote[];
  // id 'other': the commits without an area (named here in the panel's language).
  groups?: { id?: string; title: string; commits: Commit[] }[];
  totalCommits?: number;
  compareUrl?: string | null;
  checkedAt: string;
};

type Build = { version: string; commit: string | null };

export type HangarInfo = {
  version: string;
  commit: string | null;
  channel: Channel;
  lastUpdate: { at: string; from: Build; to: Build } | null;
};

export type Cleanup = { freed: number; report: { step: string; freed: number; detail: string }[]; at: string };

export type Disk = {
  docker: { type: string; total: number; active: number; bytes: number; reclaimable: number }[];
  disk: { total: number; free: number } | null;
};

type LogCleanup = { lines: number; otherDriver: number; problems: string[]; at: string };

export type JoinedServer = {
  id: number;
  name: string;
  online: boolean;
  commit: string | null;
  version?: string | null;
  upToDate: boolean;
  disk: Disk | null;
  cleanup: Cleanup | null;
  logs?: LogCleanup | null;
};

export type System = {
  version: Version | null;
  hangar?: HangarInfo;
  update: Check | null;
  disk: Disk | null;
  cleanup: Cleanup | null;
  logDays?: number; // 0: kept, only limited by size
  logs?: LogCleanup | null;
  mainName?: string | null; // null: the main server has no name of its own
  servers?: JoinedServer[];
};

export const when = (iso?: string) => formatDate(iso, 'dayTime', '');

export function Section({
  title,
  desc,
  right,
  children,
}: {
  title: string;
  desc?: string;
  right?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <SettingsSection title={title} desc={desc} aside={right}>
      {children}
    </SettingsSection>
  );
}
