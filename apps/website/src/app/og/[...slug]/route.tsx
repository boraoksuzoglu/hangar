import { notFound } from 'next/navigation';
import { ogImage } from '@/lib/og';
import { source } from '@/lib/source';
import { t } from '@/messages';

// /og/home.png and /og/docs/<…slug>/image.png, built once.
export const revalidate = false;
export const dynamic = 'force-static';
export const dynamicParams = false;

type Params = { slug: string[] };

export async function GET(_req: Request, { params }: { params: Promise<Params> }) {
  const { slug } = await params;
  if (slug.length === 1 && slug[0] === 'home.png')
    return ogImage({ title: `${t.hero.titleA} ${t.hero.titleB}`, description: t.hero.lead, section: 'Open source' });
  if (slug[0] !== 'docs' || slug.at(-1) !== 'image.png') notFound();
  const page = source.getPage(slug.slice(1, -1));
  if (!page) notFound();
  return ogImage({ title: page.data.title, description: page.data.description, section: t.nav.docs });
}

export function generateStaticParams(): Params[] {
  return [{ slug: ['home.png'] }, ...source.getPages().map((p) => ({ slug: ['docs', ...p.slugs, 'image.png'] }))];
}
