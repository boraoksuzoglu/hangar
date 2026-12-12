#!/bin/sh
# Copy the official Supabase docker/ setup, unchanged, into templates/supabase/upstream.
#
# Usage: scripts/sync-upstream.sh <tag-commit-or-branch>   (normally a self-hosted/vX.Y.Z tag)
# Then run scripts/update-versions.mjs <commit> <date> <version> (rewrites supabase-versions.yaml),
# review `git diff templates/supabase/upstream`, and run the e2e tests.
set -eu

ref="${1:?usage: sync-upstream.sh <commit-or-branch>}"
root="$(cd "$(dirname "$0")/.." && pwd)"
dest="$root/templates/supabase/upstream"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git clone --quiet --filter=blob:none --no-checkout https://github.com/supabase/supabase.git "$work/sb"
git -C "$work/sb" sparse-checkout set docker
git -C "$work/sb" checkout --quiet "$ref"

src="$work/sb/docker"
rm -rf "$dest"
mkdir -p "$dest"
cp "$src/docker-compose.yml" "$src/docker-compose.logs.yml" "$src/.env.example" "$dest/"
# The repository's license (Apache-2.0), kept next to the copy.
cp "$work/sb/LICENSE" "$dest/LICENSE"
# Manual steps per self-hosted release, shown in the panel before upgrading.
if [ -f "$src/upgrades.json" ]; then cp "$src/upgrades.json" "$dest/"; fi
cp -R "$src/volumes" "$dest/"
# Hangar has its own proxy setup.
rm -rf "$dest/volumes/proxy"

echo "Copied supabase/docker @ $(git -C "$work/sb" rev-parse HEAD)"
grep -n 'image:' "$dest/docker-compose.yml" "$dest/docker-compose.logs.yml"
