// The languages the panel ships. This is the ONE place a new language is
// registered: add its entry here and its JSON files under
// src/locales/<code>/ (copy src/locales/en/), then run `pnpm i18n:check`.
// scripts/i18n-check.mjs reads this file too.
//
// - code:     BCP 47 language tag; also the folder name under src/locales/.
// - name:     the language's own name, as its speakers write it (shown in the
//             language switch, never translated).
// - dir:      text direction; 'rtl' languages flip <html dir>.
// - complete: the panel ships this language as finished. `pnpm i18n:check`
//             FAILS on a missing key in a complete locale and only REPORTS
//             missing keys in a partial (community) one; English fills the gaps
//             at runtime either way.

export type LocaleInfo = {
  code: string;
  name: string;
  dir: 'ltr' | 'rtl';
  complete: boolean;
};

export const LOCALES = [
  { code: 'en', name: 'English', dir: 'ltr', complete: true },
  { code: 'tr', name: 'Türkçe', dir: 'ltr', complete: true }, // i18n-ignore: a native name
] as const satisfies readonly LocaleInfo[];

export type Locale = (typeof LOCALES)[number]['code'];

/** English is the source of truth: every key exists in it, and it fills any gap in another language. */
export const DEFAULT_LOCALE: Locale = 'en';

export const isLocale = (v: unknown): v is Locale => LOCALES.some((l) => l.code === v);

export const localeInfo = (code: string): LocaleInfo => LOCALES.find((l) => l.code === code) ?? LOCALES[0];
