import {
  DocsBody,
  DocsDescription,
  DocsPage,
  DocsTitle,
  MarkdownCopyButton,
  ViewOptionsPopover,
} from 'fumadocs-ui/layouts/docs/page';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getMDXComponents } from '@/components/mdx';
import { pageMetadata } from '@/lib/metadata';
import { GITHUB_BLOB, SITE_URL } from '@/lib/site';
import { markdownPath, source } from '@/lib/source';
import { t } from '@/messages';

type Props = { params: Promise<{ slug?: string[] }> };

export default async function Page({ params }: Props) {
  const { slug } = await params;
  const page = source.getPage(slug);
  if (!page) notFound();
  const { body: MDX, toc } = await page.data.load();
  const markdownUrl = markdownPath(page.url);
  const githubUrl = `${GITHUB_BLOB}/apps/website/content/docs/${page.path}`;
  return (
    <DocsPage toc={toc}>
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription className="mb-0">{page.data.description}</DocsDescription>
      {/* For AI tools: the page as Markdown (/docs/<slug>.md), and "Open in"
          links whose prompt points at that Markdown copy. */}
      <div className="flex flex-row flex-wrap items-center gap-2 border-b border-fd-border pb-6">
        <MarkdownCopyButton markdownUrl={markdownUrl} />
        <ViewOptionsPopover markdownUrl={markdownUrl} githubUrl={githubUrl} pageUrl={`${SITE_URL}${markdownUrl}`} />
      </div>
      <DocsBody>
        <MDX components={getMDXComponents()} />
      </DocsBody>
      <a
        href={githubUrl}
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
  const meta = pageMetadata({
    path: ['docs', ...(slug ?? [])].join('/') + '/',
    title: page.data.title,
    description: page.data.description ?? t.meta.description,
    image: `/og/${['docs', ...(slug ?? []), 'image.png'].join('/')}`,
  });
  // <link rel="alternate" type="text/markdown">: the page's Markdown copy.
  meta.alternates = { ...meta.alternates, types: { 'text/markdown': markdownPath(page.url) } };
  return meta;
}

export const dynamicParams = false;
