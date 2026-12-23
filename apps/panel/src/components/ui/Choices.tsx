// Switches, chips and option cards.

import { useRef, type ReactNode, type KeyboardEvent as ReactKeyboardEvent } from 'react';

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
