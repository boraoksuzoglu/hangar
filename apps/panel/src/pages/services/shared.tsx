// Services as the API shows them, and the frame of a section.

import { type ReactNode } from 'react';
import { type Sizing } from './ServiceSize.tsx';
import { type GroupRef } from '../../components/groups/index.ts';
import { SettingsSection } from '../../components/ui/index.ts';

// category "app": a ready-made web app (shown under Apps); anything
// else (database, queue, cache, storage…): a service (under Services).
export type Template = Sizing & {
  id: string;
  name: string;
  category: string;
  description: string;
  tcp?: { port: number };
  web?: { port: number };
  memory: string;
  firstRun?: string;
};

export type ServiceItem = {
  group?: GroupRef | null;
  serverName?: string | null;
  slug: string;
  name: string;
  template: string;
  templateName: string;
  category: string;
  domain: string | null;
  url: string | null;
  port: number;
  public: boolean;
  status: string;
  statusMessage: string;
  statusTone?: 'warn' | 'info'; // 'warn': the status text reports a warning or a failed job
  busy: boolean;
  ownerEmail: string | null;
  createdAt: string;
  memBytes: number | null;
  env: string[];
  firstRun: string | null;
  lastBackupAt?: string | null;
  cpus?: number | null; // CPU limit (cores) of each container; null = none
};

export type Detail = {
  service: ServiceItem;
  containers: { service: string; state: string; health: string; status: string; memBytes: number | null }[];
  domainStatus: { state: string; message: string } | null;
  linkedApps: { slug: string; name: string }[];
  // size null: made before sizes (its own settings); memory: the main container's limit.
  size?: { size: string | null; mode: string | null; memory: string | null };
  publicHost: string;
  serverLabel: string | null;
};

// Title and text on the left, the content in a card on the right; `wide`
// (tables, logs): the title on top, the content at full width. The id is
// what the side navigation scrolls to.
export function Section({
  title,
  desc,
  children,
  right,
  wide = false,
  id,
}: {
  title: string;
  desc?: ReactNode;
  children: ReactNode;
  right?: ReactNode;
  wide?: boolean;
  id: string;
}) {
  return (
    <SettingsSection id={id} title={title} desc={desc} aside={right} wide={wide}>
      {children}
    </SettingsSection>
  );
}
