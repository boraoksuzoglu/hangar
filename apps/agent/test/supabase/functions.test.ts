import { test } from 'node:test';
import assert from 'node:assert/strict';
import { topConfig } from '../../src/supabase/functions.ts';

const cfg = (files: Record<string, string>, entry: string, map?: string) => {
  const r = topConfig(
    Object.entries(files).map(([name, content]) => ({ name, content })),
    entry,
    map,
  );
  return r && JSON.parse(r);
};

test('functions: a deno.json beside a nested entry point also works from the top', () => {
  const deno = `{
    // made by the CLI
    "imports": { "zod": "npm:zod@3", "@/": "./lib/", "cors": "../_shared/cors.ts", "url": "https://x.example/a//b.ts", },
    "compilerOptions": { "jsx": "react-jsx" }, /* end */
  }`;
  assert.deepEqual(cfg({ 'hello/index.ts': '', 'hello/deno.json': deno }, 'hello/index.ts'), {
    imports: {
      zod: 'npm:zod@3',
      '@/': './hello/lib/',
      cors: './_shared/cors.ts',
      url: 'https://x.example/a//b.ts',
    },
    compilerOptions: { jsx: 'react-jsx' },
  });
});

test('functions: an import map, given, beside the entry point, or named by deno.json', () => {
  const map = '{"imports":{"a":"npm:a"},"scopes":{"./v/":{"b":"./b.ts"}}}';
  const want = { imports: { a: 'npm:a' }, scopes: { './v/': { b: './b.ts' } } };
  assert.deepEqual(cfg({ 'index.ts': '', 'import_map.json': map }, 'index.ts'), want);
  assert.deepEqual(cfg({ 'x/index.ts': '', 'm/my.json': map }, 'x/index.ts', 'm/my.json'), {
    imports: { a: 'npm:a' },
    scopes: { './m/v/': { b: './m/b.ts' } },
  });
  assert.deepEqual(
    cfg(
      { 'x/index.ts': '', 'x/deno.json': '{"importMap":"../import_map.json"}', 'import_map.json': map },
      'x/index.ts',
    ),
    want,
  );
});

test("functions: the user's own deno.json at the top is left alone; broken JSON is refused", () => {
  assert.equal(cfg({ 'index.ts': '', 'deno.json': '{}' }, 'index.ts'), null);
  assert.equal(cfg({ 'index.ts': '' }, 'index.ts'), null);
  assert.throws(
    () => cfg({ 'x/index.ts': '', 'x/deno.json': '{oops' }, 'x/index.ts'),
    /x\/deno\.json is not valid JSON/,
  );
});
