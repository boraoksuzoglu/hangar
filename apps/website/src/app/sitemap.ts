import type { MetadataRoute } from 'next';
import { SITE_URL } from '@/lib/site';
import { source } from '@/lib/source';

export const dynamic = 'force-static';

// The home page, every docs page and llms.txt (the docs' index for AI tools).
export default function sitemap(): MetadataRoute.Sitemap {
  const entry = (rest: string, priority: number): MetadataRoute.Sitemap[number] => ({
    url: `${SITE_URL}/${rest}`,
    changeFrequency: 'weekly',
    priority,
  });
  const docs = source.getPages().map((p) => entry(['docs', ...p.slugs].join('/') + '/', p.slugs.length ? 0.7 : 0.8));
  return [entry('', 1), ...docs, entry('llms.txt', 0.3)];
}
