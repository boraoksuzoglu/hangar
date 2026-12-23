// Settings pages: sections with a side navigation that follows the scrolling.

import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
  type RefObject,
} from 'react';
import { Link, useLocation } from 'react-router';
import { useTranslation } from 'react-i18next';
import { foldSearch } from '../../i18n/format.ts';
import { Card } from './Card.tsx';
import { useScrollRow } from './Tabs.tsx';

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
