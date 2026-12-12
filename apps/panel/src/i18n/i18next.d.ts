// Type-safe translation keys: t('ns:key') and <Trans i18nKey> are checked
// against the English JSON files at compile time (a typo or a key missing
// from src/locales/en/ is a type error).
import 'i18next';
import type { en } from './resources.ts';

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'common';
    resources: typeof en;
  }
}
