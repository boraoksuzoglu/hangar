// Groups: types, colours and links.

import { isReadyApp, servicePath } from '../ui/index.ts';

export type GroupRef = { slug: string; name: string };

export type MemberType = 'app' | 'service' | 'project';

// Service members also carry their template and its category ("app": a ready-made web app).
export type GroupMember = {
  type: MemberType;
  slug: string;
  name: string;
  status: string;
  server: number | null;
  template?: string;
  category?: string;
};

export type GroupItem = { slug: string; name: string; createdAt: string; canEdit: boolean; members: GroupMember[] };

export type GroupLink = { a: string; b: string; kind: 'service' | 'supabase' | 'route' | 'repo' };

export type Suggestion = {
  key: string;
  name: string;
  members: { type: MemberType; slug: string; name: string; template?: string; category?: string }[];
  links: GroupLink[];
};

export type GroupsData = { groups: GroupItem[]; suggestions: Suggestion[] };

export const GROUP_COLOR = 'var(--group)';

export const memberPath = (m: { type: MemberType; slug: string; category?: string }) =>
  m.type === 'app' ? `/apps/${m.slug}` : m.type === 'service' ? servicePath(m) : `/projects/${m.slug}`;

/** How a member is shown: a ready-made web app as an app. */
export const memberKind = (m: { type: MemberType; category?: string }) =>
  m.type === 'project' ? 'supabase' : m.type === 'service' && isReadyApp(m) ? 'app' : m.type;

export const groupPath = (slug: string) => `/groups/${slug}`;

export const matchGroup = (x: { group?: GroupRef | null }, filter: string) =>
  !filter || (filter === '-' ? !x.group : x.group?.slug === filter);
