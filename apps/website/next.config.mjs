// The website is a static export (out/): every page, the search index, the
// sitemap and the Open Graph images are generated at build time, so it can be
// served by any static file server (Hangar's own static sites included).
import { createMDX } from 'fumadocs-mdx/next';

const withMDX = createMDX();

/** @type {import('next').NextConfig} */
const config = {
  output: 'export',
  // /en/docs/ instead of /en/docs.html: works on every static host.
  trailingSlash: true,
  reactStrictMode: true,
  // There is no image server in a static export. Images in public/ are
  // shipped at the size they are displayed (see public/screenshots/README.md).
  images: { unoptimized: true },
  // One 404 page for the whole site (two root layouts: `/` and `/[lang]`).
  experimental: { globalNotFound: true },
};

export default withMDX(config);
