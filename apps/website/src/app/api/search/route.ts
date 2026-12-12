import { createFromSource } from 'fumadocs-core/search/server';
import type { StructuredData } from 'fumadocs-core/mdx-plugins/remark-structure';
import { source } from '@/lib/source';

// Built once into out/api/search (static export) and searched in the
// browser: one index for every language, filtered by locale.
export const revalidate = false;
export const dynamic = 'force-static';

// The generated references (every endpoint, error code and MCP tool) would
// make the index several times larger: only their headings (group and tool
// names) are searchable; the pages themselves list everything.
const HEADINGS_ONLY = /^(api\/(endpoints|errors)|mcp\/tools)(\.[a-z]{2})?\.mdx$/;

function trim(path: string, data: StructuredData): StructuredData {
  return HEADINGS_ONLY.test(path) ? { ...data, contents: [] } : data;
}

export const { staticGET: GET } = createFromSource(source, {
  async buildIndex(page) {
    const { structuredData } = await page.data.load();
    return {
      id: page.locale ? `${page.locale}:${page.url}` : page.url,
      title: page.data.title,
      description: page.data.description,
      url: page.url,
      structuredData: trim(page.path, structuredData),
    };
  },
});
