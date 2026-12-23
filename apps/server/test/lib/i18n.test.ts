// Server translations: English fallback, locale normalisation, and the
// shipped locale files (same keys and placeholders as English).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_LOCALE, SUPPORTED_LOCALES, createI18n, fixedT, normalizeLocale, t } from '../../src/lib/i18n.ts';

const DIR = path.join(import.meta.dirname, '../../src/locales');

test('a key missing in a language falls back to English, then to the key', () => {
  const i = createI18n({
    en: { notify: { hello: 'Hello {{name}}', only_en: 'English only' } },
    tr: { notify: { hello: 'Merhaba {{name}}' } },
  });
  assert.equal(i.t('notify:hello', { lng: 'tr', name: 'Ada' }), 'Merhaba Ada');
  assert.equal(i.t('notify:only_en', { lng: 'tr' }), 'English only');
  assert.equal(i.t('notify:hello', { lng: 'de', name: 'Ada' }), 'Hello Ada');
  assert.equal(i.t('notify:nope', { lng: 'tr' }), 'nope');
});

test('plurals follow the language rules', () => {
  const i = createI18n({ en: { x: { item_one: '{{count}} item', item_other: '{{count}} items' } } });
  assert.equal(i.t('x:item', { count: 1 }), '1 item');
  assert.equal(i.t('x:item', { count: 3 }), '3 items');
});

test('locale tags are normalised to a supported language or null', () => {
  assert.equal(DEFAULT_LOCALE, 'en');
  assert.equal(SUPPORTED_LOCALES[0], 'en');
  assert.ok(SUPPORTED_LOCALES.includes('tr'));
  assert.equal(normalizeLocale('tr-TR'), 'tr');
  assert.equal(normalizeLocale('TR'), 'tr');
  assert.equal(normalizeLocale('en_US'), 'en');
  assert.equal(normalizeLocale('xx'), null);
  assert.equal(normalizeLocale(''), null);
  assert.equal(normalizeLocale(42), null);
});

test('t() with the shipped files: English default and Turkish', () => {
  assert.equal(t(null, 'errors:PROJECT_NOT_FOUND'), 'Project not found.');
  assert.equal(t('xx', 'errors:PROJECT_NOT_FOUND'), 'Project not found.');
  assert.equal(fixedT('tr-TR')('errors:PROJECT_NOT_FOUND'), 'Proje bulunamadı.');
});

const flatten = (o: unknown, prefix = ''): Record<string, string> =>
  Object.entries(o as Record<string, unknown>).reduce<Record<string, string>>((acc, [k, v]) => {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object') Object.assign(acc, flatten(v, key));
    else acc[key] = String(v);
    return acc;
  }, {});
const vars = (s: string) => [...s.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]).sort();

test('every shipped language has the English namespaces, keys and placeholders', () => {
  const en = Object.fromEntries(
    fs
      .readdirSync(path.join(DIR, 'en'))
      .map((f) => [f, flatten(JSON.parse(fs.readFileSync(path.join(DIR, 'en', f), 'utf8')))]),
  );
  for (const locale of SUPPORTED_LOCALES) {
    if (locale === 'en') continue;
    for (const [file, keys] of Object.entries(en)) {
      const p = path.join(DIR, locale, file);
      assert.ok(fs.existsSync(p), `${locale}/${file} is missing`);
      const other = flatten(JSON.parse(fs.readFileSync(p, 'utf8')));
      // Plural forms differ between languages (_one/_few/...): compare base keys.
      const base = (k: string) => k.replace(/_(zero|one|two|few|many|other)$/, '');
      const enBase = new Set(Object.keys(keys).map(base));
      for (const k of Object.keys(other)) assert.ok(enBase.has(base(k)), `${locale}/${file}: unknown key ${k}`);
      for (const [k, v] of Object.entries(keys)) {
        if (!(k in other)) {
          if (/_(zero|one|two|few|many|other)$/.test(k)) continue;
          assert.fail(`${locale}/${file}: missing key ${k}`);
        }
        assert.deepEqual(vars(other[k]), vars(v), `${locale}/${file}: placeholders of ${k}`);
      }
    }
  }
});
