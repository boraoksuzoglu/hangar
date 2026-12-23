// One resource on the canvas.

import { memo, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { fmtMem } from '../../lib/api.ts';
import { BrandLogo, hasBrand } from '../../components/brands.tsx';
import { Dot, KIND_COLOR, KindIcon } from '../../components/ui/index.ts';
import { type GNode, isReady, sizeOf, isJob, TOP_H, CHIPS_H, ROW_H } from './model.ts';

// The label is groups:status.<state>; an unknown state is shown as it is.
const STATUS = {
  live: { color: 'var(--ok)' },
  running: { color: 'var(--ok)' },
  stopped: { color: 'var(--muted)' },
  failed: { color: 'var(--bad)' },
  error: { color: 'var(--bad)' },
  building: { color: 'var(--warn)', pulse: true },
  new: { color: 'var(--muted)' },
  creating: { color: 'var(--warn)', pulse: true },
  starting: { color: 'var(--warn)', pulse: true },
  stopping: { color: 'var(--warn)', pulse: true },
  restoring: { color: 'var(--warn)', pulse: true },
  upgrading: { color: 'var(--warn)', pulse: true },
  deleting: { color: 'var(--bad)', pulse: true },
  scheduled: { color: 'var(--cyan)' },
  disabled: { color: 'var(--muted)' },
  unknown: { color: 'var(--muted)' },
} satisfies Record<string, { color: string; pulse?: boolean }>;

type KnownStatus = keyof typeof STATUS;

const isKnownStatus = (s: string): s is KnownStatus => Object.hasOwn(STATUS, s);

function useStatusOf() {
  const { t } = useTranslation('groups');
  return (s: string): { label: string; color: string; pulse?: boolean } =>
    isKnownStatus(s) ? { label: t(`status.${s}`), ...STATUS[s] } : { label: s, color: 'var(--muted)' };
}

// Same name in every language (Supabase component names).
const COMPONENT_LABEL: Record<string, string> = {
  auth: 'Auth',
  rest: 'REST',
  storage: 'Storage',
  realtime: 'Realtime',
  imgproxy: 'imgproxy',
};

// The type's label: groups:type.<type> (a ready-made app: type.ready).
const typeKey = (n: GNode) => (isReady(n) ? 'ready' : n.type);

const appBrand = (n: GNode) =>
  hasBrand(n.framework)
    ? n.framework
    : (({ dockerfile: 'docker', node: 'node', static: 'html' } as Record<string, string>)[n.buildType ?? ''] ?? null);

export function NodeIcon({ n, size = 18 }: { n: GNode; size?: number }) {
  if (n.type === 'project') return <BrandLogo id="supabase" size={size} />;
  if (n.type === 'service') {
    const kind = isReady(n) ? 'app' : 'service';
    return hasBrand(n.template) ? (
      <BrandLogo id={n.template} size={size} />
    ) : (
      <span style={{ color: KIND_COLOR[kind] }} className="inline-flex">
        <KindIcon kind={kind} size={size} />
      </span>
    );
  }
  if (n.type === 'app') {
    const b = appBrand(n);
    return b ? (
      <BrandLogo id={b} size={size} />
    ) : (
      <span style={{ color: KIND_COLOR.app }} className="inline-flex">
        <KindIcon kind="app" size={size} />
      </span>
    );
  }
  const p = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  };
  return n.type === 'cron' ? (
    <svg {...p}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </svg>
  ) : (
    <svg {...p}>
      <path d="M4 12a8 8 0 0 1 13.7-5.6L20 8.7" />
      <path d="M20 4v4.7h-4.7" />
      <path d="M20 12a8 8 0 0 1-13.7 5.6L4 15.3" />
      <path d="M4 20v-4.7h4.7" />
    </svg>
  );
}

export function VolumeIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M3 14h18" />
      <circle cx="7.5" cy="17" r="0.6" fill="currentColor" />
    </svg>
  );
}

export function StatusLine({ status, size = 7 }: { status: string; size?: number }) {
  const s = useStatusOf()(status);
  return (
    <span className="flex min-w-0 items-center gap-2">
      <Dot color={s.color} pulse={s.pulse} size={size} />
      <span className="truncate">{s.label}</span>
    </span>
  );
}

// ---------------- cards ----------------

type CardProps = {
  n: GNode;
  x: number;
  y: number;
  selected: boolean;
  dim: boolean;
  dragging: boolean;
  onPointerDown: (e: ReactPointerEvent, id: string) => void;
  onKey: (e: ReactKeyboardEvent, id: string) => void;
  onHover: (id: string | null) => void;
};

export const Card = memo(function Card({ n, x, y, selected, dim, dragging, onPointerDown, onKey, onHover }: CardProps) {
  const { t } = useTranslation('groups');
  const status = useStatusOf()(n.status);
  const { w, h } = sizeOf(n);
  const mem =
    n.type === 'app' && n.static ? t('card.static') : n.memBytes != null && n.memBytes > 0 ? fmtMem(n.memBytes) : null;
  const sub =
    n.type === 'app'
      ? n.domain || t('card.noDomain')
      : n.type === 'service'
        ? n.domain || (n.templateName && n.templateName !== n.name ? n.templateName : n.slug)
        : n.type === 'project'
          ? n.domain || t('card.supabaseProject')
          : n.type === 'cron'
            ? n.schedule
            : n.command;
  return (
    <div
      data-card={n.id}
      role="button"
      tabIndex={0}
      aria-label={t('card.label', { type: t(`type.${typeKey(n)}`), name: n.name, status: status.label })}
      aria-pressed={selected}
      onPointerDown={(e) => onPointerDown(e, n.id)}
      onKeyDown={(e) => onKey(e, n.id)}
      onPointerEnter={() => onHover(n.id)}
      onPointerLeave={() => onHover(null)}
      className={`absolute flex flex-col overflow-hidden rounded-panel border text-left outline-none select-none transition-[box-shadow,border-color,opacity] duration-150 focus-visible:ring-4 focus-visible:ring-[var(--focus-ring)] ${
        selected ? 'border-[var(--accent-line)]' : 'border-[var(--line-strong)] hover:border-[var(--muted)]'
      } ${dragging ? 'cursor-grabbing' : 'cursor-pointer'}`}
      style={{
        left: x,
        top: y,
        width: w,
        height: h,
        zIndex: dragging ? 4 : selected ? 3 : 2,
        opacity: dim ? 0.45 : 1,
        background: 'var(--panel-solid)',
        boxShadow: selected
          ? '0 0 0 4px color-mix(in srgb, var(--accent) 18%, transparent), var(--shadow-node-selected)'
          : dragging
            ? 'var(--shadow-node-hover)'
            : 'var(--shadow-node)',
      }}
    >
      {isJob(n) ? (
        <div className="flex h-full items-center gap-3 px-3.5">
          <span
            className="grid h-8 w-8 shrink-0 place-items-center rounded-tile border border-[var(--line)] text-[var(--muted)]"
            style={{ background: 'var(--panel-2)' }}
          >
            <NodeIcon n={n} size={15} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="truncate text-[13.5px] font-semibold">{n.name}</span>
              <span className="shrink-0 text-[10.5px] tracking-wide text-[var(--muted)] uppercase">
                {n.type === 'cron' ? 'cron' : 'worker'}
              </span>
            </span>
            <span className="block truncate font-mono text-[11.5px] text-[var(--muted)]">{sub}</span>
          </span>
          <span title={status.label}>
            <Dot color={status.color} pulse={status.pulse} size={7} />
          </span>
        </div>
      ) : (
        <>
          <div className="flex shrink-0 flex-col justify-between px-4 pt-3.5 pb-3" style={{ height: TOP_H }}>
            <div className="flex items-start gap-3">
              <span
                className="grid h-9 w-9 shrink-0 place-items-center rounded-tile border border-[var(--line)]"
                style={{ background: 'var(--panel-2)' }}
              >
                <NodeIcon n={n} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[14.5px] leading-5 font-semibold tracking-tight">{n.name}</span>
                <span
                  className={`block truncate text-[12px] ${n.type === 'app' && !n.domain ? 'text-[var(--muted)] italic' : 'text-[var(--muted)]'}`}
                >
                  {sub}
                </span>
              </span>
              {n.serverName && (
                <span
                  className="max-w-[84px] shrink-0 truncate rounded-pill border border-[var(--line)] px-2 py-0.5 text-[10.5px] text-[var(--muted)]"
                  title={t('card.server', { name: n.serverName })}
                >
                  {n.serverName}
                </span>
              )}
            </div>
            <div className="flex items-center justify-between gap-2 text-[12.5px]">
              <StatusLine status={n.status} />
              {mem && <span className="shrink-0 text-[var(--muted)] tabular-nums">{mem}</span>}
            </div>
          </div>
          {n.type === 'project' && (
            <div
              className="flex shrink-0 items-center gap-1 overflow-hidden border-t border-[var(--line)] px-4"
              style={{ height: CHIPS_H }}
            >
              {(n.components ?? []).map((c) => (
                <span
                  key={c}
                  className="rounded-pill border border-[var(--line)] px-1.5 py-px text-[10.5px] text-[var(--muted)]"
                >
                  {COMPONENT_LABEL[c] ?? c}
                </span>
              ))}
            </div>
          )}
          {(n.volumes ?? []).map((v) => (
            <div
              key={v.name}
              className="flex shrink-0 items-center gap-2 border-t border-[var(--line)] px-4 text-[12px] text-[var(--muted)]"
              style={{ height: ROW_H }}
              title={`${v.name} · ${v.path}`}
            >
              <VolumeIcon />
              <span className="truncate">{v.name}</span>
            </div>
          ))}
        </>
      )}
    </div>
  );
});
