// The twin a copy is tried with: closed off, and never taken for the app.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DockerApi } from '../../src/failover/docker.ts';
import { rehearse, twinOf } from '../../src/failover/rehearse.ts';

const copy = {
  Image: 'sha256:abc',
  Config: {
    Env: ['DATABASE_URL=postgres://zz'],
    Cmd: ['node', 'server.js'],
    Entrypoint: null,
    Labels: { 'hangar.app': 'shop' },
    ExposedPorts: { '3000/tcp': {} },
  },
  HostConfig: {
    Memory: 512,
    CapDrop: ['ALL'],
    NetworkMode: 'hangar_shop',
    PortBindings: { '3000/tcp': [{ HostPort: '4001' }] },
    RestartPolicy: { Name: 'unless-stopped' },
    Privileged: true,
  },
  Mounts: [
    { Type: 'volume', Source: '/var/lib/docker/volumes/up/_data', Name: 'up', Destination: '/app/uploads' },
    { Type: 'bind', Source: '/opt/hangar/x.key', Destination: '/run/secrets/x.key' },
    { Type: 'tmpfs', Source: '', Destination: '/tmp' },
  ],
};

test('the twin of a copy: the same program, without a network, a label or a place to write', () => {
  assert.deepEqual(twinOf(copy), {
    Image: 'sha256:abc',
    Env: ['DATABASE_URL=postgres://zz'],
    Cmd: ['node', 'server.js'],
    Labels: { 'hangar.app': '', 'hangar.rehearsal': '1' },
    HostConfig: {
      Memory: 512,
      CapDrop: ['ALL'],
      NetworkMode: 'none',
      RestartPolicy: { Name: 'no' },
      Binds: ['up:/app/uploads:ro', '/opt/hangar/x.key:/run/secrets/x.key:ro'],
    },
  });
});

/** Docker with one copy, whose twin ends the given way. */
function docker(twin: { start?: string; Running?: boolean; ExitCode?: number }) {
  const calls: string[] = [];
  const call = async (method: string, at: string) => {
    calls.push(`${method} ${at.split('?')[0]}`);
    if (at.startsWith('/containers/json')) return [{ Id: 'left-behind' }];
    if (at === '/containers/create') return { Id: 'twin' };
    if (at === '/containers/twin/start' && twin.start) throw new Error(twin.start);
    if (at === '/containers/twin/json')
      return { State: { Running: twin.Running ?? false, ExitCode: twin.ExitCode ?? 0, Error: '' } };
    return copy;
  };
  return { calls, api: { call } as unknown as DockerApi };
}

test('only a copy that cannot be started at all has failed, and nothing is left behind', async () => {
  for (const [twin, want] of [
    [{ Running: true }, null],
    [{ ExitCode: 1 }, null], // no database: that is to be expected
    [{ ExitCode: 127 }, 'shop-1: exit code 127'],
    [{ start: 'exec format error' }, 'shop-1: exec format error'],
  ] as const) {
    const d = docker(twin);
    assert.equal(await rehearse(d.api, ['shop-1'], 300), want);
    assert.ok(d.calls.includes('DELETE /containers/left-behind'));
    assert.equal(d.calls.at(-1), 'DELETE /containers/twin');
  }
});
