// Error code reference, generated from the server's English error catalog,
// apps/server/src/locales/en/errors.json (code → message template with
// {{param}} placeholders). Until the catalog exists nothing is written, and
// the API page describes the error format only.
import fs from 'node:fs';
import path from 'node:path';
import { BANNER_MD, DOCS, REPO, code, front, mdx, write } from './util.mjs';

const CATALOG = 'apps/server/src/locales/en/errors.json';

const L = {
  title: 'Error codes',
  description: 'Every machine-readable error code the API and the MCP tools can return.',
  intro:
    'Generated from the error catalog in the server code. `code` never changes with the language or between releases; `message` is the English text with the `params` filled in. `{{name}}` marks where a parameter goes.',
  cols: ['Code', 'Message'],
};

export async function genErrors() {
  const file = path.join(REPO, CATALOG);
  if (!fs.existsSync(file)) {
    console.log(`[gen:errors] ${CATALOG} not found: skipped (the API page documents the error format only)`);
    return [];
  }
  const en = JSON.parse(fs.readFileSync(file, 'utf8'));
  const out = [front({ title: L.title, description: L.description }), BANNER_MD(CATALOG), '', L.intro, ''];
  out.push(`| ${L.cols.join(' | ')} |`, '| --- | --- |');
  for (const c of Object.keys(en).sort()) out.push(`| ${code(c)} | ${mdx(en[c])} |`);
  return [write(path.join(DOCS, 'api/errors.mdx'), out.join('\n') + '\n')];
}
