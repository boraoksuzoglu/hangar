import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attributes, objectFile } from '../../src/supabase/storage-files.ts';

const root = '/opt/x/volumes/storage/stub/stub';

test('an object is found where Storage keeps it, and never outside', () => {
  assert.equal(objectFile(root, ['pics', 'a/b.png', 'v1', null, null, null]), `${root}/pics/a/b.png/v1`);
  assert.equal(objectFile(root, ['pics', 'old.png', null, null, null, null]), `${root}/pics/old.png`);
  assert.equal(objectFile(root, ['pics', '../../../../.env', null, null, null, null]), null);
  assert.equal(objectFile(root, ['..', 'stub2/x', 'v', null, null, null]), null);
});

test('the attributes of a file, whatever its name', () => {
  assert.equal(
    attributes('/s/a\nb\\c', { type: 'image/png', cache: 'max-age=3600' }),
    '# file: /s/a\\012b\\134c\nuser.supabase.content-type=0saW1hZ2UvcG5n\nuser.supabase.cache-control=0sbWF4LWFnZT0zNjAw\n\n',
  );
  assert.equal(attributes('/s/a', { type: 'text/plain', cache: null }).split('\n').length, 4);
});
