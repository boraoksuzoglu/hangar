// Loading, empty and failed: what a screen shows while it has no data.

import { type ReactNode } from 'react';
import { Link } from 'react-router';
import { useTranslation } from 'react-i18next';
import { Card } from './Card.tsx';
import { buttonClass, Button } from './Button.tsx';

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
