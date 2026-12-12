#!/bin/sh
# Cut a Hangar release locally: bump VERSION, turn the "Unreleased" section
# of CHANGELOG.md into the new version, commit, and create the tag vX.Y.Z.
# Nothing is pushed; the push command is printed at the end.
#
#   scripts/release.sh 0.3.0
#   scripts/release.sh 0.3.0 --allow-empty   (no Unreleased entries: an empty section)
#
# See https://hangar.borao.dev/en/docs/contributing/releasing/ (apps/website/content/docs/contributing/releasing.mdx).
set -eu

usage() { echo "usage: scripts/release.sh <X.Y.Z> [--allow-empty]" >&2; exit 2; }
die() { echo "release: $*" >&2; exit 1; }

[ $# -ge 1 ] || usage
NEW="${1#v}"
ALLOW_EMPTY=""
[ "${2:-}" = "--allow-empty" ] && ALLOW_EMPTY=1

echo "$NEW" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$' || die "not a semantic version: $1 (expected X.Y.Z)"
TAG="v$NEW"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
[ -f VERSION ] || die "VERSION not found in $ROOT"
[ -f CHANGELOG.md ] || die "CHANGELOG.md not found in $ROOT"

OLD="$(head -n 1 VERSION | tr -d ' \r')"
[ -z "$(git status --porcelain --untracked-files=no)" ] || die "the working tree has uncommitted changes; commit or stash them first"
git rev-parse -q --verify "refs/tags/$TAG" >/dev/null && die "tag $TAG already exists"

# The new version must be newer than the current one (numeric X.Y.Z order).
if [ "$OLD" = "$NEW" ]; then die "VERSION is already $NEW"; fi
newest="$(printf '%s\n%s\n' "${OLD%%-*}" "${NEW%%-*}" | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1)"
[ "$newest" = "${NEW%%-*}" ] || die "$NEW is not newer than $OLD"
# Same X.Y.Z: a pre-release is older than its release.
if [ "${OLD%%-*}" = "${NEW%%-*}" ] && [ "$OLD" = "${OLD%%-*}" ]; then die "$NEW is not newer than $OLD"; fi

BRANCH="$(git rev-parse --abbrev-ref HEAD)"
[ "$BRANCH" = main ] || echo "release: note: releasing from branch '$BRANCH', not main" >&2

grep -q '^## \[Unreleased\]' CHANGELOG.md || die "CHANGELOG.md has no '## [Unreleased]' section"
# Entries under Unreleased: any non-empty line before the next "## " heading.
entries="$(awk '/^## \[Unreleased\]/{on=1; next} on && /^## /{exit} on && NF{n++} END{print n+0}' CHANGELOG.md)"
if [ "$entries" = 0 ] && [ -z "$ALLOW_EMPTY" ]; then
  die "the Unreleased section of CHANGELOG.md is empty; add entries first (or pass --allow-empty)"
fi

DATE="$(date -u +%Y-%m-%d)"
tmp="$(mktemp)"
# Keep an empty Unreleased section on top, the old entries become the release.
awk -v v="$NEW" -v d="$DATE" '
  !done && /^## \[Unreleased\]/ { print; print ""; print "## [" v "] - " d; done=1; next }
  { print }
' CHANGELOG.md > "$tmp"
mv "$tmp" CHANGELOG.md
printf '%s\n' "$NEW" > VERSION

git add VERSION CHANGELOG.md
git commit -q -m "Release $TAG"
git tag -a "$TAG" -m "Hangar $NEW"

echo "Released $TAG locally ($OLD -> $NEW): commit $(git rev-parse --short HEAD), tag $TAG."
echo "Check it, then publish with:"
echo "  git push origin $BRANCH && git push origin $TAG"
