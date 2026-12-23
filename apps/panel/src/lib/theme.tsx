// Light / dark theme. The choice (System / Light / Dark) is stored per browser
// in localStorage; "System" follows prefers-color-scheme. index.html applies
// it before the first paint with the same rules (keep the two in step); this
// module keeps it applied afterwards (a change here, in another tab or in the
// system setting) and offers the switch.
import { useEffect, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Segmented } from '../components/Segmented.tsx';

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

const ICONS: Record<ThemePref, string> = {
  system: 'M4 5h16v11H4zM9 20h6M12 16v4',
  light:
    'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  dark: 'M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z',
};

/**
 * System / Light / Dark as a segmented radio group. `size="sm"` fits the
 * account menu; the default is for the drawer and the Account page.
 */
export function ThemeSwitch({ size = 'md', className = '' }: { size?: 'sm' | 'md'; className?: string }) {
  const { t } = useTranslation('common');
  const { pref, setPref } = useTheme();
  return (
    <Segmented
      label={t('theme.label')}
      size={size}
      className={className}
      value={pref}
      onChange={setPref}
      options={(['system', 'light', 'dark'] as const).map((id) => ({ id, label: t(`theme.${id}`), icon: ICONS[id] }))}
    />
  );
}
