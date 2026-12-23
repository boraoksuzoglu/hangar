// The frame of a section on an app's pages.

import { type HTMLAttributes, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { SettingsSection } from '../../components/ui/index.ts';

/**
 * A section of the app's pages (SettingsSection): title and text on the
 * left, the content in a card on the right; `wide` (lists, logs) puts the
 * title on top and gives the content the full width. `right` (an action)
 * sits under the text, or in the card when the section has no content.
 */
export function Section({
  title,
  desc,
  right,
  badge,
  wide = false,
  children,
  ...rest
}: {
  title: string;
  desc?: ReactNode;
  right?: ReactNode;
  badge?: ReactNode;
  wide?: boolean;
  children?: ReactNode;
} & Omit<HTMLAttributes<HTMLElement>, 'title' | 'children'>) {
  const body = Array.isArray(children) ? children.some(Boolean) : !!children;
  const head = badge ? (
    <span className="inline-flex flex-wrap items-center gap-2">
      {title}
      {badge}
    </span>
  ) : (
    title
  );
  return (
    <SettingsSection title={head} desc={desc} aside={body || wide ? right : undefined} wide={wide} {...rest}>
      {body ? children : wide ? null : right}
    </SettingsSection>
  );
}

/**
 * Marks a section whose actions take effect at once (not through the
 * settings save bar).
 */
export function InstantTag({ children }: { children?: ReactNode }) {
  const { t } = useTranslation('apps');
  return (
    <span
      className="inline-flex items-center gap-1 rounded-pill border border-line px-2 py-0.5 text-[11px] font-normal text-muted"
      title={t('instant.title')}
    >
      <span className="h-1 w-1 rounded-full bg-[var(--cyan)]" />
      {children ?? t('instant.applies')}
    </span>
  );
}
