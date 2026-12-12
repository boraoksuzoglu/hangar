// The website is a static export (out/): every page, the search index, the
// sitemap and the Open Graph images are generated at build time, so it can be
// served by any static file server (Hangar's own static sites included).
import { createMDX } from 'fumadocs-mdx/next';

const withMDX = createMDX();

/** @type {import('next').NextConfig} */
const config = {
  output: 'export',
  // /docs/ instead of /docs.html: works on every static host.
  trailingSlash: true,
  reactStrictMode: true,
  // There is no image server in a static export. Images in public/ are
  // shipped at the size they are displayed (the panel screenshots:
  // public/screenshots/<key>.png and <key>-light.png, see Shot in
  // src/components/landing/sections.tsx; README.md shows the same files).
  images: { unoptimized: true },
  // next dev would write an AGENTS.md here; the repository's AGENTS.md is the one to read.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default withMDX(config);
