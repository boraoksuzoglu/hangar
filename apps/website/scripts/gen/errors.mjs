// Error code reference, generated from the server's error catalog:
// apps/server/src/locales/<lang>/errors.json (code → message template with
// {{param}} placeholders), the files the server answers with and the panel
// translates from. Until the catalog exists nothing is written, and the API
// page describes the error format only.
import fs from 'node:fs';
import path from 'node:path';
import { BANNER_MD, DOCS, REPO, code, front, mdx, write } from './util.mjs';

const CATALOG = (lang) => `apps/server/src/locales/${lang}/errors.json`;

const T = {
  en: {
    title: 'Error codes',
    description: 'Every machine-readable error code the API and the MCP tools can return.',
    intro:
      'Generated from the error catalog in the server code. `code` never changes with the language or between releases; `message` is the English text with the `params` filled in. `{{name}}` marks where a parameter goes.',
    cols: ['Code', 'Message'],
  },
  tr: {
    title: 'Hata kodları',
    description: 'API’nin ve MCP araçlarının döndürebileceği bütün makinece okunabilir hata kodları.',
    intro:
      'Sunucu kodundaki hata kataloğundan üretilir. `code` dile ve sürüme göre değişmez; API’nin `message` alanı her zaman İngilizcedir, panel kodu kullanarak aşağıdaki Türkçe metni gösterir. `{{name}}`, bir parametrenin geldiği yerdir.',
    cols: ['Kod', 'Mesaj'],
  },
};

function read(lang) {
  const file = path.join(REPO, CATALOG(lang));
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

export async function genErrors() {
  const en = read('en');
  if (!en) {
    console.log(`[gen:errors] ${CATALOG('en')} not found: skipped (the API page documents the error format only)`);
    return [];
  }
  const tr = read('tr') ?? {};
  const codes = Object.keys(en).sort();
  const page = (lang) => {
    const L = T[lang];
    const out = [front({ title: L.title, description: L.description }), BANNER_MD(CATALOG('en')), '', L.intro, ''];
    out.push(`| ${L.cols.join(' | ')} |`, '| --- | --- |');
    for (const c of codes) out.push(`| ${code(c)} | ${mdx(lang === 'tr' ? (tr[c] ?? en[c]) : en[c])} |`);
    return out.join('\n') + '\n';
  };
  return [
    write(path.join(DOCS, 'api/errors.mdx'), page('en')),
    write(path.join(DOCS, 'api/errors.tr.mdx'), page('tr')),
  ];
}
