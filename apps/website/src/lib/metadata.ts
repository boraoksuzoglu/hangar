import type { Metadata } from 'next';
import { SITE_URL } from './site';

export function pageMetadata({
  path,
  title,
  description,
  image,
  absoluteTitle,
}: {
  /** The page's path without a leading slash, e.g. `docs/x/` (`''` for the home page). */
  path: string;
  title: string;
  description: string;
  image: string;
  absoluteTitle?: boolean;
}): Metadata {
  const url = `/${path.replace(/^\/+/, '')}`;
  return {
    metadataBase: new URL(SITE_URL),
    title: absoluteTitle ? { absolute: title } : title,
    description,
    alternates: { canonical: url },
    openGraph: {
      type: 'website',
      siteName: 'Hangar',
      title,
      description,
      url,
      locale: 'en_US',
      images: [{ url: image, width: 1200, height: 630, type: 'image/png' }],
    },
    twitter: { card: 'summary_large_image', title, description, images: [image] },
  };
}
