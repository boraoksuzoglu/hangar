// Configuration: typed parsing, defaults, and one clear error that lists
// every invalid variable.

import test from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, envReader, type VarSpec } from '../../src/lib/env.ts';
import { loadAgentConfig } from '../../src/lib/config.ts';
import { AGENT_VARS } from '../../src/lib/config-vars.ts';

const problemsOf = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ConfigError, String(e));
    return e.problems;
  }
  return [];
};

test('the defaults alone are a valid agent configuration', () => {
  const c = loadAgentConfig({});
  assert.equal(c.home, '/opt/hangar');
  assert.equal(c.proxyMode, 'nginx');
  assert.equal(c.corePort, 54000);
  assert.equal(c.nginxDefaultServer, true);
  assert.equal(c.caddyLocalCerts, false);
  assert.equal(c.src, '/opt/hangar/src');
  assert.match(c.templates, /templates$/);
  assert.deepEqual(c.nginxExtraIncludes, []);
});

test('starting the agent needs a token', () => {
  assert.deepEqual(
    problemsOf(() => loadAgentConfig({}, { start: true })).map((p) => p.split(':')[0]),
    ['HANGAR_AGENT_TOKEN'],
  );
  assert.deepEqual(
    problemsOf(() => loadAgentConfig({ HANGAR_AGENT_TOKEN: 'x'.repeat(64) }, { start: true })),
    [],
  );
  assert.match(
    problemsOf(() => loadAgentConfig({ HANGAR_AGENT_TOKEN: 't', HANGAR_NODE_TOKEN: 'hgn_x' }, { start: true })).join(
      '\n',
    ),
    /HANGAR_PANEL_URL: is required on a joined server/,
  );
});

test('every invalid value is reported at once, by name, in English', () => {
  const problems = problemsOf(() =>
    loadAgentConfig({
      HANGAR_PROXY_MODE: 'ngnix',
      HANGAR_CORE_PORT: '70000',
      HANGAR_SOCKET_GID: 'abc',
      HANGAR_CADDY_LOCAL_CERTS: 'maybe',
      HANGAR_PANEL_URL: 'panel.example.com',
      HANGAR_HOME: 'relative/path',
      HANGAR_BUILD_MEMORY: 'lots',
      HANGAR_PUBLIC_IP: '1.2.3',
      HANGAR_LOG_FORMAT: 'xml',
    }),
  );
  const text = problems.join('\n');
  assert.equal(problems.length, 9, text);
  assert.match(text, /HANGAR_PROXY_MODE: must be one of nginx, caddy, none \(got "ngnix"\)/);
  assert.match(text, /HANGAR_CORE_PORT: must be at most 65535/);
  assert.match(text, /HANGAR_SOCKET_GID: must be a whole number/);
  assert.match(text, /HANGAR_CADDY_LOCAL_CERTS: must be true or false/);
  assert.match(text, /HANGAR_PANEL_URL: must be a URL/);
  assert.match(text, /HANGAR_HOME: must be an absolute path/);
  assert.match(text, /HANGAR_BUILD_MEMORY: must look like 512m/);
  assert.match(text, /HANGAR_PUBLIC_IP: must be an IPv4 address/);
  assert.match(text, /HANGAR_LOG_FORMAT: must be one of text, json/);
});

test('bools, lists, empty values and trailing slashes', () => {
  const specs: VarSpec[] = [
    { name: 'B', kind: 'bool', default: 'false', group: 'g', doc: '' },
    { name: 'L', kind: 'list', default: '', group: 'g', doc: '' },
    { name: 'U', kind: 'url', default: '', group: 'g', doc: '' },
    { name: 'I', kind: 'int', default: '5', group: 'g', doc: '' },
  ];
  for (const [v, want] of [
    ['on', true],
    ['YES', true],
    ['1', true],
    ['off', false],
    ['0', false],
    ['', false],
  ] as const)
    assert.equal(envReader(specs, { B: v }).bool('B'), want, v);
  const e = envReader(specs, { L: ' a, ,b ', U: 'https://x.example.com//', I: '' });
  assert.deepEqual(e.list('L'), ['a', 'b']);
  assert.equal(e.url('U'), 'https://x.example.com');
  assert.equal(e.int('I'), 5, 'an empty value means the default');
  e.finish();
  assert.throws(() => envReader(specs, {}).str('B'), /declared as bool/);
  assert.throws(() => envReader(specs, {}).int('NOPE'), /not declared/);
});

test('variable table: unique names, documented, defaults valid for their kind', () => {
  const names = AGENT_VARS.map((v) => v.name);
  assert.equal(new Set(names).size, names.length);
  for (const v of AGENT_VARS) {
    assert.match(v.name, /^HANGAR_[A-Z0-9_]+$/);
    assert.ok(v.doc.trim() && v.group.trim(), v.name);
    if (v.kind === 'enum') assert.ok(v.values?.includes(v.default ?? ''), v.name);
  }
});
