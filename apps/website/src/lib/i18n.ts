// Supported languages of the website and the docs: the one place to add a
// language (see /docs/contributing/translations). English is the source of
// truth; a docs page without a translation falls back to English.
import { defineI18n } from 'fumadocs-core/i18n';

export const LOCALES = {
  en: { name: 'English', htmlLang: 'en', ogLocale: 'en_US' },
  tr: { name: 'Türkçe', htmlLang: 'tr', ogLocale: 'tr_TR' },
} as const;

export type Locale = keyof typeof LOCALES;
export const locales = Object.keys(LOCALES) as Locale[];
export const defaultLocale: Locale = 'en';

export const isLocale = (v: string): v is Locale => v in LOCALES;

// The static export cannot rewrite URLs, so every page keeps its locale
// prefix (/en/…, /tr/…); `/` picks one in the browser.
export const i18n = defineI18n({
  languages: locales,
  defaultLanguage: defaultLocale,
  hideLocale: 'never',
  parser: 'dot',
});
