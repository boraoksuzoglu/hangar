#!/usr/bin/env node
// `pnpm --filter website gen`: regenerates every generated file of the
// website from the rest of the repository. The output is committed, so the
// website builds without running this (and without the other apps).
//
//   node scripts/gen.mjs            all generators
//   node scripts/gen.mjs mcp api    only some of them
import { genTokens } from './gen/tokens.mjs';
import { genMcp } from './gen/mcp.mjs';
import { genApi } from './gen/api.mjs';
import { genConfig } from './gen/config.mjs';
import { genErrors } from './gen/errors.mjs';

const ALL = { tokens: genTokens, mcp: genMcp, api: genApi, config: genConfig, errors: genErrors };
const pick = process.argv.slice(2);
for (const name of pick)
  if (!(name in ALL)) throw new Error(`unknown generator "${name}" (one of ${Object.keys(ALL).join(', ')})`);

for (const [name, run] of Object.entries(ALL)) {
  if (pick.length && !pick.includes(name)) continue;
  const written = await run();
  for (const f of written) console.log(`[gen:${name}] ${f}`);
}
// Generators that import server modules can leave timers behind.
process.exit(0);
