// Messages inside a page: errors, hints, log output.

import { type ReactNode, type RefObject } from 'react';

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
