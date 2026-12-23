// Buttons.

import { type ButtonHTMLAttributes } from 'react';
import { Spinner } from './States.tsx';

export type BtnVariant = 'primary' | 'secondary' | 'danger' | 'ghost';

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
