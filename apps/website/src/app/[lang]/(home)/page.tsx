import type { Metadata } from 'next';
import { Footer, Header } from '@/components/landing/chrome';
import { SupabaseSection } from '@/components/landing/supabase';
import { Backups, Craft, Hero, How, Mcp, More, OpenSource, Showcase } from '@/components/landing/sections';
import { isLocale, type Locale } from '@/lib/i18n';
import { pageMetadata } from '@/lib/metadata';
import { getMessages } from '@/messages';

type Props = { params: Promise<{ lang: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { lang } = await params;
  const t = getMessages(lang);
  return pageMetadata({
    lang: (isLocale(lang) ? lang : 'en') as Locale,
    path: '',
    title: t.meta.title,
    description: t.meta.description,
    image: `/og/${lang}/home.png`,
    absoluteTitle: true,
  });
}

export default async function Home({ params }: Props) {
  const { lang: raw } = await params;
  const lang = (isLocale(raw) ? raw : 'en') as Locale;
  const t = getMessages(lang);
  return (
    <>
      <div className="hangar-bg" aria-hidden />
      <Header lang={lang} t={t} />
      <main id="main">
        <Hero lang={lang} t={t} />
        <SupabaseSection lang={lang} t={t} />
        <Craft t={t} />
        <How t={t} />
        <Showcase t={t} />
        <Mcp lang={lang} t={t} />
        <Backups lang={lang} t={t} />
        <More t={t} />
        <OpenSource lang={lang} t={t} />
      </main>
      <Footer lang={lang} t={t} />
    </>
  );
}
