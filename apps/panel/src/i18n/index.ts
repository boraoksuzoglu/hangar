// The panel's i18n setup: i18next + react-i18next, English canonical.
//
// Which language the panel opens in, first match wins:
//   1. the signed-in user's saved language (users.locale, from /api/state;
//      applied by App.tsx through applyAccountLocale once the state arrives);
//   2. the language chosen on this browser: localStorage "hangar-locale", or
//      the "hangar_locale" cookie (the cookie also reaches the server, so the
//      screens before sign-in and anything the server renders can follow it);
//   3. the browser's preferred languages, matched ONLY against the supported
//      locales (src/i18n/locales.ts);
//   4. English.
// The brief asks for both locale detection and "English on first use". We
// read the second as the fallback: a browser that prefers a supported
// language (Turkish) opens in it, every other browser opens in English, and
// an explicit choice (1, 2) always beats detection. Set DETECT_BROWSER_LOCALE
// to false to make the first visit English for everyone.
import i18n, { type BackendModule } from 'i18next';
import { initReactI18next, useTranslation } from 'react-i18next';
import { DEFAULT_LOCALE, isLocale, localeInfo, LOCALES, type Locale } from './locales.ts';
import { en, loadNamespace, NAMESPACES } from './resources.ts';

export { LOCALES, type Locale } from './locales.ts';

const DETECT_BROWSER_LOCALE = true;
const STORAGE_KEY = 'hangar-locale';
const COOKIE = 'hangar_locale';
const YEAR = 60 * 60 * 24 * 365;

function readCookie(): string | null {
  const m = document.cookie.match(new RegExp(`(?:^|; )${COOKIE}=([^;]*)`));
  return m ? decodeURIComponent(m[1]) : null;
}

/** The language chosen on this browser (localStorage, then the cookie), if any. */
export function storedLocale(): Locale | null {
  let v: string | null = null;
  try {
    v = localStorage.getItem(STORAGE_KEY);
  } catch {
    /* private mode */
  }
  v ??= readCookie();
  return isLocale(v) ? v : null;
}

/** The first of the browser's preferred languages that the panel supports ("tr-TR" → "tr"). */
export function browserLocale(): Locale | null {
  for (const tag of navigator.languages ?? [navigator.language]) {
    const lower = tag.toLowerCase();
    const hit =
      LOCALES.find((l) => l.code.toLowerCase() === lower) ?? LOCALES.find((l) => l.code === lower.split('-')[0]);
    if (hit) return hit.code;
  }
  return null;
}

export function detectLocale(): Locale {
  return storedLocale() ?? (DETECT_BROWSER_LOCALE ? browserLocale() : null) ?? DEFAULT_LOCALE;
}

function remember(code: Locale) {
  try {
    localStorage.setItem(STORAGE_KEY, code);
  } catch {
    /* private mode: the cookie still carries it */
  }
  document.cookie = `${COOKIE}=${encodeURIComponent(code)}; Path=/; Max-Age=${YEAR}; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}`;
}

function applyDocument(code: string) {
  const root = document.documentElement;
  root.lang = code;
  root.dir = localeInfo(code).dir;
}

// Non-English namespaces come from src/locales/<code>/*.json as lazy chunks.
const lazyBackend: BackendModule = {
  type: 'backend',
  init() {},
  read(language, namespace, callback) {
    loadNamespace(language, namespace).then(
      (data) => callback(null, data),
      (err: Error) => callback(err, false),
    );
  },
};

/** Starts i18next in the detected language (main.tsx awaits this before the first render). */
export async function initI18n() {
  const lng = detectLocale();
  applyDocument(lng);
  i18n.on('languageChanged', applyDocument);
  await i18n
    .use(lazyBackend)
    .use(initReactI18next)
    .init({
      lng,
      fallbackLng: DEFAULT_LOCALE,
      supportedLngs: LOCALES.map((l) => l.code),
      load: 'currentOnly',
      // English is bundled; the backend loads only the other languages.
      resources: { [DEFAULT_LOCALE]: en },
      partialBundledLanguages: true,
      ns: NAMESPACES,
      defaultNS: 'common',
      // An empty string in a translation file counts as missing: English shows.
      returnEmptyString: false,
      // React escapes on render.
      interpolation: { escapeValue: false },
      // Every namespace of the language is loaded before it is shown.
      react: { useSuspense: false },
    });
}

/**
 * Switches the language now (no reload) and remembers the choice on this
 * browser. The caller also saves it to the account when signed in
 * (LanguageSwitch does).
 */
export async function setLocale(code: Locale) {
  remember(code);
  await i18n.changeLanguage(code);
}

/**
 * The signed-in user's saved language (users.locale). A saved language wins
 * over this browser's; it is then remembered here too, so the sign-in screen
 * shows it after a sign-out.
 */
export function applyAccountLocale(saved: string | null | undefined) {
  if (!isLocale(saved) || saved === i18n.resolvedLanguage) return;
  void setLocale(saved);
}

/** The language in use, for Intl and for components that branch on it. */
export function currentLocale(): Locale {
  const l = i18n.resolvedLanguage ?? i18n.language;
  return isLocale(l) ? l : DEFAULT_LOCALE;
}

/** The language in use; the component re-renders when it changes. */
export function useLocale(): Locale {
  const { i18n: inst } = useTranslation();
  const l = inst.resolvedLanguage ?? inst.language;
  return isLocale(l) ? l : DEFAULT_LOCALE;
}

export default i18n;
