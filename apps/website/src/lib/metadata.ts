import type { Metadata } from 'next';
import { LOCALES, defaultLocale, locales, type Locale } from './i18n';
import { SITE_URL } from './site';

/** `/en/docs/x/` → the same path in every locale, for hreflang. */
export function alternates(lang: Locale, pathAfterLocale: string): Metadata['alternates'] {
  const rest = pathAfterLocale.replace(/^\/+/, '');
  const url = (l: Locale) => `/${l}/${rest}`;
  return {
    canonical: url(lang),
    languages: {
      ...Object.fromEntries(locales.map((l) => [LOCALES[l].htmlLang, url(l)])),
      'x-default': url(defaultLocale),
    },
  };
}

export function pageMetadata({
  lang,
  path,
  title,
  description,
  image,
  absoluteTitle,
}: {
  lang: Locale;
  path: string;
  title: string;
  description: string;
  image: string;
  absoluteTitle?: boolean;
}): Metadata {
  return {
    metadataBase: new URL(SITE_URL),
    title: absoluteTitle ? { absolute: title } : title,
    description,
    alternates: alternates(lang, path),
    openGraph: {
      type: 'website',
      siteName: 'Hangar',
      title,
      description,
      url: `/${lang}/${path.replace(/^\/+/, '')}`,
      locale: LOCALES[lang].ogLocale,
      alternateLocale: locales.filter((l) => l !== lang).map((l) => LOCALES[l].ogLocale),
      images: [{ url: image, width: 1200, height: 630, type: 'image/png' }],
    },
    twitter: { card: 'summary_large_image', title, description, images: [image] },
  };
}
