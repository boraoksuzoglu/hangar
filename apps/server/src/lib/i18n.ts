// Server-side translations (notifications, emails, the weekly report): plain
// i18next, English canonical.
//
// Resources: locales/<locale>/<namespace>.json. English (en) holds every key;
// another language may miss keys, and English fills them. A language is
// supported when its directory exists: adding one = copying locales/en/ to
// locales/<code>/ and translating (`pnpm i18n:check` in the panel validates
// placeholders). Keys are "<namespace>:<key>", e.g. t('en', 'notify:backup.failed.title', {slug}).
//
// Which language (locale.ts):
// - channel notifications (Telegram, email channels, Slack, …) and anything
//   addressed to the whole instance: the admin setting notify_locale (kv),
//   default English;
// - mail to one user (login alerts, 2FA and security mails): that user's
//   users.locale, else notify_locale;
// - API errors are not translated here: they answer a code plus English and
//   the panel translates by code (errors.ts).
// Persisted operational texts (status_message, deployment errors, drill and
// verify report lines) are stored in English: they are written once and shown
// to anyone, so they cannot follow a reader's language.

import fs from 'node:fs';
import path from 'node:path';
import i18next, { type i18n as I18n } from 'i18next';

const DIR = path.join(import.meta.dirname, '../locales');
export const DEFAULT_LOCALE = 'en';

function loadResources(dir: string) {
  const resources: Record<string, Record<string, unknown>> = {};
  for (const locale of fs.readdirSync(dir).sort()) {
    const ldir = path.join(dir, locale);
    if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(locale) || !fs.statSync(ldir).isDirectory()) continue;
    resources[locale] = {};
    for (const f of fs.readdirSync(ldir))
      if (f.endsWith('.json'))
        resources[locale][f.slice(0, -5)] = JSON.parse(fs.readFileSync(path.join(ldir, f), 'utf8'));
  }
  return resources;
}

const resources = loadResources(DIR);

/** The languages the server can write, English first. */
export const SUPPORTED_LOCALES: readonly string[] = [
  DEFAULT_LOCALE,
  ...Object.keys(resources).filter((l) => l !== DEFAULT_LOCALE),
];

export function createI18n(res: Record<string, Record<string, unknown>> = resources): I18n {
  const inst = i18next.createInstance();
  void inst.init({
    resources: res as never,
    lng: DEFAULT_LOCALE,
    fallbackLng: DEFAULT_LOCALE,
    supportedLngs: Object.keys(res),
    ns: [...new Set(Object.values(res).flatMap((r) => Object.keys(r)))],
    defaultNS: 'common',
    // Callers escape where they build HTML (notify-format, report.ts).
    interpolation: { escapeValue: false },
    returnNull: false,
    initAsync: false,
  });
  return inst;
}

const inst = createI18n();

/** "tr-TR", "TR", "tr" → "tr"; unsupported or empty → null. */
export function normalizeLocale(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  const tag = v.trim().toLowerCase().replace('_', '-');
  if (SUPPORTED_LOCALES.includes(tag)) return tag;
  const base = tag.split('-')[0];
  return SUPPORTED_LOCALES.includes(base) ? base : null;
}

export type TParams = Record<string, string | number | boolean | null | undefined>;

/** The text of `key` ("ns:key") in `locale`, falling back to English, then to the key itself. */
export function t(locale: string | null | undefined, key: string, params?: TParams): string {
  return inst.t(key, { ...params, lng: normalizeLocale(locale) ?? DEFAULT_LOCALE }) as string;
}

/** A t() bound to one language. */
export function fixedT(locale: string | null | undefined) {
  const lng = normalizeLocale(locale) ?? DEFAULT_LOCALE;
  return (key: string, params?: TParams) => t(lng, key, params);
}
