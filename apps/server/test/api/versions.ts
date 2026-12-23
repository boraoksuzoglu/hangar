// Versions and updates of Hangar itself.

import { test } from 'node:test';
import {
  compareSemver,
  stableReleases,
  parseChangelog,
  sectionsBetween,
  groupCommits,
} from '../../src/system/releases.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { call, mcp } from './harness.ts';
import { member, admin } from './sign-in.ts';
import { fake, HEAD, dir, hangarCalls, hangarChangelogs, ghCalls } from './state.ts';

test('versions: semver order, stable tags, changelog sections, commit groups', () => {
  // semver.org precedence: numbers compare as numbers, a pre-release is older than its release.
  const sorted = [
    '0.10.0',
    '0.9.0',
    '1.0.0-rc.1',
    '1.0.0',
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '0.2.0',
  ].sort(compareSemver);
  assert.deepEqual(sorted, [
    '0.2.0',
    '0.9.0',
    '0.10.0',
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0-rc.1',
    '1.0.0',
  ]);
  assert.equal(compareSemver('v1.2.3', '1.2.3'), 0);
  assert.ok(compareSemver('nonsense', '0.0.1') < 0);
  const tags = ['v0.9.0', 'v0.10.0', 'v1.0.0-rc.1', 'v0.2.0', 'release-2026', 'v1.0', 'latest', 'v01.2.3'].map(
    (name, i) => ({ name, commit: String(i).repeat(40) }),
  );
  assert.deepEqual(
    stableReleases(tags).map((r) => r.tag),
    ['v0.10.0', 'v0.9.0', 'v0.2.0'],
    'pre-releases and other tags left out',
  );
  assert.equal(stableReleases(tags)[0].version, '0.10.0');
  assert.deepEqual(stableReleases([]), []);

  const md = [
    '# Changelog',
    'Intro text.',
    '## [Unreleased]',
    '- next',
    '## [0.10.0] - 2026-12-20',
    '### Added',
    '- **Big** thing',
    '## 0.9.0 (2026-12-18)',
    '- Nine',
    '## [0.2.0] - 2026-12-11',
    '- Two',
    '[0.10.0]: https://github.com/acme/hangar/compare/v0.9.0...v0.10.0',
  ].join('\r\n');
  const sections = parseChangelog(md);
  assert.deepEqual(
    sections.map((s) => [s.version, s.date]),
    [
      ['Unreleased', null],
      ['0.10.0', '2026-12-20'],
      ['0.9.0', '2026-12-18'],
      ['0.2.0', '2026-12-11'],
    ],
  );
  assert.equal(sections[1].body, '### Added\n- **Big** thing');
  assert.equal(sections[3].body, '- Two', 'link definitions are not part of a section');
  assert.deepEqual(
    sectionsBetween(sections, '0.2.0', '0.10.0').map((s) => s.version),
    ['0.10.0', '0.9.0'],
    'after the current version, up to the target, newest first',
  );
  assert.deepEqual(sectionsBetween(sections, '0.9.0', '0.9.0'), []);
  // The repo's own CHANGELOG.md parses, and its newest release is the VERSION file.
  const own = parseChangelog(fs.readFileSync(path.resolve(import.meta.dirname, '../../../../CHANGELOG.md'), 'utf8'));
  const version = fs.readFileSync(path.resolve(import.meta.dirname, '../../../../VERSION'), 'utf8').trim();
  // Before its release the VERSION section is headed "## [X.Y.Z] - Unreleased" (no date yet).
  const pending = /^## \[[^\]]+\] - Unreleased$/m.test(
    fs.readFileSync(path.resolve(import.meta.dirname, '../../../../CHANGELOG.md'), 'utf8'),
  );
  assert.equal(own[0].version, pending ? version : 'Unreleased');
  assert.equal(own.find((s) => s.version !== 'Unreleased')?.version, version);
  assert.ok(
    own.every(
      (s) =>
        s.version === 'Unreleased' || (pending && s.version === version) || /^\d{4}-\d{2}-\d{2}$/.test(s.date ?? ''),
    ),
    'every release has a date',
  );

  const c = (subject: string) => ({ commit: subject, subject });
  const g = groupCommits(
    [c('Panel: a'), c("Merge branch 'x'"), c('Fix b'), c('Apps: c'), c('panel: d'), c('Merge main: e')],
    3,
  );
  assert.deepEqual(
    g.groups.map((x) => [x.id, x.title, x.commits.map((y) => y.subject)]),
    [
      ['panel', 'Panel', ['Panel: a']],
      ['apps', 'Apps', ['Apps: c']],
      ['other', 'Other', ['Fix b']],
    ],
  );
  assert.deepEqual([g.total, g.shown], [4, 3], 'merges left out, at most max');
});

test('hangar versions: running version, update channel, main and stable checks, release notes, update, MCP', async () => {
  // Signed-in users see the version; strangers do not.
  assert.equal((await call('/api/state')).json.version, undefined);
  assert.equal((await call('/api/state', { cookie: member })).json.version, '0.2.0');
  assert.equal((await call('/api/system', { cookie: member })).status, 403);
  assert.equal(
    (await call('/api/system/update-channel', { method: 'PUT', cookie: member, body: { channel: 'stable' } })).status,
    403,
  );
  assert.equal((await call('/api/system/changelog', { cookie: member })).status, 403);

  fake.hangar = { githubRepo: 'acme/hangar' };
  let sys = (await call('/api/system', { cookie: admin })).json;
  assert.deepEqual(
    [sys.hangar.version, sys.hangar.commit, sys.hangar.channel, sys.version.version],
    ['0.2.0', HEAD, 'stable', '0.2.0'],
  );
  // New installs follow release tags; an install that existed before that
  // default (migration 32 marks it) keeps following main.
  const sdb = new DatabaseSync(path.join(dir, 'hangar.db'), { timeout: 10_000 });
  sdb.prepare(`INSERT INTO kv (key, value) VALUES ('update_channel_default', 'main')`).run();
  sys = (await call('/api/system', { cookie: admin })).json;
  assert.equal(sys.hangar.channel, 'main');

  // A check saved before channels existed still reads (main channel).
  sdb
    .prepare(
      `INSERT INTO kv (key, value) VALUES ('update_check', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(
      JSON.stringify({
        git: true,
        commit: HEAD,
        behind: [{ commit: 'b'.repeat(40), date: '2026-12-10T00:00:00Z', author: 'x', subject: 'Panel: old' }],
        ahead: 0,
        dirty: [],
        checkedAt: '2026-12-10T00:00:00Z',
      }),
    );
  sdb.close();
  sys = (await call('/api/system', { cookie: admin })).json;
  assert.equal(sys.update.channel, 'main');
  assert.equal(sys.update.available.commit, 'b'.repeat(40));
  assert.deepEqual(
    sys.update.groups.map((x: { title: string }) => x.title),
    ['Panel'],
  );

  // Main channel: the new commits grouped by area, merges left out, the target's VERSION, a compare link.
  let r = await call('/api/system/update-check', { method: 'POST', cookie: admin });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.channel, 'main');
  assert.equal(hangarCalls.at(-1)!.body.tag, undefined);
  assert.deepEqual(r.json.current, { version: '0.2.0', commit: HEAD });
  assert.deepEqual(r.json.available, { version: '0.3.0', commit: '1'.repeat(40), tag: null });
  assert.deepEqual(
    r.json.groups.map((x: { title: string; commits: { subject: string }[] }) => [
      x.title,
      x.commits.map((c) => c.subject),
    ]),
    [
      ['Panel', ['Panel: new Sistem page', 'Panel: footer']],
      ['Apps', ['Apps: faster deploys']],
      ['Other', ['Fix a typo']],
    ],
  );
  assert.equal(r.json.totalCommits, 75);
  assert.equal(r.json.compareUrl, `https://github.com/acme/hangar/compare/${HEAD}...${'1'.repeat(40)}`);
  assert.equal(r.json.target, undefined, "the agent's own fields stay inside");

  // Main channel, a repository git may not read (private, no GitHub App): the same clear error as stable's.
  fake.hangar.fetchError = {
    error: "git fetch failed: fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    code: 'UPDATE_GITHUB_REPO_NOT_FOUND',
  };
  r = await call('/api/system/update-check', { method: 'POST', cookie: admin });
  assert.equal(r.status, 502, r.text);
  assert.equal(r.json.code, 'UPDATE_GITHUB_REPO_NOT_FOUND');
  assert.doesNotMatch(r.json.message, /git fetch|Username/);
  fake.hangar.fetchError = {
    error: 'git fetch failed: Could not resolve host: github.com',
    code: 'UPDATE_REMOTE_UNREACHABLE',
  };
  r = await call('/api/system/update-check', { method: 'POST', cookie: admin });
  assert.equal(r.json.code, 'UPDATE_REMOTE_UNREACHABLE');
  delete fake.hangar.fetchError;

  // The channel: admins only, two values, the old check is dropped, the change is in the audit log.
  assert.equal(
    (await call('/api/system/update-channel', { method: 'PUT', cookie: admin, body: { channel: 'nightly' } })).status,
    400,
  );
  assert.equal(
    (await call('/api/system/update-channel', { method: 'PUT', cookie: admin, body: { channel: 'stable' } })).json
      .channel,
    'stable',
  );
  sys = (await call('/api/system', { cookie: admin })).json;
  assert.equal(sys.hangar.channel, 'stable');
  assert.equal(sys.update, null, 'the check of the other channel is gone');
  assert.ok(
    (await call('/api/audit?q=update_channel', { cookie: admin })).json.entries.some(
      (e: { action: string; target: string }) => e.action === 'hangar.update_channel' && e.target === 'stable',
    ),
  );

  // Stable: no release yet, then none newer than the running version.
  fake.hangarTags = [];
  const calls = hangarCalls.length;
  r = await call('/api/system/update-check', { method: 'POST', cookie: admin });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.available, r.json.latestRelease], [null, null]);
  fake.hangarTags = ['v0.1.0', 'v0.2.0', 'v0.2.0-rc.1', 'nightly'].map((name, i) => ({
    name,
    commit: { sha: String(i).repeat(40) },
  }));
  r = await call('/api/system/update-check', { method: 'POST', cookie: admin });
  assert.deepEqual([r.json.available, r.json.latestRelease], [null, '0.2.0']);
  assert.equal(hangarCalls.length, calls, 'nothing newer: the agent is not asked');

  // Stable: the newest vX.Y.Z by semver (0.10.0 > 0.9.0; pre-releases skipped), notes of every version in between.
  // v0.12.0 has no release (its tests are not done, or failed) and v0.13.0 only a draft: neither is offered.
  fake.hangarTags = [
    ...['v0.1.0', 'v0.2.0', 'v0.2.1', 'v0.9.0', 'v0.10.0', 'v0.11.0-rc.1', 'v1.0.0-beta.1', 'release'],
    ...['v0.12.0', 'v0.13.0'],
  ].map((name, i) => ({ name, commit: { sha: String(i).repeat(40) } }));
  hangarChangelogs['v0.10.0'] =
    '# Changelog\n\n## [Unreleased]\n\n## [0.10.0] - 2026-12-20\n\n### Added\n\n- **Big** thing\n\n## [0.9.0] - 2026-12-18\n\n- Nine\n\n## [0.2.0] - 2026-12-11\n\n- Two\n';
  fake.hangarReleases = [
    { tag_name: 'v0.13.0', body: '', draft: true, prerelease: false, published_at: null },
    { tag_name: 'v0.10.0', body: '', draft: false, prerelease: false, published_at: '2026-12-20T09:00:00Z' },
    {
      tag_name: 'v0.2.1',
      body: '- Hotfix from the release page',
      draft: false,
      prerelease: false,
      published_at: '2026-12-12T09:00:00Z',
    },
    {
      tag_name: 'v0.9.0',
      body: '- not used: the changelog has 0.9.0',
      draft: false,
      prerelease: false,
      published_at: '2026-12-18T09:00:00Z',
    },
  ];
  const gh = ghCalls.length;
  r = await call('/api/system/update-check', { method: 'POST', cookie: admin });
  assert.equal(r.status, 200, r.text);
  assert.equal(hangarCalls.at(-1)!.body.tag, 'v0.10.0');
  assert.deepEqual(r.json.available, { version: '0.10.0', commit: '9'.repeat(40), tag: 'v0.10.0' });
  assert.equal(r.json.latestRelease, '0.10.0');
  assert.deepEqual(
    r.json.notes.map((n: { version: string; date: string; source: string }) => [n.version, n.date, n.source]),
    [
      ['0.10.0', '2026-12-20', 'changelog'],
      ['0.9.0', '2026-12-18', 'changelog'],
      ['0.2.1', '2026-12-12', 'release'],
    ],
  );
  assert.equal(r.json.notes[0].body, '### Added\n\n- **Big** thing');
  assert.equal(r.json.notes[2].body, '- Hotfix from the release page');
  assert.equal(r.json.compareUrl, `https://github.com/acme/hangar/compare/${HEAD}...v0.10.0`);
  const repoCalls = ghCalls.slice(gh).filter((x) => x.includes('/repos/acme/hangar/'));
  assert.ok(repoCalls.some((x) => x.includes('CHANGELOG.md?ref=v0.10.0')));
  assert.ok(
    repoCalls.every((x) => x.endsWith(' ')),
    'a public repo is read without a token',
  );
  assert.equal(
    (await call('/api/system', { cookie: admin })).json.update.available.tag,
    'v0.10.0',
    'the check is kept',
  );

  // MCP: the version for everyone, the channel and a pending update for admins.
  const atok = (await call('/api/mcp/tokens', { method: 'POST', cookie: admin, body: { name: 'versions' } })).json
    .token;
  const mtok = (await call('/api/mcp/tokens', { method: 'POST', cookie: member, body: { name: 'versions-m' } })).json
    .token;
  const hs = JSON.parse(
    (await mcp(atok, 'tools/call', { name: 'hangar_status', arguments: {} })).json.result.content[0].text,
  ).hangar;
  assert.equal(hs.version, '0.2.0');
  assert.equal(hs.commit, HEAD);
  assert.match(hs.update_channel, /^stable/);
  assert.deepEqual(hs.update_available, { version: '0.10.0', commit: '9999999', release: 'v0.10.0' });
  const hm = JSON.parse(
    (await mcp(mtok, 'tools/call', { name: 'hangar_status', arguments: {} })).json.result.content[0].text,
  ).hangar;
  assert.deepEqual(hm, { version: '0.2.0', commit: HEAD });

  // Update: the agent gets the release tag; the audit log names it.
  r = await call('/api/system/update', { method: 'POST', cookie: admin });
  assert.equal(r.status, 202, r.text);
  assert.equal(r.json.started, true);
  assert.deepEqual(hangarCalls.at(-1), { path: '/hangar/update', body: { tag: 'v0.10.0' } });
  assert.ok(
    (await call('/api/audit?q=v0.10.0', { cookie: admin })).json.entries.some(
      (e: { action: string }) => e.action === 'hangar.update',
    ),
  );

  // A private repo: tags, changelog and releases with the GitHub App's installation token.
  fake.hangar = { githubRepo: 'example-org/private-site' };
  const gh2 = ghCalls.length;
  fake.hangarReleases = [];
  r = await call('/api/system/update-check', { method: 'POST', cookie: admin });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.available.tag, 'v0.13.0', 'a repo without any release: its tags count');
  const privCalls = ghCalls.slice(gh2).filter((x) => x.includes('/repos/example-org/private-site/'));
  assert.ok(privCalls.length >= 2 && privCalls.every((x) => x.endsWith(' token')), privCalls.join('\n'));
  assert.equal(hangarCalls.at(-1)!.body.token, 'ghs_testtoken', 'the agent fetches with the token too');

  // The running version's changelog.
  const cl = (await call('/api/system/changelog', { cookie: admin })).json;
  assert.equal(cl.version, '0.2.0');
  assert.equal(
    cl.text,
    fs.readFileSync(path.resolve(import.meta.dirname, '../../../../CHANGELOG.md'), 'utf8'),
    "the repo's CHANGELOG.md",
  );

  // Back to main (the default), the fake agent as before.
  assert.equal(
    (await call('/api/system/update-channel', { method: 'PUT', cookie: admin, body: { channel: 'main' } })).status,
    200,
  );
  for (const t of (await call('/api/mcp/tokens', { cookie: admin })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: admin });
  for (const t of (await call('/api/mcp/tokens', { cookie: member })).json.tokens)
    await call(`/api/mcp/tokens/${t.id}`, { method: 'DELETE', cookie: member });
  fake.hangar = null;
});
