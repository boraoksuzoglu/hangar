// A project as the API shows it, and the frame of a section.

import { type ReactNode } from 'react';
import { type Project, type Service } from '../../lib/api.ts';
import { SettingsSection } from '../../components/ui/index.ts';

export type Detail = {
  project: Project;
  services: Service[];
  domainStatus: { state: string; message: string; at: string } | null;
};

// Title and text on the left, the content in a card on the right; `wide`
// (logs): the title on top, the content at full width.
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
  id?: string;
}) {
  return (
    <SettingsSection id={id} title={title} desc={desc} aside={right} wide={wide}>
      {children}
    </SettingsSection>
  );
}
