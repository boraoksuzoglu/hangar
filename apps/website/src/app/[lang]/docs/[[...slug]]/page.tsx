import { DocsBody, DocsDescription, DocsPage, DocsTitle } from 'fumadocs-ui/layouts/docs/page';
import { Callout } from 'fumadocs-ui/components/callout';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getMDXComponents } from '@/components/mdx';
import { defaultLocale, isLocale, type Locale } from '@/lib/i18n';
import { pageMetadata } from '@/lib/metadata';
import { GITHUB_BLOB } from '@/lib/site';
import { source } from '@/lib/source';
import { getMessages } from '@/messages';

type Props = { params: Promise<{ lang: string; slug?: string[] }> };

export default async function Page({ params }: Props) {
  const { lang, slug } = await params;
  const page = source.getPage(slug, lang);
  if (!page) notFound();
  const t = getMessages(lang);
  const { body: MDX, toc } = await page.data.load();
  // A page without a translation falls back to English: say so.
  const fallback = lang !== defaultLocale && !page.path.endsWith(`.${lang}.mdx`);
  return (
    <DocsPage toc={toc}>
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription>{page.data.description}</DocsDescription>
      <DocsBody>
        {fallback && (
          <Callout type="info" title={t.docs.fallbackTitle}>
            {t.docs.fallback}
          </Callout>
        )}
        <MDX components={getMDXComponents(lang)} />
      </DocsBody>
      <a
        href={`${GITHUB_BLOB}/apps/website/content/docs/${page.path}`}
        className="mt-2 inline-flex w-fit items-center gap-1.5 text-sm text-fd-muted-foreground transition hover:text-fd-foreground"
        rel="noreferrer"
        target="_blank"
      >
        {t.docs.edit} ↗
      </a>
    </DocsPage>
  );
}

export function generateStaticParams() {
  return source.generateParams();
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { lang, slug } = await params;
  const page = source.getPage(slug, lang);
  if (!page || !isLocale(lang)) notFound();
  const path = ['docs', ...(slug ?? [])].join('/') + '/';
  return pageMetadata({
    lang: lang as Locale,
    path,
    title: page.data.title,
    description: page.data.description ?? getMessages(lang).meta.description,
    image: `/og/${lang}/${['docs', ...(slug ?? []), 'image.png'].join('/')}`,
  });
}

export const dynamicParams = false;
