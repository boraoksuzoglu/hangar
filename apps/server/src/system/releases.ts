// Hangar's own versions: the running version, semantic version ordering,
// stable releases (git tags vX.Y.Z on GitHub) and CHANGELOG.md sections.
//
// The version lives in the VERSION file at the repo root (one line, e.g.
// 0.2.0). ./hangar passes it to the image build (HANGAR_VERSION →
// HANGAR_BUILD_VERSION), like the commit; the file itself is in the image too.

import fs from 'node:fs';
import path from 'node:path';
import { config } from '../lib/config.ts';

const ROOT = path.resolve(import.meta.dirname, '../../../..');

function readRoot(name: string): string | null {
  try {
    return fs.readFileSync(path.join(ROOT, name), 'utf8');
  } catch {
    return null;
  }
}

/** The version this core runs (baked into the image; the VERSION file next to the code otherwise). */
export function runningVersion(): string {
  const v = (config.buildVersion || readRoot('VERSION') || '').trim();
  return parseSemver(v) ? v.replace(/^v/, '') : '0.0.0';
}

/** The commit this core runs (baked into the image by ./hangar), if known. */
export const runningCommit = (): string | null =>
  /^[0-9a-f]{40}$/.test(config.buildCommit) ? config.buildCommit : null;

/** CHANGELOG.md of the running version. */
export const runningChangelog = (): string => readRoot('CHANGELOG.md') ?? '';

// ---------------- semantic versions ----------------

export type Semver = { major: number; minor: number; patch: number; pre: string[] };

export function parseSemver(s: string): Semver | null {
  const m =
    /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
      s.trim(),
    );
  return m ? { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split('.') : [] } : null;
}

/** semver.org precedence: < 0 when a is older than b. Unparsable versions sort first. */
export function compareSemver(a: string, b: string): number {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return (x ? 1 : 0) - (y ? 1 : 0);
  for (const k of ['major', 'minor', 'patch'] as const) if (x[k] !== y[k]) return x[k] - y[k];
  // A pre-release is older than its release; identifiers compare one by one.
  if (!x.pre.length || !y.pre.length) return (x.pre.length ? -1 : 0) + (y.pre.length ? 1 : 0);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && +p !== +q) return +p - +q;
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

export type Tag = { name: string; commit: string };
export type Release = { tag: string; version: string; commit: string };

/** Stable releases among git tags (vX.Y.Z only: pre-releases and other tags are left out), newest first. */
export function stableReleases(tags: Tag[]): Release[] {
  return tags
    .filter((t) => /^v\d+\.\d+\.\d+$/.test(t.name) && parseSemver(t.name))
    .map((t) => ({ tag: t.name, version: t.name.slice(1), commit: t.commit }))
    .sort((a, b) => compareSemver(b.version, a.version));
}

// ---------------- CHANGELOG.md ----------------

export type ChangelogSection = { version: string; date: string | null; body: string };

/**
 * Sections of a Keep a Changelog file: "## [1.2.0] - 2026-12-11",
 * "## 1.2.0 (2026-12-11)" or "## [Unreleased]". Link definitions at the end
 * ("[1.2.0]: https://…") are left out of the bodies.
 */
export function parseChangelog(md: string): ChangelogSection[] {
  const out: ChangelogSection[] = [];
  let cur: ChangelogSection | null = null;
  for (const line of md.replace(/\r\n/g, '\n').split('\n')) {
    const h = /^##\s+\[?([^\]\s]+)\]?(?:\s*[-–(]\s*(\d{4}-\d{2}-\d{2})\)?)?/.exec(line);
    if (h && !line.startsWith('###')) {
      if (cur) out.push(cur);
      const v = h[1].replace(/^v/, '');
      cur = { version: /^unreleased$/i.test(v) ? 'Unreleased' : v, date: h[2] ?? null, body: '' };
      continue;
    }
    if (!cur || /^\[[^\]]+\]:\s*\S+/.test(line)) continue;
    cur.body += line + '\n';
  }
  if (cur) out.push(cur);
  for (const s of out) s.body = s.body.trim();
  return out;
}

/** The released sections after `from` up to and including `to`, newest first. */
export function sectionsBetween(sections: ChangelogSection[], from: string, to: string): ChangelogSection[] {
  return sections
    .filter((s) => parseSemver(s.version) && compareSemver(s.version, from) > 0 && compareSemver(s.version, to) <= 0)
    .sort((a, b) => compareSemver(b.version, a.version));
}

// ---------------- commits (the main channel) ----------------

type CommitLike = { commit: string; subject: string; date?: string; author?: string };
// id: the area in lower case, or OTHER_GROUP for commits without one (the
// panel names that group in its own language; title is the English name).
export type CommitGroup<C extends CommitLike = CommitLike> = { id: string; title: string; commits: C[] };
export const OTHER_GROUP = 'other';

/**
 * Commits grouped by their "Area: …" prefix (Panel, Apps, MCP …), in the
 * order the groups first appear; merges are left out, at most `max` commits.
 */
export function groupCommits<C extends CommitLike>(
  commits: C[],
  max = 50,
): { groups: CommitGroup<C>[]; total: number; shown: number } {
  // A merge repeats what its branch brought (those commits are in the list too).
  const real = commits.filter((c) => !/^Merge\b/.test(c.subject));
  const groups: CommitGroup<C>[] = [];
  for (const c of real.slice(0, max)) {
    const m = /^([A-Za-zÇĞİÖŞÜçğıöşü][\w ./+-]{0,30}?):\s+\S/.exec(c.subject);
    const title = m ? m[1].trim() : 'Other';
    const id = m ? title.toLowerCase() : OTHER_GROUP;
    const g = groups.find((x) => x.id === id);
    if (g) g.commits.push(c);
    else groups.push({ id, title, commits: [c] });
  }
  // "Other" (no area) last.
  const last = (g: CommitGroup<C>) => (g.id === OTHER_GROUP ? 1 : 0);
  groups.sort((a, b) => last(a) - last(b));
  return { groups, total: real.length, shown: Math.min(real.length, max) };
}
