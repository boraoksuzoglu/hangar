#!/usr/bin/env node
// Rewrite supabase-versions.yaml from templates/supabase/upstream after
// scripts/sync-upstream.sh. Usage: node scripts/update-versions.mjs <commit> <YYYY-MM-DD> <version, e.g. 0.8.6>
// Prints a markdown summary of the image changes (for the PR body).
import fs from 'node:fs';
import path from 'node:path';

const [commit, date, version] = process.argv.slice(2);
if (
  !/^[0-9a-f]{40}$/.test(commit ?? '') ||
  !/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') ||
  !/^\d+\.\d+\.\d+$/.test(version ?? '')
) {
  console.error('usage: update-versions.mjs <40-char commit> <YYYY-MM-DD> <X.Y.Z>');
  process.exit(2);
}
const root = path.resolve(import.meta.dirname, '..');
const file = path.join(root, 'supabase-versions.yaml');
const up = path.join(root, 'templates/supabase/upstream');

function images(text) {
  const out = {};
  let inServices = false;
  let service = '';
  for (const line of text.split('\n')) {
    if (/^\S/.test(line)) {
      inServices = /^services:\s*$/.test(line);
      service = '';
      continue;
    }
    if (!inServices) continue;
    const s = /^ {2}([A-Za-z0-9_.-]+):\s*$/.exec(line);
    if (s) service = s[1];
    const im = /^ {4}image:\s*["']?([^"'\s#]+)["']?/.exec(line);
    if (im && service) out[service] = im[1];
  }
  return out;
}

const main = images(fs.readFileSync(path.join(up, 'docker-compose.yml'), 'utf8'));
const logs = images(fs.readFileSync(path.join(up, 'docker-compose.logs.yml'), 'utf8'));
const old = fs.readFileSync(file, 'utf8');
const oldImages = Object.fromEntries(
  [...old.slice(old.indexOf('\nimages:')).matchAll(/^ {2}([a-z0-9-]+): (\S+)$/gm)].map((m) => [m[1], m[2]]),
);

const header = old.slice(0, old.indexOf('upstream:'));
const lines = [
  header.trimEnd(),
  '',
  'upstream:',
  '  repo: https://github.com/supabase/supabase',
  '  path: docker',
  `  version: ${version}`,
  `  tag: self-hosted/v${version}`,
  `  commit: ${commit}`,
  `  date: ${date}`,
  '',
  '# Images pinned by the upstream compose at that commit.',
  '# Multi-arch (linux/amd64 + linux/arm64) is checked by the supabase-update',
  '# workflow with `docker buildx imagetools inspect`.',
  'images:',
  ...Object.entries(main).map(([k, v]) => `  ${k}: ${v}`),
  '  # optional (docker-compose.logs.yml)',
  ...Object.entries(logs)
    .filter(([k]) => !(k in main))
    .map(([k, v]) => `  ${k}: ${v}`),
  '',
];
fs.writeFileSync(file, lines.join('\n'));

const all = { ...main, ...Object.fromEntries(Object.entries(logs).filter(([k]) => !(k in main))) };
const changed = Object.keys({ ...oldImages, ...all }).filter((k) => oldImages[k] !== all[k]);
const pg = (s) => (s ? /:(\d+)\./.exec(s)?.[1] : null);
console.log(
  `Supabase self-hosted [v${version}](https://github.com/supabase/supabase/releases/tag/self-hosted/v${version}) (${date}, [\`${commit.slice(0, 7)}\`](https://github.com/supabase/supabase/tree/${commit}/docker)). Changelog: [CHANGELOG.md](https://github.com/supabase/supabase/blob/${commit}/docker/CHANGELOG.md).\n`,
);
if (changed.length) {
  console.log('| service | from | to |\n|---|---|---|');
  for (const k of changed) console.log(`| ${k} | ${oldImages[k] ?? '—'} | ${all[k] ?? 'removed'} |`);
} else console.log('Image versions are unchanged; only configuration files changed.');
if (pg(oldImages.db) && pg(all.db) && pg(oldImages.db) !== pg(all.db))
  console.log(
    `\n⚠️ **Postgres major version change (${pg(oldImages.db)} → ${pg(all.db)}).** Projects cannot be upgraded in place; they need a backup/restore into a new project.`,
  );
