import type { MetadataRoute } from 'next';
import { LOCALES, defaultLocale, locales, type Locale } from '@/lib/i18n';
import { SITE_URL } from '@/lib/site';
import { source } from '@/lib/source';

export const dynamic = 'force-static';

// Every page in every language, each listing its translations (hreflang).
export default function sitemap(): MetadataRoute.Sitemap {
  const entry = (rest: string, priority: number): MetadataRoute.Sitemap =>
    locales.map((lang) => ({
      url: `${SITE_URL}/${lang}/${rest}`,
      changeFrequency: 'weekly',
      priority: lang === defaultLocale ? priority : priority * 0.9,
      alternates: {
        languages: {
          ...Object.fromEntries(locales.map((l: Locale) => [LOCALES[l].htmlLang, `${SITE_URL}/${l}/${rest}`])),
          'x-default': `${SITE_URL}/${defaultLocale}/${rest}`,
        },
      },
    }));
  const docs = source
    .getPages(defaultLocale)
    .flatMap((p) => entry(['docs', ...p.slugs].join('/') + '/', p.slugs.length ? 0.7 : 0.8));
  return [...entry('', 1), ...docs];
}
