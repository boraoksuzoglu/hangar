import type { ReactNode } from 'react';
import type { Locale } from '@/lib/i18n';
import { CHANGELOG_URL, CONTRIBUTING_URL, GITHUB_URL, LICENSE_URL, SECURITY_URL } from '@/lib/site';
import type { Messages } from '@/messages';
import { BrandLogo } from '../brands';
import { CopyButton } from '../copy-button';
import { Icon } from '../icons';
import { Wordmark } from '../logo';
import { LanguageSwitch, ThemeToggle } from '../site-controls';

/** Section wrapper: an anchor, an eyebrow, a title and an optional lead. */
export function Section({
  id,
  eyebrow,
  title,
  lead,
  children,
  className = '',
}: {
  id?: string;
  eyebrow: string;
  title: string;
  lead?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      id={id}
      aria-labelledby={id ? `${id}-title` : undefined}
      className={`scroll-mt-24 py-20 sm:py-28 ${className}`}
    >
      <div className="mx-auto max-w-6xl px-5 sm:px-8">
        <p className="eyebrow">{eyebrow}</p>
        <h2
          id={id ? `${id}-title` : undefined}
          className="mt-3 max-w-3xl text-3xl font-light tracking-[-0.035em] text-[var(--text-strong)] sm:text-[44px] sm:leading-[1.08]"
        >
          {title}
        </h2>
        {lead && <p className="mt-5 max-w-2xl text-[16.5px] leading-relaxed text-[var(--muted)]">{lead}</p>}
        {children}
      </div>
    </section>
  );
}

export function Header({ lang, t }: { lang: Locale; t: Messages }) {
  const links = [
    ['#supabase', t.nav.supabase],
    ['#features', t.nav.features],
    ['#how', t.nav.how],
    ['#mcp', t.nav.mcp],
    ['#backups', t.nav.backups],
  ] as const;
  return (
    <header className="sticky top-0 z-40 bg-gradient-to-b from-[var(--bg)] via-[var(--bg)]/85 to-transparent px-3 pt-3 pb-4 sm:px-6">
      <a
        href="#main"
        className="sr-only rounded-full bg-[var(--accent)] px-4 py-2 font-semibold text-[var(--accent-ink)] focus:not-sr-only focus:absolute focus:top-3 focus:left-3 focus:z-50"
      >
        {t.nav.skip}
      </a>
      <div className="mx-auto grid max-w-6xl grid-cols-[1fr_auto] items-center gap-3 lg:grid-cols-[1fr_auto_1fr]">
        <a href={`/${lang}/`} aria-label={t.nav.home} className="justify-self-start">
          <Wordmark size={32} />
        </a>
        <nav aria-label={t.nav.label} className="glass hidden items-center gap-0.5 rounded-full p-1 lg:flex">
          {links.map(([href, label]) => (
            <a
              key={href}
              href={href}
              className="rounded-full px-4 py-2 text-[13.5px] text-[var(--text)]/65 transition hover:bg-[var(--surface-2)] hover:text-[var(--text-strong)]"
            >
              {label}
            </a>
          ))}
          <a
            href={`/${lang}/docs/`}
            className="rounded-full bg-[var(--tab-active-bg)] px-4 py-2 text-[13.5px] font-semibold text-[var(--tab-active-text)] shadow-[var(--tab-active-shadow)]"
          >
            {t.nav.docs}
          </a>
        </nav>
        <div className="flex items-center gap-2 justify-self-end">
          <a
            href={`/${lang}/docs/`}
            className="rounded-full bg-[var(--tab-active-bg)] px-3.5 py-2 text-[13px] font-semibold text-[var(--tab-active-text)] lg:hidden"
          >
            {t.nav.docs}
          </a>
          <a
            href={GITHUB_URL}
            className="glass hidden h-9 w-9 place-items-center rounded-full text-[var(--muted)] transition hover:text-[var(--text-strong)] sm:grid"
            aria-label={t.nav.github}
            title={t.nav.github}
          >
            <BrandLogo id="github" size={16} mono />
          </a>
          <LanguageSwitch lang={lang} label={t.nav.language} />
          <ThemeToggle label={t.nav.theme} />
        </div>
      </div>
    </header>
  );
}

export function Footer({ lang, t }: { lang: Locale; t: Messages }) {
  const d = (p: string) => `/${lang}/docs/${p}`;
  const cols = [
    {
      title: t.footer.docs,
      links: [
        [d(''), t.footer.links.introduction],
        [d('quick-start/'), t.footer.links.quickStart],
        [d('installation/'), t.footer.links.installation],
        [d('mcp/'), t.footer.links.mcp],
        [d('api/'), t.footer.links.api],
      ],
    },
    {
      title: t.footer.project,
      links: [
        [GITHUB_URL, t.footer.links.github],
        [CHANGELOG_URL, t.footer.links.changelog],
        [CONTRIBUTING_URL, t.footer.links.contributing],
        [SECURITY_URL, t.footer.links.security],
        [LICENSE_URL, t.footer.links.license],
      ],
    },
  ];
  return (
    <footer className="border-t border-[var(--line)]">
      <div className="mx-auto grid max-w-6xl gap-10 px-5 py-14 sm:px-8 md:grid-cols-[1.4fr_1fr_1fr]">
        <div>
          <Wordmark size={30} />
          <p className="mt-4 max-w-xs text-sm leading-relaxed text-[var(--muted)]">{t.footer.tagline}</p>
          <div className="mt-6 flex items-center gap-2">
            <LanguageSwitch lang={lang} label={t.nav.language} />
            <ThemeToggle label={t.nav.theme} />
          </div>
        </div>
        {cols.map((c) => (
          <div key={c.title}>
            <p className="eyebrow">{c.title}</p>
            <ul className="mt-4 space-y-2.5 text-sm">
              {c.links.map(([href, label]) => (
                <li key={href}>
                  <a href={href} className="text-[var(--text)]/80 transition hover:text-[var(--text-strong)]">
                    {label}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <div className="mx-auto flex max-w-6xl flex-col gap-2 border-t border-[var(--line)] px-5 py-6 text-xs text-[var(--muted)] sm:flex-row sm:justify-between sm:px-8">
        <span>{t.footer.rights}</span>
        <span>{t.open.disclaimer}</span>
      </div>
    </footer>
  );
}

/** A dark terminal-style code block with a copy button, the same in both themes' contrast rules. */
export function Terminal({
  lines,
  copyText,
  t,
  title,
}: {
  lines: ReactNode[];
  copyText: string;
  t: Messages;
  title?: string;
}) {
  return (
    <div className="glass overflow-hidden rounded-[var(--radius-inner)]">
      <div className="flex items-center justify-between gap-3 border-b border-[var(--line)] px-4 py-2">
        <div className="flex items-center gap-2">
          <span className="h-2.5 w-2.5 rounded-full bg-[var(--surface-4)]" />
          <span className="h-2.5 w-2.5 rounded-full bg-[var(--surface-4)]" />
          <span className="h-2.5 w-2.5 rounded-full bg-[var(--surface-4)]" />
          {title && <span className="ml-2 text-xs text-[var(--muted)]">{title}</span>}
        </div>
        <CopyButton text={copyText} label={t.hero.copy} done={t.hero.copied} />
      </div>
      <pre className="overflow-x-auto bg-[var(--code-bg)] px-4 py-4 font-mono text-[13px] leading-6 text-[var(--text)]">
        {lines.map((l, i) => (
          <div key={i}>{l}</div>
        ))}
      </pre>
    </div>
  );
}

export const Prompt = () => <span className="select-none text-[var(--accent-text)]">$ </span>;

export function ArrowLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      className="group inline-flex items-center gap-1.5 text-sm font-semibold text-[var(--accent-text)] transition hover:text-[var(--text-strong)]"
    >
      {children}
      <Icon name="arrow" size={16} className="transition group-hover:translate-x-0.5" />
    </a>
  );
}
