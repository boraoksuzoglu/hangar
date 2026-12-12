// A few mutually exclusive choices as a segmented radio group (theme,
// language). Arrow keys move and select; `size="sm"` fits the account menu,
// the default is for the drawer and the Account page.
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';

export type SegmentedOption<T extends string> = { id: T; label: ReactNode; icon?: string };

export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  size = 'md',
  className = '',
}: {
  /** The group's accessible name. */
  label: string;
  options: SegmentedOption<T>[];
  value: T;
  onChange: (v: T) => void;
  size?: 'sm' | 'md';
  className?: string;
}) {
  const sm = size === 'sm';
  const move = (e: ReactKeyboardEvent, i: number) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = options[(i + step + options.length) % options.length];
    onChange(next.id);
    (e.currentTarget.parentElement?.children[options.indexOf(next)] as HTMLElement | undefined)?.focus();
  };
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={`flex gap-1 rounded-control border border-[var(--line)] bg-surface-1 p-1 ${className}`}
    >
      {options.map((o, i) => {
        const on = value === o.id;
        return (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(o.id)}
            onKeyDown={(e) => move(e, i)}
            className={`flex flex-1 items-center justify-center gap-1.5 rounded-control-sm transition ${sm ? 'px-2 py-1 text-xs' : 'px-3 py-1.5 text-sm'} ${
              on
                ? 'bg-tab font-medium text-tab-ink shadow-[var(--tab-active-shadow)]'
                : 'text-muted hover:bg-surface-2 hover:text-strong'
            }`}
          >
            {o.icon && (
              <svg
                width={sm ? 13 : 15}
                height={sm ? 13 : 15}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden
              >
                <path d={o.icon} />
              </svg>
            )}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
