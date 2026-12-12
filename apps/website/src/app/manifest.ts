import type { MetadataRoute } from 'next';

export const dynamic = 'force-static';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Hangar',
    short_name: 'Hangar',
    description: 'Self-hosted Supabase projects, apps and services.',
    start_url: '/',
    display: 'browser',
    background_color: '#050607',
    theme_color: '#050607',
    icons: [
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' },
      { src: '/apple-icon.png', sizes: '180x180', type: 'image/png' },
    ],
  };
}
