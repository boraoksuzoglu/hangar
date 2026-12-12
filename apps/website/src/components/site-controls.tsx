'use client';
// The theme switch for the landing page header and footer.
import { useTheme } from 'fumadocs-ui/provider/base';
import { useEffect, useState } from 'react';
import { Icon } from './icons';

export function ThemeToggle({ label }: { label: string }) {
  const { resolvedTheme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const dark = !mounted || resolvedTheme !== 'light';
  return (
    <button
      type="button"
      onClick={() => setTheme(dark ? 'light' : 'dark')}
      className="glass grid h-9 w-9 place-items-center rounded-full text-[var(--muted)] transition hover:text-[var(--text-strong)]"
      aria-label={label}
      title={label}
    >
      <Icon name={dark ? 'sun' : 'moon'} size={16} />
    </button>
  );
}
