'use client';
// Theme and language switches for the landing page header and footer.
import { useTheme } from 'fumadocs-ui/provider/base';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { LOCALES, locales, type Locale } from '@/lib/i18n';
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

/** Links to the same page in the other languages; remembers the choice for `/`. */
export function LanguageSwitch({ lang, label }: { lang: Locale; label: string }) {
  const pathname = usePathname() ?? `/${lang}/`;
  const rest = pathname.replace(/^\/[a-z]{2}(?=\/|$)/, '');
  return (
    <nav aria-label={label} className="glass flex items-center rounded-full p-1 text-[12.5px]">
      {locales.map((l) => (
        <a
          key={l}
          href={`/${l}${rest || '/'}`}
          hrefLang={LOCALES[l].htmlLang}
          lang={LOCALES[l].htmlLang}
          aria-current={l === lang ? 'true' : undefined}
          onClick={() => {
            try {
              localStorage.setItem('hangar-site-lang', l);
            } catch {}
          }}
          className={`rounded-full px-2.5 py-1 font-semibold uppercase tracking-wide transition ${
            l === lang
              ? 'bg-[var(--tab-active-bg)] text-[var(--tab-active-text)]'
              : 'text-[var(--muted)] hover:text-[var(--text-strong)]'
          }`}
          title={LOCALES[l].name}
        >
          {l}
        </a>
      ))}
    </nav>
  );
}
