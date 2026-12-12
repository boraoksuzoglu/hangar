import { notFound } from 'next/navigation';
import { locales } from '@/lib/i18n';
import { ogImage } from '@/lib/og';
import { source } from '@/lib/source';
import { getMessages } from '@/messages';

// /og/<lang>/home.png and /og/<lang>/docs/<…slug>/image.png, built once.
export const revalidate = false;
export const dynamic = 'force-static';
export const dynamicParams = false;

type Params = { lang: string; slug: string[] };

export async function GET(_req: Request, { params }: { params: Promise<Params> }) {
  const { lang, slug } = await params;
  const t = getMessages(lang);
  if (slug.length === 1 && slug[0] === 'home.png')
    return ogImage({ title: `${t.hero.titleA} ${t.hero.titleB}`, description: t.hero.lead, section: 'Open source' });
  if (slug[0] !== 'docs' || slug.at(-1) !== 'image.png') notFound();
  const page = source.getPage(slug.slice(1, -1), lang);
  if (!page) notFound();
  return ogImage({ title: page.data.title, description: page.data.description, section: t.nav.docs });
}

export function generateStaticParams(): Params[] {
  return locales.flatMap((lang) => [
    { lang, slug: ['home.png'] },
    ...source.getPages(lang).map((p) => ({ lang, slug: ['docs', ...p.slugs, 'image.png'] })),
  ]);
}
