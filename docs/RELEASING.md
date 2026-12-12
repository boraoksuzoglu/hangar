# Releasing Hangar

Hangar uses [semantic versions](https://semver.org/): `MAJOR.MINOR.PATCH`,
`0.x` while it is young (a minor version may change behaviour; a patch only
fixes things). Pre-releases (`0.3.0-rc.1`) are possible, but installations
on the stable channel never pick them up.

## Where the version lives

| What                             | Where                                                                                                             |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Version (single source of truth) | `VERSION` at the repo root, one line: `0.1.0`                                                                     |
| Release notes                    | `CHANGELOG.md` ([Keep a Changelog](https://keepachangelog.com/en/1.1.0/)); new entries go under `## [Unreleased]` |
| A release                        | the annotated Git tag `vX.Y.Z` on `main` (optionally a GitHub release with the same notes)                        |

`./hangar up` / `./hangar update` read `VERSION` and the commit and pass them
to the image build (`HANGAR_VERSION`, `HANGAR_COMMIT` build args →
`HANGAR_BUILD_VERSION`, `HANGAR_BUILD_COMMIT`). `VERSION` and `CHANGELOG.md`
are also copied into the image. The panel (footer of Ayarlar, Ayarlar →
Sistem), `hangar_status` (MCP) and joined servers (their hello to the panel)
report the version baked into the running image. `./hangar version` prints
the checkout's and the running image's version.

## Update channels

Ayarlar → Sistem → **Güncelleme kanalı** (or `HANGAR_UPDATE_CHANNEL=stable|main`
in `hangar.env` as the default until the panel setting is changed):

- **En son (main)** (default): follows the newest commit on `main`. "Neler
  yeni?" lists the new commits grouped by their `Area:` prefix (at most 50;
  merges are left out) with a compare link on GitHub.
- **Kararlı sürümler**: follows the newest tag `vX.Y.Z` (pre-releases and
  other tags are ignored) that is newer than the running version. The tags,
  `CHANGELOG.md` at the tag and GitHub release texts are read through GitHub's
  REST API: without a token for a public repo, with the Hangar GitHub App's
  installation token for a private one. "Neler yeni?" shows the notes of every
  version between the running one and the new one (the `CHANGELOG.md`
  section; the GitHub release text when the changelog has none).

Either way the update is a fast-forward of the checkout (to `origin/main` or
to the tag's commit) followed by `./hangar update`; joined servers follow the
main server.

## Writing changelog entries

Add a line under `## [Unreleased]` with the change that matters to the
people who run Hangar, in the group it belongs to (`### Added`,
`### Changed`, `### Fixed`, `### Removed`, `### Security`). One short
sentence, plain English; the panel renders `**bold**`, `` `code` `` and
links. Internal refactors do not need an entry.

## Cutting a release

1. Make sure `main` is green and up to date (`git pull`), and that the
   `## [Unreleased]` section lists what is in the release.
2. Run the release script with the new version:

   ```sh
   scripts/release.sh 0.3.0
   ```

   It checks the working tree is clean, the tag does not exist and the version
   is newer than `VERSION`; writes `0.3.0` to `VERSION`; turns the Unreleased
   entries into `## [0.3.0] - <today>` (an empty Unreleased section stays on
   top); commits `Release v0.3.0`; and creates the annotated tag `v0.3.0`.
   Nothing is pushed. (`--allow-empty` releases without Unreleased entries.)

3. Check the commit (`git show`), then push the branch and the tag; the
   script prints the command:

   ```sh
   git push origin main && git push origin v0.3.0
   ```

4. Optional: a GitHub release for the tag with the same notes, e.g.

   ```sh
   gh release create v0.3.0 --title "Hangar 0.3.0" --notes "$(awk '/^## \[0.3.0\]/{on=1; next} on && /^## /{exit} on' CHANGELOG.md)"
   ```

Installations on the stable channel see the release at their next daily check
(or at once with "Kontrol et") and notify the admins (event "Güncelleme").

To undo a tag that was not pushed yet: `git tag -d v0.3.0 && git reset --hard HEAD~1`.
A pushed release is never moved or deleted; fix forward with `0.3.1`.
