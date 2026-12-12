import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
  type RefObject,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation } from 'react-router';
import { useTranslation } from 'react-i18next';
import { api, errorText } from './api.ts';
import { glow } from './theme.tsx';
import { foldSearch, memParts } from './i18n/format.ts';

export function Logo({ size = 28 }: { size?: number }) {
  // A unique gradient id per logo: a copy inside a hidden (display: none)
  // part of the page would otherwise leave the visible one without colour.
  const id = `hangar-logo-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#e9ff9e" />
          <stop offset="1" stopColor="#9fd62a" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="10" fill="#0c0e0f" stroke="rgb(255 255 255 / 0.1)" />
      <path
        d="M6.5 24V17a9.5 9.5 0 0 1 19 0v7"
        fill="none"
        stroke={`url(#${id})`}
        strokeWidth="2.8"
        strokeLinecap="round"
      />
      <path
        d="M12 24v-5h8v5"
        fill="none"
        stroke={`url(#${id})`}
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

type BtnVariant = 'primary' | 'secondary' | 'danger' | 'ghost';
type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant; loading?: boolean };
/** Button look as classes, for a link that should look like a button. */
export function buttonClass(variant: BtnVariant = 'secondary') {
  const styles = {
    primary:
      'bg-[var(--accent)] text-[var(--accent-ink)] border-transparent font-semibold shadow-[var(--shadow-primary)] hover:brightness-110',
    secondary: 'bg-surface-2 hover:bg-surface-4 border-[var(--line)] hover:border-[var(--line-strong)]',
    danger: 'bg-[var(--bad)]/90 hover:bg-[var(--bad)] text-white border-transparent shadow-[var(--shadow-danger)]',
    ghost: 'border-transparent text-muted hover:text-[var(--text)] hover:bg-surface-2',
  }[variant];
  return `inline-flex shrink-0 items-center justify-center gap-2 rounded-control border px-4 py-1.5 whitespace-nowrap text-sm font-medium transition active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 ${styles}`;
}
export function Button({ variant = 'secondary', loading, className = '', children, disabled, ...rest }: BtnProps) {
  return (
    <button className={`${buttonClass(variant)} ${className}`} disabled={disabled || loading} {...rest}>
      {loading && <Spinner />}
      {children}
    </button>
  );
}

export function Spinner({ size = 14 }: { size?: number }) {
  const { t } = useTranslation('common');
  return (
    <span
      className="inline-block animate-spin rounded-full border-2 border-current border-t-transparent opacity-70"
      style={{ width: size, height: size }}
      aria-label={t('loading')}
    />
  );
}

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`glass rounded-card ${className}`}>{children}</div>;
}

// Page and section states: one look for "loading", "nothing here yet" and
// "could not load" everywhere in the panel.

/** Line icons for empty and error states (24px grid, stroke = currentColor). */
const STATE_ICONS = {
  inbox: 'M3 13h5l1.5 3h5L16 13h5M5.5 5h13L21 13v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5z',
  backup: 'M12 3v10m0 0-3.5-3.5M12 13l3.5-3.5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3',
  key: 'M15.5 8.5a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM10.3 10.7 4 17v3h3v-2h2v-2h2l1.3-1.3',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-7 8a7 7 0 0 1 14 0',
  globe:
    'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c2.5 2.5 3.8 5.5 3.8 9s-1.3 6.5-3.8 9c-2.5-2.5-3.8-5.5-3.8-9S9.5 5.5 12 3z',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zm0-13v4l2.5 2.5',
  bolt: 'M13 3 5 14h7l-1 7 8-11h-7z',
  server:
    'M5 4h14a1 1 0 0 1 1 1v5H4V5a1 1 0 0 1 1-1zM4 10h16v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM8 7h.01M8 13h.01M12 16v4m-4 0h8',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zm9 2-4-4',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  list: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  shield: 'M12 3 5 6v5c0 4.5 3 8.3 7 10 4-1.7 7-5.5 7-10V6z',
  code: 'm8 8-4 4 4 4m8-8 4 4-4 4m-6 3 4-14',
  layers: 'm12 3 9 5-9 5-9-5zm-9 9 9 5 9-5m-18 4 9 5 9-5',
  alert: 'M12 9v4m0 3.5h.01M10.3 4.2 2.6 18a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z',
  bell: 'M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0',
} as const;
export type StateIconName = keyof typeof STATE_ICONS;
export function StateIcon({ name, size = 20 }: { name: StateIconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={STATE_ICONS[name]} />
    </svg>
  );
}

/**
 * Loading state for a page or a section. Fades in after a short delay so a
 * fast response does not flash it, and reserves height so the layout does
 * not jump when the data arrives.
 * - `page` (default): centered ring + label, 260px tall.
 * - `section`: the same, smaller, for a card, tab or dialog body.
 * - `cards`: skeleton grid in the shape of the entity cards (TelemetryCard).
 * - `rows`: skeleton list rows (tables, lists inside a card).
 * `card` puts a `rows`/`section` state in its own glass card (a list that
 * has no card around it yet).
 */
export function Loading({
  variant = 'page',
  label: labelProp,
  count,
  card = false,
  className = '',
}: {
  variant?: 'page' | 'section' | 'cards' | 'rows';
  /** Defaults to "Loading…". */
  label?: string;
  count?: number;
  card?: boolean;
  className?: string;
}) {
  const { t } = useTranslation('common');
  const label = labelProp ?? t('loading');
  if (card && variant !== 'cards')
    return (
      <Card className={`loading-in p-5 ${className}`}>
        <Loading variant={variant} label={label} count={count} />
      </Card>
    );
  if (variant === 'cards')
    return (
      <div
        role="status"
        aria-label={label}
        className={`loading-in grid gap-4 sm:grid-cols-2 lg:grid-cols-3 ${className}`}
      >
        {Array.from({ length: count ?? 3 }, (_, i) => (
          <div key={i} className="glass h-[196px] rounded-card p-5">
            <div className="flex items-start justify-between">
              <div className="skeleton h-10 w-10 rounded-tile" />
              <div className="skeleton h-6 w-20 rounded-pill" />
            </div>
            <div className="skeleton mt-5 h-4 w-2/5 rounded-full" />
            <div className="skeleton mt-2 h-3 w-3/5 rounded-full" />
            <div className="skeleton mt-7 h-8 w-1/4 rounded-control-sm" />
          </div>
        ))}
      </div>
    );
  if (variant === 'rows')
    return (
      <div role="status" aria-label={label} className={`loading-in space-y-3.5 ${className}`}>
        {Array.from({ length: count ?? 4 }, (_, i) => (
          <div key={i} className="flex items-center gap-3">
            <div className="skeleton h-8 w-8 shrink-0 rounded-tile" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="skeleton h-3 rounded-full" style={{ width: `${[46, 62, 38, 54][i % 4]}%` }} />
              <div className="skeleton h-2.5 rounded-full" style={{ width: `${[28, 22, 34, 18][i % 4]}%` }} />
            </div>
          </div>
        ))}
      </div>
    );
  const page = variant === 'page';
  return (
    <div
      role="status"
      className={`loading-in grid place-items-center ${page ? 'min-h-[260px]' : 'min-h-[120px]'} ${className}`}
    >
      <div className="flex flex-col items-center gap-3 text-muted">
        <span className={`loading-ring ${page ? 'h-7 w-7' : 'h-5 w-5'}`} aria-hidden />
        <span className={page ? 'text-[13px]' : 'text-xs'}>{label}</span>
      </div>
    </div>
  );
}

/** A state's button: `onClick` → button, `to` → in-app link, `href` → external link (opens in a new tab). */
export type StateAction = {
  label: ReactNode;
  onClick?: () => void;
  to?: string;
  href?: string;
  loading?: boolean;
  disabled?: boolean;
};
function StateButton({ a, primary, small }: { a: StateAction; primary: boolean; small: boolean }) {
  const cls = `${buttonClass(primary ? 'primary' : 'ghost')} ${small ? '!px-3 !py-1 !text-[13px]' : ''}`;
  if (a.to)
    return (
      <Link to={a.to} className={cls}>
        {a.label}
      </Link>
    );
  if (a.href)
    return (
      <a href={a.href} target="_blank" rel="noreferrer" className={cls}>
        {a.label}
      </a>
    );
  return (
    <Button
      variant={primary ? 'primary' : 'ghost'}
      className={small ? '!px-3 !py-1 !text-[13px]' : ''}
      onClick={a.onClick}
      loading={a.loading}
      disabled={a.disabled}
    >
      {a.label}
    </Button>
  );
}

/**
 * "Nothing here yet". `page`: a glass card for an empty page or list;
 * `compact`: no card, for a section, table or list that already sits in one.
 * `action` is the primary button, `secondary` a quieter one beside it.
 */
export function EmptyState({
  icon,
  title,
  description,
  action,
  secondary,
  size = 'page',
  className = '',
  children,
}: {
  icon?: StateIconName | ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: StateAction;
  secondary?: StateAction;
  size?: 'page' | 'compact';
  className?: string;
  children?: ReactNode;
}) {
  const compact = size === 'compact';
  const glyph =
    typeof icon === 'string' && icon in STATE_ICONS ? (
      <StateIcon name={icon as StateIconName} size={compact ? 16 : 20} />
    ) : (
      icon
    );
  const body = (
    <div className={`state-in flex flex-col items-center text-center ${compact ? 'px-4 py-6' : 'px-6 py-12'}`}>
      {glyph ? (
        <span
          className={`grid place-items-center border border-[var(--line)] bg-surface-2 text-[var(--text)]/70 shadow-[var(--highlight)] ${
            compact ? 'mb-2.5 h-9 w-9 rounded-tile' : 'mb-4 h-12 w-12 rounded-tile'
          }`}
        >
          {glyph}
        </span>
      ) : null}
      <div className={compact ? 'text-sm font-medium' : 'text-[15px] font-semibold tracking-tight'}>{title}</div>
      {description && (
        <p className={`mt-1 max-w-md text-muted ${compact ? 'text-xs leading-relaxed' : 'text-sm'}`}>{description}</p>
      )}
      {(action || secondary) && (
        <div className={`flex flex-wrap items-center justify-center gap-2 ${compact ? 'mt-3' : 'mt-5'}`}>
          {action && <StateButton a={action} primary small={compact} />}
          {secondary && <StateButton a={secondary} primary={false} small={compact} />}
        </div>
      )}
      {children && <div className={compact ? 'mt-3' : 'mt-5'}>{children}</div>}
    </div>
  );
  return compact ? <div className={className}>{body}</div> : <Card className={className}>{body}</Card>;
}

/**
 * The first load failed and there is nothing to show yet. A page that already
 * has data keeps showing it, with an ErrorBox above.
 */
export function ErrorState({
  error,
  onRetry,
  title,
  size = 'page',
  className = '',
}: {
  error: string;
  onRetry?: () => void;
  /** Defaults to "Couldn't load". */
  title?: string;
  size?: 'page' | 'compact';
  className?: string;
}) {
  const { t } = useTranslation('common');
  const compact = size === 'compact';
  const body = (
    <div
      role="alert"
      className={`state-in flex flex-col items-center text-center ${compact ? 'px-4 py-6' : 'px-6 py-12'}`}
    >
      <span
        className={`grid place-items-center border border-[var(--bad)]/30 bg-[var(--bad)]/[0.08] text-[var(--bad-strong)] ${compact ? 'mb-2.5 h-9 w-9 rounded-tile' : 'mb-4 h-12 w-12 rounded-tile'}`}
      >
        <StateIcon name="alert" size={compact ? 16 : 20} />
      </span>
      <div className={compact ? 'text-sm font-medium' : 'text-[15px] font-semibold tracking-tight'}>
        {title ?? t('loadFailed')}
      </div>
      <p className={`mt-1 max-w-md break-words text-muted ${compact ? 'text-xs' : 'text-sm'}`}>{error}</p>
      {onRetry && (
        <div className={compact ? 'mt-3' : 'mt-5'}>
          <Button onClick={onRetry} className={compact ? '!px-3 !py-1 !text-[13px]' : ''}>
            {t('actions.retry')}
          </Button>
        </div>
      )}
    </div>
  );
  return compact ? <div className={className}>{body}</div> : <Card className={className}>{body}</Card>;
}

/**
 * The usual first-load gate: `if (!data) return <LoadGate error={error} onRetry={reload} />`
 * shows Loading while waiting and ErrorState when the first load failed.
 */
export function LoadGate({
  error,
  onRetry,
  variant = 'page',
  count,
  card = false,
}: {
  error?: string | null;
  onRetry?: () => void;
  variant?: 'page' | 'section' | 'cards' | 'rows';
  count?: number;
  card?: boolean;
}) {
  if (error)
    return (
      <ErrorState
        error={error}
        onRetry={onRetry}
        size={card || variant === 'page' || variant === 'cards' ? 'page' : 'compact'}
      />
    );
  return <Loading variant={variant} count={count} card={card} />;
}

// `group`: for a set of buttons (option cards, pills) rather than one input;
// a <label> would forward clicks on its text to the first button.
export function Field({
  label,
  hint,
  group = false,
  children,
}: {
  label: string;
  hint?: ReactNode;
  group?: boolean;
  children: ReactNode;
}) {
  const body = (
    <>
      <span className="block text-[13px] font-medium text-[var(--text)]/90">{label}</span>
      {children}
      {hint && <span className="block text-xs text-muted">{hint}</span>}
    </>
  );
  return group ? <div className="space-y-1.5">{body}</div> : <label className="block space-y-1.5">{body}</label>;
}

export function ErrorBox({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <div className="flex items-start gap-2 rounded-inner border border-[var(--bad)]/30 bg-[var(--bad)]/[0.08] px-3.5 py-2.5 text-sm text-[var(--bad-text)]">
      <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--bad)] shadow-[0_0_10px_color-mix(in_srgb,var(--bad)_var(--glow-strength),transparent)]" />
      <span className="min-w-0">{error}</span>
    </div>
  );
}

export function Notice({ children, tone = 'info' }: { children: ReactNode; tone?: 'info' | 'warn' | 'ok' }) {
  const c = {
    info: {
      box: 'border-[var(--cyan)]/20 bg-[var(--cyan)]/[0.05]',
      dot: 'bg-[var(--cyan)] shadow-[0_0_10px_color-mix(in_srgb,var(--cyan)_var(--glow-strength),transparent)]',
    },
    warn: {
      box: 'border-[var(--warn)]/25 bg-[var(--warn)]/[0.07]',
      dot: 'bg-[var(--warn)] shadow-[0_0_10px_color-mix(in_srgb,var(--warn)_var(--glow-strength),transparent)]',
    },
    ok: {
      box: 'border-[var(--accent-line)]/20 bg-[var(--accent)]/[0.06]',
      dot: 'bg-[var(--accent)] shadow-[0_0_10px_color-mix(in_srgb,var(--accent)_var(--glow-strength),transparent)]',
    },
  }[tone];
  return (
    <div className={`flex items-start gap-2.5 rounded-inner border px-3.5 py-2.5 text-sm ${c.box}`}>
      <span className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${c.dot}`} />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/** Log output (build, runtime, service logs): one look everywhere. */
export function LogBox({
  children,
  className = '',
  ref,
}: {
  children: ReactNode;
  className?: string;
  ref?: RefObject<HTMLPreElement | null>;
}) {
  return (
    <pre
      ref={ref}
      className={`max-h-[60vh] overflow-auto rounded-inner border border-line bg-code-strong p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-[var(--text)]/85 ${className}`}
    >
      {children}
    </pre>
  );
}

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

// Segmented tabs (NavLink className helper + container).
export const tabClass = ({ isActive }: { isActive: boolean }) =>
  `whitespace-nowrap rounded-control-sm px-3.5 py-1.5 text-sm transition ${
    isActive
      ? 'bg-tab text-tab-ink font-medium shadow-[var(--tab-active-shadow)]'
      : 'text-muted hover:text-[var(--text)] hover:bg-surface-2'
  }`;
// A row that scrolls sideways on a narrow screen: the edge that has more
// items behind it fades out, and the active item ([aria-current]) is
// scrolled into view.
function useScrollRow<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const activeEl = useRef<Element | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const left = el.scrollLeft > 2;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
      setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', update);
      ro.disconnect();
    };
  }, []);
  // After every render: bring a newly active item into view.
  useEffect(() => {
    const el = ref.current;
    const active = el?.querySelector<HTMLElement>('[aria-current]');
    if (!el || !active || active === activeEl.current) return;
    activeEl.current = active;
    if (el.scrollWidth > el.clientWidth)
      el.scrollTo({ left: active.offsetLeft - (el.clientWidth - active.offsetWidth) / 2 });
  });
  const fade = `linear-gradient(to right, ${edges.left ? 'transparent, black 28px' : 'black'}, ${edges.right ? 'black calc(100% - 28px), transparent' : 'black'})`;
  return { ref, style: { maskImage: fade, WebkitMaskImage: fade } };
}

export function Tabs({ children }: { children: ReactNode }) {
  const row = useScrollRow<HTMLElement>();
  return (
    <nav
      ref={row.ref}
      className="glass inline-flex max-w-full gap-1 overflow-x-auto rounded-control p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      style={row.style}
    >
      {children}
    </nav>
  );
}

const sectionSlug = (t: string) =>
  foldSearch(t)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

// Settings pages: every section has its title and a short explanation on the
// left and its controls on the right (stacked on narrow screens). `wide`
// puts the title above and gives the content the full width (tables, logs,
// cards). Inside a SideNavLayout the content column is narrower, so the two
// columns start one breakpoint later (xl instead of lg).
export function SettingsSection({
  title,
  desc,
  aside,
  wide = false,
  plain = false,
  children,
  className = '',
  ...rest
}: {
  title: ReactNode;
  desc?: ReactNode;
  /** Under the description (beside the title when wide): a status line or an action button. */
  aside?: ReactNode;
  wide?: boolean;
  /** Content without the surrounding card (it brings its own cards). */
  plain?: boolean;
  children?: ReactNode;
} & Omit<HTMLAttributes<HTMLElement>, 'title' | 'children'>) {
  const inNav = useContext(InSideNav);
  // Inside a side navigation that lists sections by itself (Settings), a
  // section with a plain-text title gets an id from it and is listed.
  const navLabel = typeof title === 'string' ? title : undefined;
  if (inNav && navLabel && !rest.id) rest = { ...rest, id: `s-${sectionSlug(navLabel)}` };
  const filled = (c: ReactNode) => c !== null && c !== undefined && c !== false && c !== '';
  const hasBody = Array.isArray(children) ? children.some(filled) : filled(children);
  const body = !hasBody ? null : plain ? children : <Card className="space-y-4 p-5 sm:p-6">{children}</Card>;
  // A section the side navigation links to stops below the sticky header.
  const anchor = rest.id ? 'scroll-mt-28' : '';
  if (wide)
    return (
      <section className={`space-y-4 ${anchor} ${className}`} data-nav={navLabel} {...rest}>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="max-w-2xl space-y-1">
            <h2 className="text-[15px] font-semibold tracking-tight">{title}</h2>
            {desc && <div className="text-sm text-muted">{desc}</div>}
          </div>
          {aside && <div className="flex flex-wrap items-center gap-2">{aside}</div>}
        </div>
        {body && <div className="min-w-0">{body}</div>}
      </section>
    );
  return (
    <section
      className={`grid gap-4 ${inNav ? 'xl:grid-cols-[minmax(0,15rem)_minmax(0,1fr)] xl:gap-10' : 'lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)] lg:gap-12'} ${anchor} ${className}`}
      data-nav={navLabel}
      {...rest}
    >
      <div className={`space-y-1.5 ${inNav ? 'xl:pt-1' : 'lg:pt-1'}`}>
        <h2 className="text-[15px] font-semibold tracking-tight">{title}</h2>
        {desc && <div className="text-sm leading-relaxed text-muted">{desc}</div>}
        {aside && <div className="flex flex-wrap items-center gap-2 pt-2">{aside}</div>}
      </div>
      {body && <div className="min-w-0">{body}</div>}
    </section>
  );
}

/** A column of settings sections with a hairline between them. */
export function SettingsStack({ children }: { children: ReactNode }) {
  return (
    <div className="space-y-10 [&>section+section]:border-t [&>section+section]:border-[var(--line)] [&>section+section]:pt-10">
      {children}
    </div>
  );
}

// Section navigation of Settings and the detail pages (project, app,
// service). Wide screens (lg+): a sticky list on the left, grouped under
// quiet labels, the active item marked by an accent bar on a hairline rail.
// Narrow screens: one quiet text row above the content that scrolls
// sideways (groups split by a thin divider). An item is a route (to) or a
// section of the same page (anchor: the id of the element it scrolls to).
export type SideNavItem = {
  label: string;
  to?: string;
  /** The route matches only exactly (the resource's index route). */
  end?: boolean;
  anchor?: string;
  /** A small amber dot, e.g. unsaved changes in that section. */
  dot?: boolean;
};
export type SideNavGroup = { label?: string; items: SideNavItem[] };

const InSideNav = createContext(false);
const SubNavCtx = createContext<((items: SideNavItem[] | null) => void) | null>(null);

/**
 * A page shown inside a SideNavLayout lists its own sections (anchors): on
 * wide screens they appear under the active item and follow the scroll.
 */
export function useSideNavSections(items: SideNavItem[] | null) {
  const set = useContext(SubNavCtx);
  const key = JSON.stringify(items);
  useEffect(() => {
    set?.(items);
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => set?.(null), [set]);
}

const routeActive = (pathname: string, it: SideNavItem) => {
  if (!it.to) return false;
  const path = pathname.replace(/\/+$/, '');
  const to = it.to.replace(/\/+$/, '');
  return it.end ? path === to : path === to || path.startsWith(`${to}/`);
};

/** Which in-page sections are on the page (rendered, not empty) and which one is at the top of the viewport. */
function useSectionSpy(ids: string[], root: RefObject<HTMLElement | null>) {
  const key = ids.join(' ');
  const [present, setPresent] = useState<string[]>([]);
  const [active, setActive] = useState<string | null>(null);
  useEffect(() => {
    const el = root.current;
    if (!el || !ids.length) {
      setPresent((p) => (p.length ? [] : p));
      return;
    }
    const check = () => {
      const next = ids.filter((id) => (document.getElementById(id)?.childElementCount ?? 0) > 0);
      setPresent((p) => (p.join(' ') === next.join(' ') ? p : next));
    };
    check();
    // Sections appear as their data loads (and some only in some states).
    const mo = new MutationObserver(check);
    mo.observe(el, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const presentKey = present.join(' ');
  useEffect(() => {
    if (!present.length) return;
    setActive((a) => (a && present.includes(a) ? a : present[0]));
    const io = new IntersectionObserver(
      (entries) => {
        const top = entries
          .filter((e) => e.isIntersecting)
          .sort((x, y) => x.boundingClientRect.top - y.boundingClientRect.top)[0];
        if (top) setActive(top.target.id);
      },
      { rootMargin: '-110px 0px -55% 0px' },
    );
    present.forEach((id) => {
      const x = document.getElementById(id);
      if (x) io.observe(x);
    });
    return () => io.disconnect();
  }, [presentKey]); // eslint-disable-line react-hooks/exhaustive-deps
  return { present, active, setActive };
}

/** The titled sections (SettingsSection) a page shows, in order: two or more make a list. */
function useFoundSections(on: boolean, root: RefObject<HTMLElement | null>) {
  const [found, setFound] = useState<SideNavItem[]>([]);
  useEffect(() => {
    const el = root.current;
    if (!on || !el) return;
    const scan = () => {
      const seen = new Set<string>();
      const next: SideNavItem[] = [];
      el.querySelectorAll<HTMLElement>('section[data-nav][id]').forEach((x) => {
        if (seen.has(x.id) || x.parentElement?.closest('section[data-nav]')) return;
        seen.add(x.id);
        next.push({ label: x.dataset.nav!, anchor: x.id });
      });
      const items = next.length >= 2 ? next : [];
      setFound((f) => (JSON.stringify(f) === JSON.stringify(items) ? f : items));
    };
    scan();
    const mo = new MutationObserver(scan);
    mo.observe(el, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [on]); // eslint-disable-line react-hooks/exhaustive-deps
  return found;
}

export function SideNavLayout({
  label,
  groups,
  autoSections = false,
  children,
}: {
  label: string;
  groups: SideNavGroup[];
  /** List the page's titled sections under its item (unless the page lists its own). */
  autoSections?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation('common');
  const { pathname } = useLocation();
  const [own, setSub] = useState<SideNavItem[] | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const found = useFoundSections(autoSections, content);
  const sub = own ?? (found.length ? found : null);
  const anchors = [...groups.flatMap((g) => g.items), ...(sub ?? [])]
    .map((i) => i.anchor)
    .filter((x): x is string => !!x);
  const spy = useSectionSpy(anchors, content);
  // An anchor is listed once its section is on the page.
  const listed = (i: SideNavItem) => !i.anchor || spy.present.includes(i.anchor);
  const shown = groups.map((g) => ({ ...g, items: g.items.filter(listed) })).filter((g) => g.items.length);
  const isActive = (it: SideNavItem) => (it.anchor ? spy.active === it.anchor : routeActive(pathname, it));
  const go = (id: string) => {
    spy.setActive(id);
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const baseId = useId();
  const row = useScrollRow<HTMLDivElement>();

  const item = (it: SideNavItem, cls: string, inner: ReactNode) =>
    it.to ? (
      <Link key={it.to} to={it.to} className={cls} aria-current={isActive(it) ? 'page' : undefined}>
        {inner}
      </Link>
    ) : (
      <button
        key={it.anchor}
        type="button"
        className={cls}
        aria-current={isActive(it) ? 'location' : undefined}
        onClick={() => go(it.anchor!)}
      >
        {inner}
      </button>
    );
  const dot = (it: SideNavItem) =>
    it.dot && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warn)]" title={t('sideNav.unsaved')} />;

  // Wide: the list on the left. Nested: a page's own sections under its item.
  const sideItem = (it: SideNavItem, nested = false) => {
    const on = isActive(it);
    const cls = `relative flex w-full items-center justify-between gap-2 rounded-r-control-sm text-left transition hover:bg-surface-0 focus-visible:text-[var(--text)] ${
      nested ? 'py-1 pr-2 pl-6 text-[13px]' : 'py-1.5 pr-2 pl-3.5 text-sm'
    } ${on ? `text-[var(--text)]${nested ? '' : ' font-medium'}` : 'text-muted hover:text-[var(--text)]'}`;
    return item(
      it,
      cls,
      <>
        {on && !nested && (
          <span
            aria-hidden
            className="absolute top-1/2 -left-px h-4 w-0.5 -translate-y-1/2 rounded-full bg-[var(--accent-line)] shadow-[0_0_8px_color-mix(in_srgb,var(--accent)_var(--glow-strength),transparent)]"
          />
        )}
        <span className="min-w-0 truncate">{it.label}</span>
        {dot(it)}
      </>,
    );
  };
  // Narrow: one row of text tabs, the active one underlined.
  const rowItem = (it: SideNavItem) => {
    const on = isActive(it);
    return item(
      it,
      `relative inline-flex shrink-0 items-center gap-1.5 py-2.5 text-sm whitespace-nowrap transition ${on ? 'font-medium text-[var(--text)]' : 'text-muted hover:text-[var(--text)]'}`,
      <>
        {it.label}
        {dot(it)}
        {on && (
          <span aria-hidden className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-[var(--accent-line)]" />
        )}
      </>,
    );
  };

  return (
    <SubNavCtx.Provider value={setSub}>
      <div className="lg:grid lg:grid-cols-[12.5rem_minmax(0,1fr)] lg:gap-10 xl:gap-12">
        <nav aria-label={label} className="hidden lg:block">
          <div className="sticky top-24 max-h-[calc(100vh-7rem)] space-y-6 overflow-y-auto pb-4 [scrollbar-width:none]">
            {shown.map((g, gi) => (
              <div key={g.label ?? gi} className="space-y-2">
                {g.label && (
                  <div id={`${baseId}-${gi}`} className="eyebrow">
                    {g.label}
                  </div>
                )}
                <ul className="border-l border-[var(--line)]" aria-labelledby={g.label ? `${baseId}-${gi}` : undefined}>
                  {g.items.map((it) => (
                    <li key={it.to ?? it.anchor}>
                      {sideItem(it)}
                      {!!sub?.length && routeActive(pathname, it) && (
                        <ul aria-label={t('sideNav.sections', { label: it.label })} className="pb-1">
                          {sub.filter(listed).map((x) => (
                            <li key={x.anchor}>{sideItem(x, true)}</li>
                          ))}
                        </ul>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </nav>
        <nav aria-label={label} className="-mx-3 mb-6 border-b border-[var(--line)] sm:-mx-4 lg:hidden">
          <div
            ref={row.ref}
            style={row.style}
            className="flex items-center gap-5 overflow-x-auto px-3 [scrollbar-width:none] sm:px-4 [&::-webkit-scrollbar]:hidden"
          >
            {shown.map((g, gi) => [
              gi > 0 && <span key={`sep-${gi}`} aria-hidden className="h-4 w-px shrink-0 bg-[var(--line-strong)]" />,
              ...g.items.map(rowItem),
            ])}
          </div>
        </nav>
        <InSideNav.Provider value>
          <div ref={content} className="min-w-0">
            {children}
          </div>
        </InSideNav.Provider>
      </div>
    </SubNavCtx.Provider>
  );
}

export function CopyField({
  value,
  secret = false,
  onReveal,
}: {
  value: string | null;
  secret?: boolean;
  onReveal?: () => Promise<void>;
}) {
  const { t } = useTranslation('common');
  const [busy, setBusy] = useState(false);
  const hidden = secret && value === null;
  return (
    <div className="flex items-center gap-2">
      <code className="min-w-0 flex-1 truncate rounded-control border border-line bg-code px-3 py-2 font-mono text-xs text-[var(--text)]/90">
        {hidden ? '••••••••••••••••••••••••••••••••' : value}
      </code>
      {hidden && onReveal ? (
        <Button
          loading={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onReveal();
            } finally {
              setBusy(false);
            }
          }}
        >
          {t('actions.show')}
        </Button>
      ) : (
        <CopyButton value={value ?? ''} />
      )}
    </div>
  );
}

/** A "Copy" button that says "Copied" for a moment. */
export function CopyButton({
  value,
  label,
  variant = 'secondary',
  className = '',
}: {
  value: string | (() => string);
  /** Defaults to "Copy". */
  label?: string;
  variant?: BtnVariant;
  className?: string;
}) {
  const { t } = useTranslation('common');
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant={variant}
      className={className}
      onClick={async () => {
        const text = typeof value === 'function' ? value() : value;
        if (!text) return;
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? t('actions.copied') : (label ?? t('actions.copy'))}
    </Button>
  );
}

const EYE =
  'M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12zM12 14.75a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5z';
const EYE_OFF =
  'M3 3l18 18M10.6 5.6A9.6 9.6 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-2.9 3.7M6.6 6.6C3.9 8.3 2.5 12 2.5 12s3.5 6.5 9.5 6.5c1.6 0 3-.4 4.2-1M9.9 9.9a2.75 2.75 0 0 0 3.9 3.9';

/**
 * A secret that is not a login password (API keys, tokens, SMTP and webhook
 * secrets, env values): a text input masked with CSS (.secret-masked), not
 * type="password". Browsers treat password fields as a login form (Firefox
 * offers to save the panel password on route changes and may autofill it
 * into them); password managers are told to keep out. The eye shows the value.
 */
export function SecretInput({
  value,
  onChange,
  className = '',
  inputClassName = '',
  revealable = true,
  ...rest
}: {
  value: string;
  onChange: (v: string) => void;
  /** Classes of the wrapper (width, flex). */
  className?: string;
  /** Classes of the input itself (font, size). */
  inputClassName?: string;
  revealable?: boolean;
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type' | 'className'>) {
  const { t } = useTranslation('common');
  const [shown, setShown] = useState(false);
  return (
    <span className={`relative block min-w-0 ${className}`}>
      <input
        {...rest}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        data-1p-ignore=""
        data-lpignore="true"
        data-bwignore=""
        data-form-type="other"
        className={`${shown || !value ? '' : 'secret-masked'} ${revealable ? '!pr-10' : ''} ${inputClassName}`}
      />
      {revealable && (
        <button
          type="button"
          onClick={() => setShown(!shown)}
          disabled={rest.disabled}
          aria-label={shown ? t('secret.hideValue') : t('secret.showValue')}
          aria-pressed={shown}
          title={shown ? t('actions.hide') : t('actions.show')}
          className="absolute top-1/2 right-1.5 grid h-7 w-7 -translate-y-1/2 place-items-center rounded-control-sm text-muted transition outline-none hover:bg-surface-3 hover:text-strong focus-visible:ring-4 focus-visible:ring-[var(--focus-ring)] disabled:opacity-40"
        >
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.7}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden
          >
            <path d={shown ? EYE_OFF : EYE} />
          </svg>
        </button>
      )}
    </span>
  );
}

export function Modal({
  open,
  onClose,
  title,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}) {
  const { t } = useTranslation('common');
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  // Rendered at the page root: glass (backdrop-filter) and animated ancestors
  // would otherwise become the box a fixed element is placed in.
  return createPortal(
    // Phones: a sheet from the bottom that can grow to the full height; the
    // body scrolls, the title and close button stay.
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-overlay backdrop-blur-sm sm:items-center sm:p-4"
      onMouseDown={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="glass-strong rise flex max-h-[100dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-sheet sm:max-h-[88vh] sm:rounded-sheet"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 px-5 pt-5 pb-1 sm:px-6">
          <div className="min-w-0 text-lg font-semibold tracking-tight break-words">{title}</div>
          <button
            className="grid h-8 w-8 shrink-0 place-items-center rounded-control-sm text-muted transition hover:bg-surface-4 hover:text-strong"
            onClick={onClose}
            aria-label={t('actions.close')}
          >
            ✕
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-3 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-6">
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}

// A question before an action (delete, remove, turn off): the panel's own
// dialog instead of the browser's confirm(). `if (await ask({...}))` goes on
// when confirmed. ConfirmHost (mounted once in App.tsx) shows it.
export type AskOptions = {
  title: string;
  body?: ReactNode;
  /** The confirm button's text (default "Confirm"). */
  confirm?: string;
  /** false: an ordinary action (primary button) rather than a destructive one. */
  danger?: boolean;
};
let askHandler: ((o: AskOptions) => Promise<boolean>) | null = null;
export function ask(o: AskOptions): Promise<boolean> {
  if (askHandler) return askHandler(o);
  return Promise.resolve(
    window.confirm([o.title, typeof o.body === 'string' ? o.body : ''].filter(Boolean).join('\n\n')),
  );
}
/**
 * Start / restart / stop of a project, app or service, at the right of its
 * page header (beside the name). Only the actions that make sense now are
 * shown; stopping asks first. `path` is the resource's actions endpoint
 * (POST <path>/<action>).
 */
export function RunActions({
  path,
  running,
  stopped,
  busy = false,
  restart = true,
  kind,
  noun,
  stopNote,
  onDone,
}: {
  path: string;
  running: boolean;
  stopped: boolean;
  /** Something is in progress (creating, deploying…): nothing can be pressed. */
  busy?: boolean;
  restart?: boolean;
  /** What is stopped, for the stop question ("Stop this project?"). */
  kind?: 'project' | 'app' | 'service';
  /** @deprecated Use `kind`. A translated noun for "Stop {{noun}}?". */
  noun?: string;
  /** What stopping means for it (defaults to "uses no memory; its data is kept"). */
  stopNote?: string;
  onDone: () => void;
}) {
  const { t } = useTranslation('common');
  const [doing, setDoing] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const act = async (a: 'start' | 'restart' | 'stop') => {
    if (a === 'stop') {
      const ok = await ask({
        title: kind ? t(`runActions.stopTitle.${kind}`) : t('runActions.stopTitleNoun', { noun: noun ?? '' }),
        body: stopNote ?? t('runActions.stopNote'),
        confirm: t('actions.stop'),
      });
      if (!ok) return;
    }
    setDoing(a);
    setErr(null);
    try {
      await api(`${path}/${a}`, { method: 'POST' });
      onDone();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setDoing(null);
    }
  };
  const off = busy || doing !== null;
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {stopped && (
          <Button variant="primary" onClick={() => act('start')} loading={doing === 'start'} disabled={off}>
            {t('actions.start')}
          </Button>
        )}
        {running && restart && (
          <Button onClick={() => act('restart')} loading={doing === 'restart'} disabled={off}>
            {t('actions.restart')}
          </Button>
        )}
        {running && (
          <Button onClick={() => act('stop')} loading={doing === 'stop'} disabled={off}>
            {t('actions.stop')}
          </Button>
        )}
      </div>
      {err && <div className="max-w-sm text-right text-xs text-[var(--bad-text)]">{err}</div>}
    </div>
  );
}

export function ConfirmHost() {
  const { t } = useTranslation('common');
  const [cur, setCur] = useState<AskOptions | null>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);
  useEffect(() => {
    askHandler = (o) =>
      new Promise<boolean>((resolve) => {
        resolver.current?.(false);
        resolver.current = resolve;
        setCur(o);
      });
    return () => {
      askHandler = null;
    };
  }, []);
  const close = (ok: boolean) => {
    setCur(null);
    resolver.current?.(ok);
    resolver.current = null;
  };
  return (
    <Modal open={!!cur} onClose={() => close(false)} title={cur?.title ?? ''}>
      {cur && (
        <div className="space-y-5">
          {cur.body && <div className="text-sm leading-relaxed text-muted">{cur.body}</div>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" onClick={() => close(false)}>
              {t('actions.cancel')}
            </Button>
            <Button
              type="button"
              autoFocus
              variant={cur.danger === false ? 'primary' : 'danger'}
              onClick={() => close(true)}
            >
              {cur.confirm ?? t('actions.confirm')}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

/** Ask before leaving the page (reload, closing the tab) while `on`. */
export function useLeaveWarning(on: boolean) {
  useEffect(() => {
    if (!on) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [on]);
}

/**
 * Sticky bar at the bottom of the viewport while a form has unsaved changes
 * (and for a few seconds after a save). Rendered at the page root, like
 * Modal. Save submits the form `formId` or calls `onSave`; `alt` is a
 * second way to save beside it (e.g. "Save only" next to "Save and
 * deploy"). Leaving the page with unsaved changes asks first.
 */
export function SaveBar({
  dirty,
  busy,
  error,
  saved,
  changed = [],
  formId,
  onSave,
  saveLabel,
  saveDisabled = false,
  alt,
  onReset,
}: {
  dirty: boolean;
  busy: boolean;
  error: string | null;
  saved: string | null;
  /** What changed, shown under the title ("Source · Advanced", variable names…). */
  changed?: string[];
  formId?: string;
  onSave?: () => void;
  /** Defaults to "Save". */
  saveLabel?: string;
  saveDisabled?: boolean;
  alt?: { label: string; onClick: () => void };
  onReset: () => void;
}) {
  const { t } = useTranslation('common');
  useLeaveWarning(dirty);
  const [shownSaved, setShownSaved] = useState<string | null>(saved);
  useEffect(() => {
    setShownSaved(saved);
    if (!saved) return;
    const t = setTimeout(() => setShownSaved(null), 4000);
    return () => clearTimeout(t);
  }, [saved]);
  // While the bar is up the page gets room below, so it never covers the last fields.
  const shown = dirty || !!shownSaved;
  useEffect(() => {
    if (!shown) return;
    document.body.style.paddingBottom = '6rem';
    return () => {
      document.body.style.paddingBottom = '';
    };
  }, [shown]);
  if (!shown) return null;
  return createPortal(
    <div className="pointer-events-none fixed inset-x-0 bottom-0 z-40 flex justify-center px-3 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-4">
      <div className="glass-strong rise pointer-events-auto flex w-full max-w-2xl flex-wrap items-center gap-x-4 gap-y-2 rounded-card px-4 py-3 shadow-[var(--shadow-float)] sm:px-5">
        {dirty ? (
          <>
            <div className="min-w-0 flex-1 basis-44">
              <div className="flex items-center gap-2 text-sm font-medium">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warn)] shadow-[0_0_10px_color-mix(in_srgb,var(--warn)_var(--glow-strength),transparent)]" />
                {t('saveBar.unsaved')}
              </div>
              {error ? (
                <div className="text-xs text-[var(--bad-text)]">{error}</div>
              ) : (
                changed.length > 0 && <div className="truncate text-xs text-muted">{changed.join(' · ')}</div>
              )}
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" onClick={onReset} disabled={busy}>
                {t('actions.cancel')}
              </Button>
              {alt && (
                <Button type="button" onClick={alt.onClick} disabled={busy || saveDisabled}>
                  {alt.label}
                </Button>
              )}
              <Button
                type={formId ? 'submit' : 'button'}
                form={formId}
                onClick={formId ? undefined : onSave}
                variant="primary"
                loading={busy}
                disabled={saveDisabled}
              >
                {saveLabel ?? t('actions.save')}
              </Button>
            </div>
          </>
        ) : (
          <div className="flex items-center gap-2 text-sm">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)] shadow-[0_0_10px_color-mix(in_srgb,var(--accent)_var(--glow-strength),transparent)]" />
            {shownSaved}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  hint,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  hint?: string;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3">
      <input type="checkbox" className="peer sr-only" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span
        className={`relative mt-0.5 h-[22px] w-[38px] shrink-0 rounded-full border transition peer-focus-visible:ring-4 peer-focus-visible:ring-[var(--focus-ring)] ${
          checked
            ? 'border-transparent bg-[var(--accent)] shadow-[0_0_18px_-4px_color-mix(in_srgb,var(--accent)_var(--glow-strength),transparent)]'
            : 'border-[var(--line-strong)] bg-surface-2'
        }`}
      >
        <span
          className={`absolute top-[2px] h-4 w-4 rounded-full transition-all ${checked ? 'left-[18px] bg-[var(--accent-ink)]' : 'left-[3px] bg-[var(--knob)] shadow-[var(--knob-shadow)]'}`}
        />
      </span>
      <span>
        <span className="block text-sm font-medium">{label}</span>
        {hint && <span className="block text-xs text-muted">{hint}</span>}
      </span>
    </label>
  );
}

/** An on/off switch without its own text (the row around it names it via `label`). */
export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative h-[22px] w-[38px] shrink-0 rounded-full border transition outline-none focus-visible:ring-4 focus-visible:ring-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-40 ${
        checked
          ? 'border-transparent bg-[var(--accent)] shadow-[0_0_18px_-4px_color-mix(in_srgb,var(--accent)_var(--glow-strength),transparent)]'
          : 'border-[var(--line-strong)] bg-surface-2'
      }`}
    >
      <span
        className={`absolute top-[2px] h-4 w-4 rounded-full transition-all ${checked ? 'left-[18px] bg-[var(--accent-ink)]' : 'left-[3px] bg-[var(--knob)] shadow-[var(--knob-shadow)]'}`}
      />
    </button>
  );
}

/** A small choice chip (presets, filters, a server to pick): one look everywhere. */
export function chipClass(on: boolean) {
  return `inline-flex items-center gap-1.5 rounded-pill border px-3 py-1 text-xs transition disabled:cursor-not-allowed disabled:opacity-40 ${
    on
      ? 'border-[var(--accent-line)]/60 bg-[var(--accent)]/10 text-[var(--text)]'
      : 'border-line text-muted hover:border-[var(--line-strong)] hover:text-strong'
  }`;
}

// One choice out of a few, as cards (radio group): arrow keys move and
// select, Tab enters at the selected card. `value` may match no option
// (nothing selected, e.g. a custom setting).
export type OptionCard<T extends string = string> = {
  id: T;
  label: ReactNode;
  hint?: ReactNode;
  tag?: string;
  disabled?: boolean;
};
const OPTION_GRID = {
  1: 'grid gap-2',
  2: 'grid gap-2 sm:grid-cols-2',
  3: 'grid gap-2 sm:grid-cols-3',
  4: 'grid grid-cols-2 gap-2 sm:grid-cols-4',
} as const;
export function OptionCards<T extends string>({
  label,
  options,
  value,
  onChange,
  columns = 1,
  disabled = false,
  compact = false,
}: {
  label: string;
  options: OptionCard<T>[];
  value: T | '' | null;
  onChange: (v: T) => void;
  columns?: keyof typeof OPTION_GRID;
  disabled?: boolean;
  compact?: boolean;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const usable = (i: number) => !disabled && !options[i].disabled;
  const current = options.findIndex((o) => o.id === value);
  const tabStop = current >= 0 && usable(current) ? current : options.findIndex((_, i) => usable(i));
  const move = (from: number, step: number) => {
    for (let k = 1; k <= options.length; k++) {
      const i = (from + step * k + options.length * k) % options.length;
      if (usable(i)) {
        refs.current[i]?.focus();
        onChange(options[i].id);
        return;
      }
    }
  };
  const onKey = (e: ReactKeyboardEvent<HTMLButtonElement>, i: number) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (step) {
      e.preventDefault();
      move(i, step);
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      move(e.key === 'Home' ? -1 : options.length, e.key === 'Home' ? 1 : -1);
    }
  };
  return (
    <div role="radiogroup" aria-label={label} aria-disabled={disabled || undefined} className={OPTION_GRID[columns]}>
      {options.map((o, i) => {
        const on = i === current;
        return (
          <button
            key={o.id}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={on}
            disabled={!usable(i)}
            tabIndex={i === tabStop ? 0 : -1}
            onClick={() => onChange(o.id)}
            onKeyDown={(e) => onKey(e, i)}
            className={`flex w-full items-start gap-3 border text-left transition outline-none focus-visible:ring-4 focus-visible:ring-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-50 ${
              // Compact cards sit in a form row with inputs: they take the control corner.
              compact ? 'rounded-control px-3 py-2' : 'rounded-inner px-3.5 py-3'
            } ${on ? 'border-[var(--accent-line)]/60 bg-[var(--accent)]/10' : 'border-line hover:border-[var(--line-strong)] hover:bg-surface-0'}`}
          >
            <span
              aria-hidden
              className={`mt-[3px] grid h-4 w-4 shrink-0 place-items-center rounded-full border transition ${on ? 'border-[var(--accent-line)]' : 'border-[var(--line-strong)]'}`}
            >
              <span
                className={`h-2 w-2 rounded-full transition ${on ? 'bg-[var(--accent)] shadow-[0_0_8px_color-mix(in_srgb,var(--accent)_var(--glow-strength),transparent)]' : 'bg-transparent'}`}
              />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-baseline gap-x-1.5 text-sm font-medium">
                {o.label}
                {o.tag && <span className="text-xs font-normal text-muted">({o.tag})</span>}
              </span>
              {o.hint && <span className="mt-0.5 block text-xs text-muted">{o.hint}</span>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function usePoll<T>(fn: () => Promise<T>, ms: number, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const run = async () => {
      try {
        const d = await fn();
        if (alive) {
          setData(d);
          setError(null);
        }
      } catch (e) {
        if (alive) setError(errorText(e));
      }
      if (alive && ms > 0) timer = setTimeout(run, ms);
    };
    run();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { data, error, reload: () => setTick((t) => t + 1), setData };
}

// Entity card (projects, apps, services): identity colour glow, big thin
// number, status in the corner.
export const KIND_COLOR = { supabase: '#338ced', app: '#e76624', service: '#00a888' } as const;

// One-click templates come in two kinds. A template with category "app"
// (Umami, Plausible, Uptime Kuma…) is a ready-made web app: the panel lists
// it with the apps and opens it under /apps/ready/<slug>. Every other
// category (databases, queues, caches, storage…) is a service: infrastructure
// the apps use behind the scenes, under Services. A new template lands in the
// right place by its service.json alone.
export const isReadyApp = (x: { category?: string | null } | null | undefined) => x?.category === 'app';
export const readyAppPath = (slug: string) => `/apps/ready/${slug}`;
export const servicePath = (x: { slug: string; category?: string | null }) =>
  isReadyApp(x) ? readyAppPath(x.slug) : `/services/${x.slug}`;
/** The small "ready-made" badge on a ready-made app. */
export function ReadyBadge() {
  const { t } = useTranslation('common');
  return (
    <span
      className="rounded-pill border border-[var(--line)] bg-surface-2 px-2 py-1 text-[11px] text-[var(--text)]/80"
      title={t('readyBadge.title')}
    >
      {t('readyBadge.label')}
    </span>
  );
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

export function KindIcon({ kind, size = 16 }: { kind: 'supabase' | 'app' | 'service'; size?: number }) {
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
  if (kind === 'supabase')
    return (
      <svg {...p}>
        <path d="M13 3 5 14h7l-1 7 8-11h-7z" />
      </svg>
    );
  if (kind === 'app')
    return (
      <svg {...p}>
        <rect x="3" y="5" width="18" height="14" rx="3" />
        <path d="M3 9h18" />
      </svg>
    );
  return (
    <svg {...p}>
      <ellipse cx="12" cy="6" rx="7" ry="3" />
      <path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3" />
    </svg>
  );
}

/** Memory as [number, unit] for the big number of an entity card; ['—', ''] for none. */
export const splitMem = (b: number | null | undefined): [string, string] => (b ? memParts(b) : ['—', '']);

/** "Which server" for a new app or service; renders nothing on a single-server Hangar. */
// A member with a quota sees only the servers it allows (mainAllowed false:
// "" means "the first allowed one", which the server picks).
export function ServerPicker({
  value,
  onChange,
  hint,
}: {
  value: string;
  onChange: (v: string) => void;
  hint?: string;
}) {
  const { t } = useTranslation('common');
  const { data } = usePoll(
    () =>
      api<{
        main: string;
        mainNamed?: boolean;
        mainAllowed?: boolean;
        servers: { name: string; online: boolean; arch: string | null }[];
      }>('/servers/choices'),
    0,
  );
  const mainAllowed = data?.mainAllowed !== false;
  useEffect(() => {
    if (data && !mainAllowed && !value && data.servers.some((s) => s.online))
      onChange(data.servers.find((s) => s.online)!.name);
  }, [data, mainAllowed, value, onChange]);
  if (!data?.servers.length || (!mainAllowed && data.servers.length < 2)) return null;
  const opts = [
    ...(mainAllowed
      ? [{ name: '', label: data.mainNamed === false ? t('serverPicker.main') : data.main, online: true }]
      : []),
    ...data.servers.map((s) => ({
      name: s.name,
      label: `${s.name}${s.arch ? ` · ${s.arch === 'arm64' ? 'ARM' : s.arch === 'x64' ? 'x86' : s.arch}` : ''}`,
      online: s.online,
    })),
  ];
  return (
    <Field label={t('serverPicker.label')} hint={hint} group>
      <div className="flex flex-wrap gap-1.5">
        {opts.map((o) => (
          <button
            key={o.name || 'main'}
            type="button"
            disabled={!o.online}
            onClick={() => onChange(o.name)}
            className={chipClass(value === o.name)}
          >
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: o.online ? 'var(--ok)' : 'var(--bad)' }} />
            {o.label}
          </button>
        ))}
      </div>
    </Field>
  );
}

// A "⋯" button with a small menu (moved here from Addresses: used on several pages).
export type MenuItem = { label: ReactNode; onClick?: () => void; href?: string; danger?: boolean } | null;

/** A "⋯" button with a small menu (rendered at the page root, so cards never clip it). */
export function Menu({ label, items, disabled = false }: { label: string; items: MenuItem[]; disabled?: boolean }) {
  const [pos, setPos] = useState<{ top: number; right: number; up: boolean } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const list = items.filter((x): x is NonNullable<MenuItem> => !!x);
  const close = () => setPos(null);
  useEffect(() => {
    if (!pos) return;
    const onDown = (e: MouseEvent) =>
      !box.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node) && close();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        close();
        btn.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [pos]);
  useLayoutEffect(() => {
    if (pos) box.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [pos]);
  const open = () => {
    const r = btn.current!.getBoundingClientRect();
    const up = r.bottom + 44 * list.length + 16 > window.innerHeight;
    setPos({ top: up ? r.top - 6 : r.bottom + 6, right: Math.max(8, window.innerWidth - r.right), up });
  };
  const move = (e: ReactKeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const els = [...(box.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const i = els.indexOf(document.activeElement as HTMLElement);
    els[(i + (e.key === 'ArrowDown' ? 1 : -1) + els.length) % els.length]?.focus();
  };
  const cls = (danger?: boolean) =>
    `block w-full rounded-row px-3 py-2 text-left text-sm outline-none hover:bg-surface-3 focus-visible:bg-surface-3 ${danger ? 'text-[var(--bad-strong)]' : ''}`;
  return (
    <>
      <button
        ref={btn}
        type="button"
        disabled={disabled}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={!!pos}
        onClick={() => (pos ? close() : open())}
        className="grid h-8 w-8 shrink-0 place-items-center rounded-control-sm text-muted transition hover:bg-surface-3 hover:text-strong disabled:opacity-40"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
          <circle cx="5" cy="12" r="1.8" />
          <circle cx="12" cy="12" r="1.8" />
          <circle cx="19" cy="12" r="1.8" />
        </svg>
      </button>
      {pos &&
        createPortal(
          <div
            ref={box}
            role="menu"
            aria-label={label}
            onKeyDown={move}
            className="glass-strong rise fixed z-50 min-w-48 rounded-panel p-1.5"
            style={{ right: pos.right, ...(pos.up ? { bottom: window.innerHeight - pos.top } : { top: pos.top }) }}
          >
            {list.map((it, i) =>
              it.href ? (
                <a
                  key={i}
                  role="menuitem"
                  href={it.href}
                  target="_blank"
                  rel="noreferrer"
                  className={cls(it.danger)}
                  onClick={close}
                >
                  {it.label}
                </a>
              ) : (
                <button
                  key={i}
                  role="menuitem"
                  type="button"
                  className={cls(it.danger)}
                  onClick={() => {
                    close();
                    it.onClick?.();
                  }}
                >
                  {it.label}
                </button>
              ),
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
