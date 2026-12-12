import '@/styles/global.css';
import { i18nProvider } from 'fumadocs-ui/i18n';
import type { Metadata, Viewport } from 'next';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { Providers } from '@/components/providers';
import { LOCALES, isLocale, locales } from '@/lib/i18n';
import { translations } from '@/lib/layout.shared';
import { SITE_URL } from '@/lib/site';

export const dynamicParams = false;
export const generateStaticParams = () => locales.map((lang) => ({ lang }));

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  applicationName: 'Hangar',
  title: { default: 'Hangar', template: '%s · Hangar' },
  icons: { icon: [{ url: '/icon.svg', type: 'image/svg+xml' }], apple: '/apple-icon.png' },
  manifest: '/manifest.webmanifest',
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: dark)', color: '#050607' },
    { media: '(prefers-color-scheme: light)', color: '#f4f5f0' },
  ],
  colorScheme: 'dark light',
};

export default async function LangLayout({
  params,
  children,
}: {
  params: Promise<{ lang: string }>;
  children: ReactNode;
}) {
  const { lang } = await params;
  if (!isLocale(lang)) notFound();
  return (
    <html lang={LOCALES[lang].htmlLang} suppressHydrationWarning>
      <body className="flex min-h-screen flex-col">
        <Providers i18n={i18nProvider(translations, lang)}>{children}</Providers>
      </body>
    </html>
  );
}
