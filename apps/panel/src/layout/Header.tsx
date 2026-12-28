// The top bar. Wide screens: logo, the menu as one pill row in the middle,
// search and the account menu. Narrow screens: logo, the current section and
// a menu button that opens a drawer with every item, search and the account.
import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Link, NavLink, useLocation, useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';
import { api } from '../lib/api.ts';
import { useAppState } from '../lib/app-state.ts';
import { Logo } from '../components/ui/index.ts';
import { ThemeSwitch } from '../lib/theme.tsx';
import { LanguageSwitch } from '../i18n/LanguageSwitch.tsx';

type NavKey = 'overview' | 'supabase' | 'apps' | 'services' | 'domains' | 'settings';
type NavItem = { to: string; key: NavKey; end?: boolean; adminOnly?: boolean; also?: string[] };

// `key`: the label (nav:items.<key>). `also`: other paths that belong to the
// item (for the section name and the highlighted row in the drawer).
export const NAV: NavItem[] = [
  { to: '/', key: 'overview', end: true, adminOnly: true, also: ['/groups/'] },
  { to: '/supabase', key: 'supabase', also: ['/projects/', '/migrate'] },
  { to: '/apps', key: 'apps', also: ['/vpn/'] },
  { to: '/services', key: 'services' },
  { to: '/domains', key: 'domains' },
  { to: '/settings', key: 'settings' },
];

const navFor = (role: string | undefined) => NAV.filter((n) => !n.adminOnly || role === 'admin');

/** The section the path is in: a menu item's key, 'account', or null. */
function sectionOf(path: string, items: NavItem[]): NavKey | 'account' | null {
  if (path.startsWith('/account')) return 'account';
  const hit = items.find(
    (n) =>
      (n.end ? path === n.to : path === n.to || path.startsWith(`${n.to}/`)) || n.also?.some((a) => path.startsWith(a)),
  );
  return hit?.key ?? null;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

function SearchIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      aria-hidden
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

function Avatar({ email, size = 40 }: { email: string; size?: number }) {
  return (
    <span
      className="grid shrink-0 place-items-center rounded-full bg-gradient-to-br from-[#e9ff9e] to-[#7fb51e] text-[13px] font-bold text-black shadow-[var(--shadow-avatar)]"
      style={{ width: size, height: size }}
      aria-hidden
    >
      {email.slice(0, 2).toUpperCase()}
    </span>
  );
}

function useLogout() {
  const { refresh } = useAppState();
  const navigate = useNavigate();
  return async () => {
    await api('/logout', { method: 'POST' }).catch(() => {});
    await refresh();
    navigate('/login');
  };
}

export function Header({ frame, onSearch }: { frame: string; onSearch: () => void }) {
  const { t } = useTranslation('nav');
  const { state } = useAppState();
  const location = useLocation();
  const user = state.user!;
  const items = navFor(user.role);
  const [drawer, setDrawer] = useState(false);
  const section = sectionOf(location.pathname, items);
  const pill = ({ isActive }: { isActive: boolean }) =>
    `whitespace-nowrap rounded-control-sm px-4 py-2 text-[13.5px] transition ${
      isActive
        ? 'bg-tab text-tab-ink font-semibold shadow-[var(--tab-active-shadow)]'
        : 'text-[var(--text)]/60 hover:text-[var(--text)] hover:bg-surface-2'
    }`;
  return (
    <header className="sticky top-0 z-40 bg-gradient-to-b from-[var(--bg)] via-[var(--bg)]/85 to-transparent px-3 pt-3 pb-3 sm:px-4 lg:px-8 lg:pt-4">
      {/* Wide: three columns, the outer two equal, so the menu sits exactly in the middle. */}
      <div className={`${frame} hidden grid-cols-[1fr_auto_1fr] items-center gap-3 lg:grid`}>
        <Link to="/" className="flex shrink-0 items-center gap-2.5 justify-self-start pr-2">
          <Logo size={32} />
          <span className="text-[15px] font-semibold tracking-tight">{state.orgName}</span>
        </Link>
        <nav
          aria-label={t('header.mainMenu')}
          className="glass flex min-w-0 items-center gap-0.5 justify-self-center rounded-control p-1"
        >
          {items.map((n) => (
            <NavLink key={n.to} to={n.to} end={n.end} className={pill}>
              {t(`items.${n.key}`)}
            </NavLink>
          ))}
        </nav>
        <div className="flex items-center gap-3 justify-self-end">
          <button
            onClick={onSearch}
            className="glass flex shrink-0 items-center gap-3 rounded-control py-2 pr-2 pl-4 text-[13px] text-muted transition hover:text-[var(--text)]"
          >
            <SearchIcon />
            {t('header.search')}
            <kbd className="rounded-code border border-[var(--line)] bg-surface-2 px-2 py-0.5 font-sans text-[11px]">
              ⌘K
            </kbd>
          </button>
          <AccountMenu />
        </div>
      </div>

      {/* Narrow: logo, where you are, search and the menu button. */}
      <div className="flex items-center gap-2 lg:hidden">
        <Link to="/" className="flex shrink-0 items-center" aria-label={t('header.home', { org: state.orgName })}>
          <Logo size={34} />
        </Link>
        <div className="min-w-0 flex-1 truncate pl-1 text-[15px] font-semibold tracking-tight">
          {section ? t(`items.${section}`) : state.orgName}
        </div>
        <button
          onClick={onSearch}
          className="glass grid h-10 w-10 shrink-0 place-items-center rounded-control text-muted transition hover:text-[var(--text)]"
          aria-label={t('header.searchLabel')}
        >
          <SearchIcon size={16} />
        </button>
        <MobileMenu open={drawer} setOpen={setDrawer} items={items} onSearch={onSearch} />
      </div>
    </header>
  );
}

function AccountMenu() {
  const { t } = useTranslation(['nav', 'common']);
  const { state } = useAppState();
  const user = state.user!;
  const location = useLocation();
  const logout = useLogout();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => setOpen(false), [location.pathname]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div ref={box} className="relative shrink-0">
      <button
        onClick={() => setOpen((v) => !v)}
        className="block rounded-full"
        aria-label={t('accountMenu.label')}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={id}
      >
        <Avatar email={user.email} />
      </button>
      {open && (
        <div
          id={id}
          className="glass-strong rise absolute right-0 mt-2 w-64 overflow-hidden rounded-panel p-1.5 text-sm"
        >
          <div className="px-3 py-2">
            <div className="truncate font-medium">{user.email}</div>
            <div className="text-xs text-muted">{t(`common:roles.${user.role}`)}</div>
          </div>
          <div className="px-1.5 pb-1.5">
            <div className="mb-1.5 px-1.5 text-xs text-muted">{t('common:theme.label')}</div>
            <ThemeSwitch size="sm" />
          </div>
          <div className="px-1.5 pb-1.5">
            <div className="mb-1.5 px-1.5 text-xs text-muted">{t('common:language.label')}</div>
            <LanguageSwitch size="sm" />
          </div>
          <Link to="/account" className="block rounded-row px-3 py-2 hover:bg-surface-3">
            {t('accountMenu.accountAndSecurity')}
          </Link>
          <button
            className="block w-full rounded-row px-3 py-2 text-left text-[var(--bad-strong)] hover:bg-surface-3"
            onClick={logout}
          >
            {t('accountMenu.signOut')}
          </button>
        </div>
      )}
    </div>
  );
}

function MobileMenu({
  open,
  setOpen,
  items,
  onSearch,
}: {
  open: boolean;
  setOpen: (v: boolean) => void;
  items: NavItem[];
  onSearch: () => void;
}) {
  const { t } = useTranslation(['nav', 'common']);
  const { state } = useAppState();
  const user = state.user!;
  const location = useLocation();
  const logout = useLogout();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = () => setOpen(false);

  useEffect(() => setOpen(false), [location.pathname, setOpen]);
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    panel.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    const btn = trigger.current;
    return () => {
      document.body.style.overflow = prev;
      btn?.focus();
    };
  }, [open]);
  // Esc closes; Tab and Shift+Tab stay inside the drawer.
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== 'Tab' || !panel.current) return;
    const els = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (!els.length) return;
    const first = els[0];
    const last = els[els.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  const row = ({ isActive }: { isActive: boolean }) =>
    `flex items-center justify-between rounded-inner px-4 py-3 text-[15px] transition ${isActive ? 'bg-tab font-semibold text-tab-ink' : 'text-[var(--text)]/85 hover:bg-surface-2'}`;
  const isActive = (n: NavItem) => sectionOf(location.pathname, items) === n.key;

  return (
    <>
      <button
        ref={trigger}
        onClick={() => setOpen(!open)}
        className="glass grid h-10 w-10 shrink-0 place-items-center rounded-control"
        aria-label={t('header.menu')}
        aria-expanded={open}
        aria-controls={id}
      >
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          aria-hidden
        >
          <path d="M4 7h16M4 12h16M4 17h16" />
        </svg>
      </button>
      {open &&
        createPortal(
          <div className="fixed inset-0 z-[55] lg:hidden" onKeyDown={onKey}>
            <div className="absolute inset-0 bg-overlay backdrop-blur-sm" onMouseDown={close} aria-hidden />
            <div
              ref={panel}
              id={id}
              role="dialog"
              aria-modal="true"
              aria-label={t('header.menu')}
              className="glass-strong drawer-in absolute inset-y-0 right-0 flex w-[min(22rem,100%)] flex-col overflow-y-auto rounded-l-sheet p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
            >
              <div className="flex items-center justify-between gap-2 px-2 pt-1 pb-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <Logo size={30} />
                  <span className="truncate text-[15px] font-semibold tracking-tight">{state.orgName}</span>
                </div>
                <button
                  data-autofocus
                  onClick={close}
                  className="grid h-10 w-10 place-items-center rounded-control text-muted transition hover:bg-surface-4 hover:text-strong"
                  aria-label={t('header.closeMenu')}
                >
                  ✕
                </button>
              </div>
              <button
                onClick={() => {
                  close();
                  onSearch();
                }}
                className="mb-3 flex items-center gap-3 rounded-inner border border-[var(--line)] bg-surface-1 px-4 py-3 text-left text-sm text-muted"
              >
                <SearchIcon />
                {t('header.searchDrawer')}
              </button>
              <nav aria-label={t('header.mainMenu')} className="space-y-1">
                {items.map((n) => (
                  <NavLink
                    key={n.to}
                    to={n.to}
                    end={n.end}
                    className={() => row({ isActive: isActive(n) })}
                    aria-current={isActive(n) ? 'page' : undefined}
                  >
                    {t(`items.${n.key}`)}
                    <span aria-hidden className="opacity-50">
                      ›
                    </span>
                  </NavLink>
                ))}
              </nav>
              <div className="mt-auto space-y-1 border-t border-[var(--line)] pt-3">
                <div className="flex items-center gap-3 px-2 py-2">
                  <Avatar email={user.email} size={36} />
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium">{user.email}</div>
                    <div className="text-xs text-muted">{t(`common:roles.${user.role}`)}</div>
                  </div>
                </div>
                <div className="px-2 pb-2">
                  <div className="mb-1.5 text-xs text-muted">{t('common:theme.label')}</div>
                  <ThemeSwitch />
                </div>
                <div className="px-2 pb-2">
                  <div className="mb-1.5 text-xs text-muted">{t('common:language.label')}</div>
                  <LanguageSwitch />
                </div>
                <NavLink to="/account" className={row}>
                  {t('accountMenu.accountAndSecurity')}
                </NavLink>
                <button
                  className="block w-full rounded-inner px-4 py-3 text-left text-[15px] text-[var(--bad-strong)] hover:bg-surface-2"
                  onClick={logout}
                >
                  {t('accountMenu.signOut')}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
