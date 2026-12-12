import { DocsBody, DocsDescription, DocsPage, DocsTitle } from 'fumadocs-ui/layouts/docs/page';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getMDXComponents } from '@/components/mdx';
import { pageMetadata } from '@/lib/metadata';
import { GITHUB_BLOB } from '@/lib/site';
import { source } from '@/lib/source';
import { t } from '@/messages';

type Props = { params: Promise<{ slug?: string[] }> };

export default async function Page({ params }: Props) {
  const { slug } = await params;
  const page = source.getPage(slug);
  if (!page) notFound();
  const { body: MDX, toc } = await page.data.load();
  return (
    <DocsPage toc={toc}>
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription>{page.data.description}</DocsDescription>
      <DocsBody>
        <MDX components={getMDXComponents()} />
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
  const { slug } = await params;
  const page = source.getPage(slug);
  if (!page) notFound();
  return pageMetadata({
    path: ['docs', ...(slug ?? [])].join('/') + '/',
    title: page.data.title,
    description: page.data.description ?? t.meta.description,
    image: `/og/${['docs', ...(slug ?? []), 'image.png'].join('/')}`,
  });
}

export const dynamicParams = false;
