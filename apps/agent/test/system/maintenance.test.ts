import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchError } from '../../src/system/maintenance.ts';

test('fetchError: a repository git may not read answers UPDATE_GITHUB_REPO_NOT_FOUND', () => {
  for (const stderr of [
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    "remote: Repository not found.\nfatal: repository 'https://github.com/example/hangar.git/' not found",
    "remote: Invalid username or token.\nfatal: Authentication failed for 'https://github.com/example/hangar.git/'",
    "fatal: unable to access 'https://github.com/example/hangar.git/': The requested URL returned error: 403",
  ]) {
    const e = fetchError(stderr);
    assert.equal(e.code, 'UPDATE_GITHUB_REPO_NOT_FOUND', stderr);
    assert.equal(e.status, 502);
    assert.match(e.message, /^git fetch failed: /);
  }
});

test('fetchError: an unreachable remote answers UPDATE_REMOTE_UNREACHABLE', () => {
  for (const stderr of [
    "fatal: unable to access 'https://github.com/example/hangar.git/': Could not resolve host: github.com",
    "fatal: unable to access 'https://github.com/example/hangar.git/': Failed to connect to github.com port 443",
  ])
    assert.equal(fetchError(stderr).code, 'UPDATE_REMOTE_UNREACHABLE', stderr);
});

test('fetchError: anything else keeps git’s words without a code', () => {
  const e = fetchError("fatal: couldn't find remote ref main");
  assert.equal(e.code, undefined);
  assert.match(e.message, /couldn't find remote ref main/);
});
