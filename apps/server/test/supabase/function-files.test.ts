import { test } from 'node:test';
import assert from 'node:assert/strict';
import { functionFiles } from '../../src/supabase/function-files.ts';

const f = (...names: string[]) => names.map((name) => ({ name, content: name }));
const shape = (r: ReturnType<typeof functionFiles>) => [r.files.map((x) => x.name), r.entrypoint, r.importMapPath];

test('function files: uploaded from the repository, under the folder of an older version', () => {
  const up = '/tmp/user_fn_abcdefghijklmnopqrst_dac60a76-857e-4175-b90a-84c1be629e2f_8/source/supabase/functions';
  assert.deepEqual(
    shape(
      functionFiles({
        files: f(`${up}/hello/index.ts`, `${up}/hello/deno.json`, `${up}/_shared/cors.ts`),
        entrypoint_path: 'supabase/functions/hello/index.ts',
        import_map_path: 'supabase/functions/hello/deno.json',
      }),
    ),
    [['hello/index.ts', 'hello/deno.json', '_shared/cors.ts'], 'hello/index.ts', 'hello/deno.json'],
  );
  // Alone in its folder: no folders are left.
  assert.deepEqual(
    shape(functionFiles({ files: f(`${up}/hello/index.ts`), entrypoint_path: 'supabase/functions/hello/index.ts' })),
    [['index.ts'], 'index.ts', undefined],
  );
});

test('function files: relative to the function, with a shared folder beside it', () => {
  assert.deepEqual(
    shape(functionFiles({ files: f('index.ts', '/tmp/_shared/cors.ts'), entrypoint_path: 'index.ts' })),
    [['user_fn/index.ts', '_shared/cors.ts'], 'user_fn/index.ts', undefined],
  );
  assert.deepEqual(shape(functionFiles({ files: f('index.ts', 'lib/a.ts') })), [
    ['index.ts', 'lib/a.ts'],
    'index.ts',
    undefined,
  ]);
});

test('function files: the entry point is given from another folder than the files', () => {
  const r = functionFiles({
    files: f('index.ts', 'lib/index.ts'),
    entrypoint_path: 'supabase/functions/delete-account/index.ts',
  });
  assert.equal(r.entrypoint, 'index.ts');
});

test('function files: no guess when the entry point could be several files or none', () => {
  assert.throws(
    () => functionFiles({ files: f('a/main.ts', 'b/main.ts'), entrypoint_path: 'c/main.ts' }),
    /entry point/,
  );
  assert.throws(() => functionFiles({ files: f('index.ts'), entrypoint_path: 'server.ts' }), /server\.ts is not among/);
  // Nothing can point outside what is stored.
  const r = functionFiles({ files: f('index.ts', '../../../etc/passwd'), entrypoint_path: 'index.ts' });
  assert.ok(r.files.every((x) => !x.name.startsWith('/') && !x.name.includes('..')));
});
