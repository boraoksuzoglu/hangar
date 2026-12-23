import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coerceArgs } from '../../src/mcp/args.ts';

test('MCP arguments sent as text get the schema type back', () => {
  const schema = {
    properties: {
      flag: { type: 'boolean' },
      port: { type: ['integer', 'null'] },
      list: { type: 'array' },
      obj: { type: 'object' },
      name: { type: 'string' },
      either: { type: ['string', 'array'] },
    },
  };
  assert.deepEqual(
    coerceArgs(schema, {
      flag: 'true',
      port: '3600',
      list: '["a","b"]',
      obj: '{"x":1}',
      name: 'true',
      either: '["x"]',
      extra: 'false',
    }),
    {
      flag: true,
      port: 3600,
      list: ['a', 'b'],
      obj: { x: 1 },
      name: 'true',
      either: '["x"]',
      extra: 'false',
    },
  );
  assert.deepEqual(coerceArgs(schema, { flag: 'yes', port: 'null', list: '[bad' }), {
    flag: 'yes',
    port: null,
    list: '[bad',
  });
  assert.deepEqual(coerceArgs(schema, { flag: false, port: 5 }), { flag: false, port: 5 });
});
