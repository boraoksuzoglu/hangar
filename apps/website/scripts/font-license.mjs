// After `next build`: the static export (out/) bundles the Manrope font files
// (from @fontsource-variable/manrope, via src/styles/global.css), so the SIL
// Open Font License travels with them (OFL-1.1 condition 2), served at
// /LICENSE-manrope.txt (see NOTICE). Like the panel's build, a missing or
// wrong license text fails the build.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, 'out');

function fail(msg) {
  console.error(`font-license: ${msg}`);
  process.exit(1);
}

if (!fs.existsSync(out)) fail(`${out} not found; run next build first`);
const text = fs.readFileSync(require.resolve('@fontsource-variable/manrope/LICENSE'), 'utf8');
if (!text.includes('SIL Open Font License')) fail('the Manrope LICENSE is not the OFL text');

// The export must actually contain the font (otherwise this file is stale).
const fonts = [];
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.woff2?$/.test(e.name)) fonts.push(p);
  }
};
walk(out);
if (!fonts.length) fail('no font files in out/; is Manrope still bundled? Update this script and NOTICE.');

fs.writeFileSync(path.join(out, 'LICENSE-manrope.txt'), text);
console.log(`font-license: out/LICENSE-manrope.txt written (${fonts.length} font files in the export)`);
