// Design tokens: copied from the dashboard's stylesheet so the website and
// the panel are the same product. apps/panel/src/index.css stays the single
// source; this extracts its token blocks and the few shared utilities.
import fs from 'node:fs';
import path from 'node:path';
import { BANNER_CSS, REPO, WEBSITE, write } from './util.mjs';

const SOURCE = 'apps/panel/src/index.css';

// Top-level blocks to copy, by their exact prelude.
const BLOCKS = [
  '@theme',
  '@theme static',
  '@theme inline',
  ':root',
  ":root[data-theme='light']",
  '.hangar-bg',
  '.hangar-bg::before',
  '.hangar-bg::after',
  '@utility glass',
  '@utility glass-strong',
  '@utility num',
  '@utility eyebrow',
  '@keyframes hangar-flow',
  '@keyframes hangar-pulse',
  '@keyframes hangar-spin',
  '@keyframes hangar-rise',
];

/** Split a stylesheet into top-level `{ prelude, text }` blocks (comments kept with the next block). */
function topLevelBlocks(css) {
  const out = [];
  let i = 0;
  let start = 0;
  while (i < css.length) {
    if (css.startsWith('/*', i)) {
      i = css.indexOf('*/', i + 2) + 2;
      continue;
    }
    if (css[i] === '{') {
      let depth = 1;
      let j = i + 1;
      while (depth && j < css.length) {
        if (css.startsWith('/*', j)) j = css.indexOf('*/', j + 2) + 2;
        else {
          if (css[j] === '{') depth++;
          else if (css[j] === '}') depth--;
          j++;
        }
      }
      const head = css.slice(start, i);
      const prelude = head.replace(/\/\*[\s\S]*?\*\//g, '').trim();
      out.push({ prelude, text: css.slice(start, j).trim() });
      i = start = j;
      continue;
    }
    if (css[i] === ';') {
      // a statement such as @import or @custom-variant
      start = i + 1;
    }
    i++;
  }
  return out;
}

export async function genTokens() {
  const css = fs.readFileSync(path.join(REPO, SOURCE), 'utf8');
  const blocks = topLevelBlocks(css);
  const parts = [];
  for (const want of BLOCKS) {
    const b = blocks.find((x) => x.prelude === want);
    if (!b) throw new Error(`${SOURCE}: block "${want}" not found (did the panel stylesheet change?)`);
    parts.push(b.text);
  }
  const out = `${BANNER_CSS(SOURCE)}\n\n${parts.join('\n\n')}\n`;
  return [write(path.join(WEBSITE, 'src/styles/panel-tokens.generated.css'), out)];
}
