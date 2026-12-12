import type { Locale } from '@/lib/i18n';
import { en, type Messages } from './en';
import { tr } from './tr';

const ALL: Record<Locale, Messages> = { en, tr };

export const getMessages = (lang: string): Messages => ALL[lang as Locale] ?? en;
export type { Messages };
