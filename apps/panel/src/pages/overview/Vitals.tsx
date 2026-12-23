// Numbers with their history.

import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { type Point } from './model.ts';

export function Panel({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`glass rounded-card p-5 ${className}`}>{children}</div>;
}

export function Spark({
  points,
  value,
  color,
  height = 38,
}: {
  points: Point[];
  value: (p: Point) => number;
  color: string;
  height?: number;
}) {
  const { t } = useTranslation('overview');
  const W = 220;
  if (points.length < 2)
    return (
      <div className="text-[11px] text-muted" style={{ height }}>
        {t('spark.collecting')}
      </div>
    );
  const max = Math.max(10, ...points.map(value)) * 1.1;
  const xs = (i: number) => (i / (points.length - 1)) * W;
  const ys = (v: number) => height - 2 - (v / max) * (height - 4);
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${xs(i).toFixed(1)},${ys(value(p)).toFixed(1)}`).join(' ');
  const id = `g${color.replace(/[^a-z0-9]/gi, '')}`;
  return (
    <svg
      viewBox={`0 0 ${W} ${height}`}
      preserveAspectRatio="none"
      className="block w-full"
      style={{ height }}
      aria-hidden
    >
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={color} stopOpacity="0.35" />
          <stop offset="1" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${line} L${W},${height} L0,${height} Z`} fill={`url(#${id})`} />
      <path
        d={line}
        fill="none"
        stroke={color}
        strokeWidth={1.6}
        vectorEffect="non-scaling-stroke"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function Vital({
  label,
  value,
  unit,
  sub,
  warn,
  children,
}: {
  label: string;
  value: string;
  unit?: string;
  sub?: string;
  warn?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between">
        <span className="eyebrow">{label}</span>
        {sub && <span className="text-[11px] text-muted tabular-nums">{sub}</span>}
      </div>
      <div className={`num text-[40px] leading-none ${warn ? 'text-[var(--warn)]' : ''}`}>
        {value}
        {unit && <span className="ml-0.5 text-lg text-muted">{unit}</span>}
      </div>
      {children}
    </div>
  );
}

export function Big({ value, total, label, color }: { value: number; total?: number; label: string; color: string }) {
  return (
    <div className="rounded-inner bg-surface-1 p-3">
      <div className="flex items-center gap-1.5 text-[11px] text-muted">
        <span className="h-1.5 w-1.5 rounded-full" style={{ background: color }} />
        {label}
      </div>
      <div className="num mt-1 text-[30px] leading-none">
        {value}
        {total !== undefined && <span className="text-base text-muted">/{total}</span>}
      </div>
    </div>
  );
}

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 border-t border-[var(--line)] pt-2">
      <span className="text-muted">{label}</span>
      <span className="text-right">{children}</span>
    </div>
  );
}
