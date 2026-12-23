// Cards.

import { type ReactNode } from 'react';
import { memParts } from '../../i18n/format.ts';

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`glass rounded-card ${className}`}>{children}</div>;
}

export function TelemetryCard({
  color,
  icon,
  title,
  subtitle,
  status,
  value,
  unit,
  label,
  meta,
  badge,
}: {
  color: string;
  icon: ReactNode;
  title: string;
  subtitle: ReactNode;
  status: ReactNode;
  value: string;
  unit?: string;
  label: string;
  meta?: ReactNode;
  badge?: ReactNode;
}) {
  return (
    <div className="glass group relative h-full overflow-hidden rounded-card p-5 transition duration-300 hover:-translate-y-0.5 hover:border-[var(--line-strong)]">
      <div
        className="pointer-events-none absolute -top-20 -right-14 h-44 w-44 rounded-full opacity-[0.16] blur-3xl transition-opacity duration-300 group-hover:opacity-30"
        style={{ background: color }}
      />
      <div className="relative flex items-start justify-between gap-2">
        <span
          className="grid h-10 w-10 place-items-center rounded-tile border border-[var(--line)] bg-surface-2 shadow-[var(--highlight)]"
          style={{ color }}
        >
          {icon}
        </span>
        <div className="flex items-center gap-1.5">
          {badge}
          {status}
        </div>
      </div>
      <div className="relative mt-4 min-w-0">
        <div className="truncate text-[17px] font-semibold tracking-tight">{title}</div>
        <div className="truncate text-[13px] text-muted">{subtitle}</div>
      </div>
      <div className="relative mt-5 flex items-end justify-between gap-3">
        <div>
          <div className="eyebrow">{label}</div>
          <div className="num text-[34px] leading-none">
            {value}
            {unit && <span className="ml-1 text-sm text-muted">{unit}</span>}
          </div>
        </div>
        {meta && <div className="min-w-0 text-right text-[11.5px] leading-relaxed text-muted">{meta}</div>}
      </div>
    </div>
  );
}

/** Memory as [number, unit] for the big number of an entity card; ['—', ''] for none. */
export const splitMem = (b: number | null | undefined): [string, string] => (b ? memParts(b) : ['—', '']);
