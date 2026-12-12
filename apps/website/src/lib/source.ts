import { defineDocs } from 'fumadocs-mdx/macro';
import { llms, loader } from 'fumadocs-core/source';
import { SITE_URL } from './site';

const docs = defineDocs({ dir: 'content/docs' });

export const source = loader({
  baseUrl: '/docs',
  source: docs.toFumadocsSource(),
});

type Page = ReturnType<typeof source.getPages>[number];

/** The Markdown copy of a docs page: `/docs/<slug>.md` (`/docs.md` for the docs index). */
export function markdownPath(url: string): string {
  return `${url.replace(/\/$/, '')}.md`;
}

// Links between docs pages (`/docs/x#y`) point at the other page's Markdown
// copy, absolute: an AI tool reading one page follows them in the same form.
const DOCS_LINK = /\]\((\/docs(?:\/[A-Za-z0-9/_-]*)?)(#[^)\s]*)?\)/g;
const absoluteLinks = (md: string) =>
  md.replace(DOCS_LINK, (_, path: string, hash?: string) => `](${SITE_URL}${markdownPath(path)}${hash ?? ''})`);

async function renderPage(page: Page): Promise<string> {
  const head = [`# ${page.data.title}`, ''];
  if (page.data.description) head.push(`> ${page.data.description}`, '');
  head.push(`Web page: ${SITE_URL}${page.url.replace(/\/$/, '')}/`, '');
  const body = absoluteLinks(await page.data.getText('processed')).trim();
  return `${head.join('\n')}\n${body}\n`;
}

/**
 * Files for AI tools, from Fumadocs' llms integration: `/llms.txt` (an index
 * linking each page's Markdown), `/llms-full.txt` (every page) and
 * `/docs/<slug>.md` (one page). Served by src/app/[...file]/route.ts.
 */
export const docsLlms = llms(source, {
  renderPage,
  // The page tree's root is the whole site; folders and pages keep their titles.
  renderName: (item) =>
    item.type === undefined || item.type === 'root' ? 'Hangar' : typeof item.name === 'string' ? item.name : '',
  renderUrl: (item) => (item.url.startsWith('/') ? `${SITE_URL}${item.url}` : item.url),
});
