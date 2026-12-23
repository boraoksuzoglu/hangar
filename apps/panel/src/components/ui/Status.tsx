// The status of a resource: dot, pill, badge.

import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { glow } from '../../lib/theme.tsx';

// The common resource states; the label is common:status.<state>.
const STATUS = {
  running: { color: 'var(--ok)' },
  creating: { color: 'var(--warn)', pulse: true },
  starting: { color: 'var(--warn)', pulse: true },
  stopping: { color: 'var(--warn)', pulse: true },
  stopped: { color: 'var(--idle)' },
  deleting: { color: 'var(--bad)', pulse: true },
  restoring: { color: 'var(--warn)', pulse: true },
  upgrading: { color: 'var(--warn)', pulse: true },
  error: { color: 'var(--bad)' },
} satisfies Record<string, { color: string; pulse?: boolean }>;

type KnownStatus = keyof typeof STATUS;

const isKnownStatus = (s: string): s is KnownStatus => Object.hasOwn(STATUS, s);

export function statusColor(status: string) {
  return isKnownStatus(status) ? STATUS[status].color : 'var(--idle)';
}

export function Dot({ color, pulse = false, size = 8 }: { color: string; pulse?: boolean; size?: number }) {
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }}>
      {pulse && (
        <span
          className="pulse-ring absolute inset-0 rounded-full"
          style={{ background: color, animation: 'hangar-pulse 1.6s ease-out infinite' }}
        />
      )}
      <span
        className="relative rounded-full"
        style={{ width: size, height: size, background: color, boxShadow: glow(color) }}
      />
    </span>
  );
}

/** A state as a pill: coloured dot + short text. Every status pill in the panel (projects, apps, servers) is this one. */
export function StatusPill({
  color,
  pulse = false,
  title,
  children,
}: {
  color: string;
  pulse?: boolean;
  title?: string;
  children: ReactNode;
}) {
  return (
    <span
      className="inline-flex items-center gap-2 rounded-pill border border-[var(--line)] bg-surface-1 px-2.5 py-1 text-xs whitespace-nowrap"
      title={title}
    >
      <Dot color={color} pulse={pulse} size={7} />
      {children}
    </span>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const { t } = useTranslation('common');
  // An unknown state (a newer server) shows as it is.
  if (!isKnownStatus(status)) return <StatusPill color="var(--idle)">{status}</StatusPill>;
  const s: { color: string; pulse?: boolean } = STATUS[status];
  return (
    <StatusPill color={s.color} pulse={s.pulse}>
      {t(`status.${status}`)}
    </StatusPill>
  );
}
