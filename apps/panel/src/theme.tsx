// Light / dark theme. The choice (Sistem / Açık / Koyu) is stored per browser
// in localStorage; "Sistem" follows prefers-color-scheme. index.html applies
// it before the first paint with the same rules (keep the two in step); this
// module keeps it applied afterwards (a change here, in another tab or in the
// system setting) and offers the switch.
import { useEffect, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from 'react';

export type ThemePref = 'system' | 'light' | 'dark';
export type Theme = 'light' | 'dark';

const KEY = 'hangar-theme';
const EVENT = 'hangar:theme';
const media = () => window.matchMedia('(prefers-color-scheme: light)');

export function themePref(): ThemePref {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

const systemTheme = (): Theme => (media().matches ? 'light' : 'dark');
// A page that always follows the system (the public status page) sets this.
let forceSystem = location.pathname === '/status';
const resolve = (p: ThemePref): Theme => (forceSystem || p === 'system' ? systemTheme() : p);

function apply() {
  const t = resolve(themePref());
  const root = document.documentElement;
  if (root.dataset.theme === t) return;
  root.dataset.theme = t;
  root.classList.toggle('dark', t === 'dark');
  root.style.colorScheme = t;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', t === 'light' ? '#f4f5f0' : '#050607');
}

export function setThemePref(p: ThemePref) {
  try {
    if (p === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, p);
  } catch {
    /* private mode: applies to this page only */
  }
  apply();
  window.dispatchEvent(new Event(EVENT));
}

function subscribe(cb: () => void) {
  const onChange = () => {
    apply();
    cb();
  };
  const mq = media();
  mq.addEventListener('change', onChange);
  window.addEventListener(EVENT, cb);
  // Another tab changed the setting.
  const onStorage = (e: StorageEvent) => e.key === KEY && onChange();
  window.addEventListener('storage', onStorage);
  return () => {
    mq.removeEventListener('change', onChange);
    window.removeEventListener(EVENT, cb);
    window.removeEventListener('storage', onStorage);
  };
}

/** Keeps the theme applied for the life of the page (main.tsx): system changes and other tabs. */
export function watchTheme() {
  apply();
  subscribe(() => {});
}

/** The stored choice and the theme in use. */
export function useTheme() {
  const pref = useSyncExternalStore(subscribe, themePref);
  const theme = useSyncExternalStore(
    subscribe,
    () => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark') as Theme,
  );
  return { pref, theme, setPref: setThemePref };
}

/** While mounted, the page follows the system theme whatever the stored choice. */
export function useSystemTheme() {
  useEffect(() => {
    forceSystem = true;
    apply();
    window.dispatchEvent(new Event(EVENT));
    return () => {
      forceSystem = false;
      apply();
      window.dispatchEvent(new Event(EVENT));
    };
  }, []);
}

/** A coloured glow (box-shadow / drop-shadow colour) that is softer in the light theme. */
export const glowColor = (color: string) => `color-mix(in srgb, ${color} var(--glow-strength), transparent)`;
export const glow = (color: string, blur = 10) => `0 0 ${blur}px ${glowColor(color)}`;

const OPTIONS: { id: ThemePref; label: string; icon: string }[] = [
  { id: 'system', label: 'Sistem', icon: 'M4 5h16v11H4zM9 20h6M12 16v4' },
  {
    id: 'light',
    label: 'Açık',
    icon: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  },
  { id: 'dark', label: 'Koyu', icon: 'M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z' },
];

/**
 * Sistem / Açık / Koyu as a segmented radio group. `size="sm"` fits the
 * account menu; the default is for the drawer and the Hesap page.
 */
export function ThemeSwitch({ size = 'md', className = '' }: { size?: 'sm' | 'md'; className?: string }) {
  const { pref, setPref } = useTheme();
  const sm = size === 'sm';
  const move = (e: ReactKeyboardEvent, i: number) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = OPTIONS[(i + step + OPTIONS.length) % OPTIONS.length];
    setPref(next.id);
    (e.currentTarget.parentElement?.children[OPTIONS.indexOf(next)] as HTMLElement | undefined)?.focus();
  };
  return (
    <div
      role="radiogroup"
      aria-label="Tema"
      className={`flex gap-1 rounded-control border border-[var(--line)] bg-surface-1 p-1 ${className}`}
    >
      {OPTIONS.map((o, i) => {
        const on = pref === o.id;
        return (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on ? 0 : -1}
            onClick={() => setPref(o.id)}
            onKeyDown={(e) => move(e, i)}
            className={`flex flex-1 items-center justify-center gap-1.5 rounded-control-sm transition ${sm ? 'px-2 py-1 text-xs' : 'px-3 py-1.5 text-sm'} ${
              on
                ? 'bg-tab font-medium text-tab-ink shadow-[var(--tab-active-shadow)]'
                : 'text-muted hover:bg-surface-2 hover:text-strong'
            }`}
          >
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
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
