// Locale-aware formatting for the panel: dates and times (absolute and
// relative), numbers, percentages, currency, byte sizes and durations, all
// through Intl in the language in use. Never hard-code a locale ('tr-TR',
// 'en-US') or build these strings by hand in a component: use these.
//
// They read the active language when called. Components re-render when the
// language changes (App re-renders the tree), so a value computed during
// render is always current; a value kept in useMemo / state needs the
// language in its dependencies (useLocale()).
import i18n from 'i18next';
import { currentLocale } from './index.ts';

const DASH = '—';

const cache = new Map<string, unknown>();
function intl<T>(kind: string, make: (locale: string) => T, opts?: object): T {
  const locale = currentLocale();
  const key = `${kind}|${locale}|${opts ? JSON.stringify(opts) : ''}`;
  let f = cache.get(key) as T | undefined;
  if (!f) {
    f = make(locale);
    cache.set(key, f);
  }
  return f;
}
const numberFormat = (o: Intl.NumberFormatOptions = {}) => intl('n', (l) => new Intl.NumberFormat(l, o), o);
const dateFormat = (o: Intl.DateTimeFormatOptions) => intl('d', (l) => new Intl.DateTimeFormat(l, o), o);

// ---------------------------------------------------------------- dates

export type DateInput = string | number | Date | null | undefined;

/**
 * A Date from what the API sends: ISO strings, epoch milliseconds, or the
 * SQLite form "YYYY-MM-DD HH:MM:SS", which is UTC without a zone marker.
 * null for an empty or invalid value.
 */
export function toDate(v: DateInput): Date | null {
  if (v === null || v === undefined || v === '') return null;
  let d: Date;
  if (v instanceof Date) d = v;
  else if (typeof v === 'number') d = new Date(v);
  else {
    const s = v.trim();
    const sqlite = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s);
    d = new Date(sqlite ? `${s.replace(' ', 'T')}Z` : s);
  }
  return Number.isNaN(d.getTime()) ? null : d;
}

const DATE_STYLES = {
  /** 12/12/2026 · 12.12.2026 */
  date: { year: 'numeric', month: 'numeric', day: 'numeric' },
  /** 12/12/2026, 2:30:05 PM · 12.12.2026 14:30:05 */
  dateTime: {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  },
  /** Dec 12, 02:30 PM · 12 Ara 14:30 */
  dayTime: { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' },
  /** Dec 12 · 12 Ara */
  dayMonth: { day: 'numeric', month: 'short' },
  /** December 12, 2026 */
  long: { day: 'numeric', month: 'long', year: 'numeric' },
  /** 2:30:05 PM · 14:30:05 */
  time: { hour: 'numeric', minute: '2-digit', second: '2-digit' },
  /** 02:30 PM · 14:30 */
  hourMinute: { hour: '2-digit', minute: '2-digit' },
} as const satisfies Record<string, Intl.DateTimeFormatOptions>;
export type DateStyle = keyof typeof DATE_STYLES;

/** An absolute date and/or time in the active language; `fallback` (—) for an empty value. */
export function formatDate(
  v: DateInput,
  style: DateStyle | Intl.DateTimeFormatOptions = 'dateTime',
  fallback = DASH,
): string {
  const d = toDate(v);
  if (!d) return fallback;
  return dateFormat(typeof style === 'string' ? DATE_STYLES[style] : style).format(d);
}

const RELATIVE_STEPS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['second', 60],
  ['minute', 60],
  ['hour', 24],
  ['day', 7],
  ['week', 4.35],
  ['month', 12],
  ['year', Infinity],
];

/** "3 minutes ago", "in 2 hours", "yesterday" (numeric: 'auto'). */
export function formatRelativeTime(
  v: DateInput,
  { now = Date.now(), style = 'long' }: { now?: number; style?: Intl.RelativeTimeFormatStyle } = {},
  fallback = DASH,
): string {
  const d = toDate(v);
  if (!d) return fallback;
  let amount = (d.getTime() - now) / 1000;
  let unit: Intl.RelativeTimeFormatUnit = 'second';
  for (const [u, size] of RELATIVE_STEPS) {
    unit = u;
    if (Math.abs(amount) < size) break;
    amount /= size;
  }
  const o: Intl.RelativeTimeFormatOptions = { numeric: 'auto', style };
  return intl('r', (l) => new Intl.RelativeTimeFormat(l, o), o).format(Math.round(amount), unit);
}

// ---------------------------------------------------------------- numbers

export function formatNumber(n: number | null | undefined, opts: Intl.NumberFormatOptions = {}, fallback = DASH) {
  return n === null || n === undefined || Number.isNaN(n) ? fallback : numberFormat(opts).format(n);
}

/** A ratio (0.453) as a percentage: "45%" · "%45". */
export function formatPercent(ratio: number | null | undefined, maxDigits = 0, fallback = DASH) {
  return formatNumber(ratio, { style: 'percent', maximumFractionDigits: maxDigits }, fallback);
}

/** An amount of money: formatCurrency(4.5, 'USD') → "$4.50" · "$4,50". */
export function formatCurrency(
  amount: number | null | undefined,
  currency: string,
  opts: Intl.NumberFormatOptions = {},
  fallback = DASH,
) {
  return formatNumber(amount, { style: 'currency', currency, ...opts }, fallback);
}

// ---------------------------------------------------------------- byte sizes

const KB = 1024;
const MB = 1024 ** 2;
const GB = 1024 ** 3;
const TB = 1024 ** 4;
type ByteUnit = 'b' | 'kb' | 'mb' | 'gb' | 'tb';
const unitLabel = (u: ByteUnit) => i18n.t(`common:units.${u}`);
const fixed = (n: number, digits: number) =>
  numberFormat({ minimumFractionDigits: digits, maximumFractionDigits: digits }).format(n);

/** [number, unit] of a size, for layouts that style the two apart. */
export type SizeParts = [value: string, unit: string];

/**
 * A file or backup size: at least "1 KB" (a small file would round to "0
 * MB"), MB with one decimal, GB and TB with two.
 */
export function bytesParts(b: number): SizeParts {
  if (b < MB) return [fixed(Math.max(1, Math.round(b / KB)), 0), unitLabel('kb')];
  if (b < GB) return [fixed(b / MB, 1), unitLabel('mb')];
  if (b < TB) return [fixed(b / GB, 2), unitLabel('gb')];
  return [fixed(b / TB, 2), unitLabel('tb')];
}

/** Memory: whole MB below 1 GB, GB with two decimals above. */
export function memParts(b: number): SizeParts {
  return b >= GB ? [fixed(b / GB, 2), unitLabel('gb')] : [fixed(Math.round(b / MB), 0), unitLabel('mb')];
}

const join = ([v, u]: SizeParts) => `${v} ${u}`;

/** A file / backup / disk size ("12.5 MB"); — for no value. */
export const formatBytes = (b: number | null | undefined, fallback = DASH) =>
  b == null ? fallback : join(bytesParts(b));

/** A memory amount ("512 MB", "1.25 GB"); — for no value. */
export const formatMem = (b: number | null | undefined, fallback = DASH) => (b == null ? fallback : join(memParts(b)));

/** A size given in MB (limits, quotas): "512 MB", "1.5 GB". */
export const formatMb = (mb: number) =>
  mb >= 1024
    ? `${formatNumber(mb / 1024, { maximumFractionDigits: 1 })} ${unitLabel('gb')}`
    : `${formatNumber(Math.round(mb))} ${unitLabel('mb')}`;

// ---------------------------------------------------------------- durations

const DURATION_UNITS: [Intl.NumberFormatOptions['unit'] & string, number][] = [
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
  ['second', 1000],
];

/**
 * A duration: "2 hr, 5 min" · "2 sa 5 dk". `parts` is how many units to show
 * (largest first); below ten seconds one decimal of seconds is kept.
 */
export function formatDuration(
  ms: number | null | undefined,
  { style = 'short', parts = 2 }: { style?: 'long' | 'short' | 'narrow'; parts?: number } = {},
  fallback = DASH,
): string {
  if (ms === null || ms === undefined || Number.isNaN(ms) || ms < 0) return fallback;
  const unit = (n: number, u: string, digits = 0) =>
    formatNumber(n, { style: 'unit', unit: u, unitDisplay: style, maximumFractionDigits: digits });
  if (ms < 10_000) return unit(ms / 1000, 'second', 1);
  let rest = Math.round(ms / 1000) * 1000;
  // The largest unit that fits and the next `parts - 1` below it; zeros are left out.
  const first = DURATION_UNITS.findIndex(([, size]) => rest >= size);
  const out: string[] = [];
  for (const [u, size] of DURATION_UNITS.slice(first, first + parts)) {
    const n = Math.floor(rest / size);
    rest -= n * size;
    if (n > 0) out.push(unit(n, u));
  }
  return formatList(out, 'unit', style);
}

// ---------------------------------------------------------------- text

/** "a, b and c" · "a, b ve c". */
export function formatList(
  items: string[],
  type: Intl.ListFormatType = 'conjunction',
  style: Intl.ListFormatStyle = 'long',
) {
  const o: Intl.ListFormatOptions = { type, style };
  return intl('l', (l) => new Intl.ListFormat(l, o), o).format(items);
}

/** Sorts names the way the active language does (sort((a, b) => compareText(a.name, b.name))). */
export function compareText(a: string, b: string) {
  return intl('c', (l) => new Intl.Collator(l, { sensitivity: 'base', numeric: true })).compare(a, b);
}

/**
 * A string folded for search matching, the same in every language: lower
 * case, accents removed, the dotless i (U+0131) read as i, so "Isik" finds the
 * Turkish word for light.
 */
export const foldSearch = (s: string) =>
  s.toLocaleLowerCase(currentLocale()).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ı/g, 'i');
