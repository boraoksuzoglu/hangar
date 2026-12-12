#!/usr/bin/env node
// `pnpm --filter website check-links` (after a build): every internal link
// in out/ must point at a page that exists, and every #anchor at an element
// with that id. Exits 1 and lists the broken ones.
import fs from 'node:fs';
import path from 'node:path';

const OUT = path.resolve(import.meta.dirname, '../out');
if (!fs.existsSync(OUT)) throw new Error('out/ not found: run the build first');

const pages = new Map();
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.html')) pages.set(p, fs.readFileSync(p, 'utf8'));
  }
})(OUT);

const idsOf = new Map();
const ids = (file) => {
  if (!idsOf.has(file)) idsOf.set(file, new Set([...pages.get(file).matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])));
  return idsOf.get(file);
};
const decode = (s) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"');

function target(urlPath) {
  const p = path.join(OUT, decodeURIComponent(urlPath));
  if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  const index = path.join(p, 'index.html');
  return fs.existsSync(index) ? index : null;
}

const broken = [];
for (const [file, html] of pages) {
  if (file.endsWith('404.html') || file.includes('_not-found')) continue;
  for (const m of html.matchAll(/\shref="([^"]+)"/g)) {
    const href = decode(m[1]);
    if (!href.startsWith('/') || href.startsWith('//') || href.startsWith('/_next/')) {
      if (href.startsWith('#')) {
        const id = decodeURIComponent(href.slice(1));
        if (id && !ids(file).has(id)) broken.push(`${path.relative(OUT, file)} → ${href} (no such anchor)`);
      }
      continue;
    }
    const [p, hash] = href.split('#');
    const t = target(p.split('?')[0]);
    if (!t) broken.push(`${path.relative(OUT, file)} → ${href}`);
    else if (hash && t.endsWith('.html') && !ids(t).has(decodeURIComponent(hash)))
      broken.push(`${path.relative(OUT, file)} → ${href} (no such anchor)`);
  }
}
const unique = [...new Set(broken)];
for (const b of unique) console.log(b);
console.log(`${pages.size} pages checked, ${unique.length} broken links`);
process.exit(unique.length ? 1 : 0);
