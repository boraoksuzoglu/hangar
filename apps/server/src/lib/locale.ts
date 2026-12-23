// Which language the server writes in, per recipient (see i18n.ts).

import { db, kvGet, kvSet } from './db.ts';
import { DEFAULT_LOCALE, normalizeLocale, t, type TParams } from './i18n.ts';

const NOTIFY_LOCALE_KEY = 'notify_locale';

/** Language of channel notifications and instance-wide mail (admin setting, default English). */
export function notifyLocale(): string {
  return normalizeLocale(kvGet(NOTIFY_LOCALE_KEY)) ?? DEFAULT_LOCALE;
}

export function setNotifyLocale(locale: string) {
  kvSet(NOTIFY_LOCALE_KEY, locale);
}

/** The user's saved language, or null if they never chose one. */
export function savedUserLocale(userId: number): string | null {
  const row = db.prepare('SELECT locale FROM users WHERE id = ?').get(userId) as { locale: string | null } | undefined;
  return normalizeLocale(row?.locale);
}

export function setUserLocale(userId: number, locale: string | null) {
  db.prepare('UPDATE users SET locale = ? WHERE id = ?').run(locale, userId);
}

/** Language of mail to one user: theirs, else the instance's notification language. */
export function userLocale(userId: number | null | undefined): string {
  return (userId ? savedUserLocale(userId) : null) ?? notifyLocale();
}

/** Language of mail to an address that may belong to a user (looked up case-insensitively). */
export function localeForEmail(email: string): string {
  const row = db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number } | undefined;
  return userLocale(row?.id);
}

/** t() in the notification language (channel notifications, instance-wide mail). */
export function notifyT(key: string, params?: TParams): string {
  return t(notifyLocale(), key, params);
}

/** t() in a user's language (mail to that user). */
export function userT(userId: number | null | undefined) {
  const lng = userLocale(userId);
  return (key: string, params?: TParams) => t(lng, key, params);
}
