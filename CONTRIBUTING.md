# Contributing to Hangar

Thanks for helping. This guide covers the development setup, the checks a change has to pass, how to send a pull request and how to add or update a translation.

Before you start:

- For anything bigger than a small fix, open an issue first, so we can agree on the approach before you write the code.
- Report security problems privately, as described in [SECURITY.md](SECURITY.md), and never in a public issue.
- Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
- If you use an AI coding agent, point it at [AGENTS.md](AGENTS.md).

## Repository layout

| Path                                             | What it is                                                                                                |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `apps/server/`                                   | **core**: REST API, MCP endpoint, Studio gate, schedulers, SQLite. No Docker access.                      |
| `apps/agent/`                                    | **agent**: the only process with the Docker socket; a fixed API on a unix socket.                         |
| `apps/panel/`                                    | The web panel (React 19, Vite, Tailwind CSS 4). Its design system is described in [DESIGN.md](DESIGN.md). |
| `compose/`, `Dockerfile`, `hangar`, `install.sh` | Hangar's own installation: one image runs both core and agent.                                            |
| `host/nginx/`                                    | The host helper for `nginx` proxy mode (systemd units that issue certificates and write vhosts).          |
| `templates/supabase/upstream/`                   | Supabase's official `docker/` setup, vendored **unmodified**.                                             |
| `templates/supabase/hangar.override.yml`         | Hangar's only changes to the Supabase stack.                                                              |
| `templates/services/`                            | One-click service templates (`compose.yml` + `service.json`).                                             |
| `templates/splinter/`, `templates/migrate/`      | Supabase's linter SQL and the supabase.com export scripts (third-party, see `NOTICE`).                    |
| `templates/skills/`                              | The skill served to AI agents over MCP.                                                                   |
| `supabase-versions.yaml`                         | The tested Supabase version set.                                                                          |
| `tools/`                                         | `age-keygen.mjs` (backup key pair) and `dev-fake-agent.mjs` (panel development without Docker).           |
| `scripts/`                                       | Release, upstream sync and smoke-test scripts.                                                            |
| `tests/`                                         | End-to-end tests (`tests/ci/e2e.sh`, `tests/e2e/*.mjs`).                                                  |

The server and the agent are TypeScript that Node 24 runs directly (type stripping), with no build step. Only the panel is built.

## Development setup

You need:

- **Node.js 24** or newer;
- **pnpm**, in the version pinned in `package.json` (`packageManager`). The easiest way is `corepack enable`.

```bash
git clone https://github.com/boraoksuzoglu/hangar.git && cd hangar
corepack enable
pnpm install --frozen-lockfile
```

### Running the panel locally (no Docker)

For work on the panel and the API, run the real core against `tools/dev-fake-agent.mjs`. The fake agent answers the agent's API from memory: creating a project "works" in a second, and nothing touches Docker. It does not answer every route the real agent has, so a few screens may show an error. Use three terminals:

```bash
# 1. The fake agent, listening on a TCP port
node tools/dev-fake-agent.mjs 54981
```

```bash
# 2. The core on 127.0.0.1:54000, with a throwaway data directory
mkdir -p /tmp/hangar-dev
HANGAR_DATA=/tmp/hangar-dev \
HANGAR_AGENT_SOCKET=54981 \
HANGAR_PROXY_MODE=none \
HANGAR_PANEL_URL=http://localhost:5173 \
pnpm --filter server start
```

```bash
# 3. The panel with hot reload on http://localhost:5173 (it proxies /api to the core)
pnpm --filter panel dev
```

On first start the core writes a one-time setup link to `/tmp/hangar-dev/setup-url.txt`. Open it to create the first admin account.

- `HANGAR_PANEL_URL` must be the address you open in the browser: the API refuses changes whose `Origin` does not match it.
- `HANGAR_PROXY_MODE=none` turns off the panel host check and the proxy management.
- To try the built panel without Vite, run `pnpm build`, then start the core without `HANGAR_PANEL_URL`. It serves `apps/panel/dist` at http://127.0.0.1:54000.

### Working on the agent and Docker features

The agent manages real containers, proxies and files under `HANGAR_HOME`, so test it on a **throwaway Linux VM** (amd64 or arm64), never on a server you care about. Install your branch there with `sudo ./install.sh`, or run the end-to-end test below. After changing agent code, start the agent once before you push: a startup crash does not always show up in the typecheck.

## Scripts

Run these from the repository root.

| Command             | What it does                                                                   |
| ------------------- | ------------------------------------------------------------------------------ |
| `pnpm typecheck`    | `tsc` for server, agent and panel                                              |
| `pnpm lint`         | ESLint over the repository                                                     |
| `pnpm format`       | Prettier: rewrite files                                                        |
| `pnpm format:check` | Prettier: check only                                                           |
| `pnpm test`         | Unit and API tests (no Docker needed)                                          |
| `pnpm build`        | Build the panel into `apps/panel/dist`                                         |
| `pnpm i18n:check`   | Validate translation files against English (see [Translations](#translations)) |

Per app: `pnpm --filter panel dev`, `pnpm --filter server start` and `pnpm --filter agent start`. Each app also has its own `typecheck`, and server and agent have their own `test`.

## Tests

Tests come in tiers. The first runs anywhere; the others need Docker, root and a machine you can throw away.

1. **Unit and API tests: `pnpm test`.**
   - Needs nothing but Node.
   - The agent tests (`apps/agent/src/*.test.ts`) are unit tests.
   - The server tests include `apps/server/src/api.test.ts`. It starts the real core against a fake agent, a fake GitHub and a fake Telegram, then runs scenarios through the HTTP API and MCP.
   - Add or extend a test for every behaviour you change.
2. **Clean-install end-to-end: `sudo env "PATH=$PATH" tests/ci/e2e.sh --throwaway-machine`.**
   - It installs Hangar the way the README says (built-in Caddy, local certificates).
   - It creates projects, apps and services for real, backs them up to a local S3-compatible store and restores them.
   - It needs a fresh Linux VM with Docker, free ports 80 and 443, about 10 GB of disk and 6 GB of RAM. It writes to `/opt/hangar` and `/etc/hosts`.
   - Its disaster-recovery step wipes every Hangar project, service and volume on the machine. It refuses to start without `--throwaway-machine`, and refuses if it finds an existing Hangar install unless you also pass `--wipe-existing-hangar`.
3. **Checks against one project: `scripts/smoke.sh <slug>` and `tests/e2e/*.mjs`.**
   - These run supabase-js (auth, CRUD, RLS, realtime, storage), MCP and restore checks against a project on a **test** server.
   - **Never point them at production**: they create and delete data.

The panel has no automated tests yet. For UI changes, check the screens by hand in both themes and at a 375 px wide viewport.

## CI

GitHub Actions runs these checks ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) on every pull request and every push to `main`. A pull request needs all of them to pass. Run them locally before you push:

| Check                       | Locally                                                                                       |
| --------------------------- | --------------------------------------------------------------------------------------------- |
| Format                      | `pnpm format:check` (fix with `pnpm format`)                                                  |
| Lint                        | `pnpm lint`                                                                                   |
| Typecheck                   | `pnpm typecheck`                                                                              |
| Translations                | `pnpm i18n:check`                                                                             |
| Unit and API tests          | `pnpm test`                                                                                   |
| Panel build                 | `pnpm build`                                                                                  |
| Website build               | `pnpm --filter website build && pnpm --filter website check-links`                            |
| Shell scripts               | `sh -n <script>` and `shellcheck --severity=warning <script>` (see the workflow for the list) |
| Secret scan                 | `gitleaks git --config .gitleaks.toml --redact .`                                             |
| Dependency audit            | `pnpm audit --prod --audit-level high`                                                        |
| Docker image (amd64, arm64) | `docker buildx build --platform linux/amd64,linux/arm64 .` (or just your machine's platform)  |

Other workflows:

- **E2E** ([`e2e.yml`](.github/workflows/e2e.yml)) runs the clean-install test above on a fresh GitHub-hosted runner, weekly, on demand (Actions → E2E → Run workflow, on any branch) and for every release tag. It takes about 30 minutes.
- **Supabase update** ([`supabase-update.yml`](.github/workflows/supabase-update.yml)) checks weekly for a new Supabase self-hosted release and opens a pull request that updates `templates/supabase/upstream` and `supabase-versions.yaml`, then starts CI and E2E on it. If an image of that release lacks amd64 or arm64, it fails instead and opens no pull request.
- **Release** ([`release.yml`](.github/workflows/release.yml)) runs on a pushed `vX.Y.Z` tag: it checks `VERSION` and `CHANGELOG.md` against the tag, runs CI and the E2E test on the tagged commit, and creates the GitHub release from the changelog section only if both pass.
- **Dependabot** opens weekly update pull requests for npm packages, GitHub Actions and the Dockerfile's base images.

Every third-party action is pinned to a full commit SHA, and workflows get read-only permissions unless a job needs more.

## Commit conventions

We use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/):

```
<type>(<optional scope>): <summary in the imperative, lower case, no period>

<body: what changed and why, wrapped at about 72 characters>
```

- **Types:** `feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`. Add `!` after the type (`feat!:`) or a `BREAKING CHANGE:` footer when existing installs need manual steps.
- **Scopes (optional):** the area, e.g. `panel`, `server`, `agent`, `mcp`, `backups`, `proxy`, `install`, `i18n`, `templates`.
- **Atomic commits:** one logical change per commit, and each commit should pass the checks. Don't mix formatting-only changes with behaviour changes.
- Write commit messages, code comments and log messages in English.

Examples:

```
feat(apps): deploy only after required GitHub checks pass
fix(agent): validate WAL segment names before restoring
docs: explain trusted proxies for proxy mode none
```

## Pull requests

Before you open a pull request:

- [ ] `pnpm format:check`, `pnpm lint`, `pnpm typecheck` and `pnpm test` pass. Run `pnpm i18n:check` too if you touched any text.
- [ ] Behaviour changes come with tests, or an explanation of why a test is not practical.
- [ ] User-facing text goes through i18n. English is the source; add the Turkish text too, or say in the PR that you need help with it.
- [ ] API errors use error codes, not free-text messages that the panel shows as they are.
- [ ] UI changes follow [DESIGN.md](DESIGN.md). Include screenshots of the dark and light themes and of a phone-width (375 px) view.
- [ ] Changes people who run Hangar will notice have a line in [CHANGELOG.md](CHANGELOG.md) under the unreleased section: short, plain English, in the right group (Added, Changed, Fixed, Removed, Security).
- [ ] Database changes are a **new** migration appended to the list in `apps/server/src/db.ts`. Shipped migrations are never edited, reordered or removed.
- [ ] Security defaults are not weakened (agent token, HTTPS-only panel, `127.0.0.1` bindings, 2FA defaults, token scopes, the outbound URL guards).
- [ ] No secrets, real domains, IP addresses or personal data in code, fixtures, screenshots or commit messages. Use `example.com` and the [documentation IP ranges](https://datatracker.ietf.org/doc/html/rfc5737).
- [ ] No working notes, plans or reports committed. Keep them outside the repository; `.gitignore` ignores `/notes/` and `*.local.md`.

Keep pull requests focused: one feature or fix per PR. A maintainer will review it. Please answer the review comments with new commits, so the review stays easy to follow. The maintainer may squash commits when merging.

By contributing, you agree that your contribution is licensed under the project's license, [AGPL-3.0-only](LICENSE).

## Translations

English is Hangar's default language and the **source of truth** for every translation key; Turkish ships with it. Anyone can add a language, and no application code has to change to do it.

What is translated:

- the panel, through [react-i18next](https://react.i18next.com/). Resources are JSON files per language and feature namespace, in `apps/panel/src/locales/<lang>/<namespace>.json`. The languages the panel ships are listed in `apps/panel/src/i18n/locales.ts`;
- notifications, emails and the weekly report the server sends, in `apps/server/src/locales/<lang>/<namespace>.json`. The server supports a language when its folder exists;
- API errors. The server answers a stable error code with an English message; the codes are declared in `apps/server/src/errors.ts` and their texts are the server's catalog, `apps/server/src/locales/<lang>/errors.json`. The panel loads that catalog as its `errors` namespace and shows an error with `errorText()` from `apps/panel/src/api.ts`, which translates it by code;
- the one-click services' size names, hints and template descriptions: also server catalogs (`sizes.json`, `templates.json`), which the panel loads by id.

Texts the server stores once and shows to everyone (status messages, deployment errors, drill and verification report lines) are English.

### Which language people see

- **The panel:** the language saved to the user's account wins (they pick it in the account menu or **Account → Language**; it follows them to every device). Before that, the language chosen on this browser (stored in `localStorage` and a `hangar_locale` cookie, so the sign-in screen has it too). Without either, the **browser's preferred languages** are matched against the supported ones: a browser set to Turkish opens in Turkish, any other opens in English. This detection is deliberate; `DETECT_BROWSER_LOCALE` in `apps/panel/src/i18n/index.ts` turns it off (English on first visit for everyone). A language chosen on this browser before the user saved one is saved to their account at sign-in; a detected one is not.
- **Mail to one user** (login alerts, two-step login): that user's saved language, else the instance's notification language.
- **Channel notifications** (Telegram, email channels, Slack, …) and the weekly report: the instance's notification language, English by default (`PUT /api/notifications/locale`).

What is **not** translated: logs, MCP tool names, descriptions and schemas, environment variable names, API field names, database identifiers and content users wrote.

### Adding a language

1. Copy the English files to a folder named after the new locale's [BCP 47](https://www.rfc-editor.org/info/bcp47) code (`de`, `pt-BR`, …): `apps/panel/src/locales/en/` and `apps/server/src/locales/en/`.
2. Translate the values. Never change the keys.
3. Add the locale to `apps/panel/src/i18n/locales.ts`: its code, its name in its own language (e.g. `Deutsch`), its direction, and `complete: false` until every key is translated.
4. Run `pnpm i18n:check` and fix what it reports.
5. Open a pull request.

Partial translations are welcome. Any key missing in a language falls back to English, and `pnpm i18n:check` lists the missing keys so others can finish them.

### Updating translations

- To add or change a text, change **English first** (the `en` files), then Turkish, plus any other language you can.
- If you change what an English text means, update or remove its translations in the other languages in the same PR. Otherwise they keep showing the old meaning.
- Don't add a key in a non-English file only. The check rejects keys that English doesn't have.

### Key conventions

- Namespaces follow features, one file each: `common`, `nav`, `auth`, `account`, `overview`, `projects`, `apps`, `services`, `backups`, `domains`, `functions`, `groups`, `jobs`, `migrate`, `security`, `status`, `components`, the settings pages (`settings-ai`, `settings-audit`, `settings-backups`, `settings-email`, `settings-notifications`, `settings-servers`, `settings-system`, `settings-uptime`, `settings-users`) and `errors`. The list is in `apps/panel/src/i18n/resources.ts`.
- Keys are dot-separated `camelCase` and describe purpose, not wording: `list.new`, `restore.confirm` in their namespace. Renaming a text should not rename its key.
- Reuse `common:` for generic words such as Save, Cancel, Delete and Copy (`common:actions.save`), instead of adding the same text again.
- Error texts are keyed by the API error code in the server's catalog: `PROJECT_NOT_FOUND` in `apps/server/src/locales/<lang>/errors.json`, used as `errors:PROJECT_NOT_FOUND`.

### Placeholders and plurals

- Interpolation uses i18next syntax: `"Delete {{name}}?"`. Keep every placeholder exactly as it is in English. Don't translate, rename or drop it. You may move it within the sentence.
- Plurals use i18next suffixes based on `Intl.PluralRules`: `_one` and `_other` for English, plus `_zero`, `_two`, `_few` and `_many` as your language needs. The code passes `count`. Don't build plurals by joining strings.
- Dates, numbers, sizes and currencies are formatted by the code with `Intl` for the active language, so never write formatted values into a translation.
- Keep product names (Hangar, Supabase, GitHub), commands, code and environment variable names as they are.

### Documentation translation

The website and documentation (Fumadocs in `apps/website`, served at [hangar.borao.dev](https://hangar.borao.dev/en/docs/)) are written in English first. A translated page sits next to its English page (`page.tr.mdx` beside `page.mdx`). A page with no translation shows the English version. See the [translation guide](https://hangar.borao.dev/en/docs/contributing/translations/) for adding a language to the website.

### Right-to-left languages

RTL layout is not supported yet. To keep it possible later, prefer logical CSS utilities (`ms-*`, `me-*`, `ps-*`, `pe-*`, `start-*`, `end-*`, `text-start`) in new panel code; see [DESIGN.md](DESIGN.md#responsive-rules).

## Releases (maintainers)

Hangar uses [semantic versioning](https://semver.org/); `VERSION` at the repository root is the single source of truth.

- `scripts/release.sh X.Y.Z` bumps `VERSION`, turns the unreleased section of `CHANGELOG.md` into the new version, commits, and creates the annotated tag `vX.Y.Z`.
- `scripts/release.sh` without a version releases the version `VERSION` already holds when its changelog section is headed `## [X.Y.Z] - Unreleased` (the first release, 0.1.0): it dates the section and tags it.
- The script pushes nothing; it prints the push command. The pushed tag starts the Release workflow, which creates the GitHub release from the changelog section.
- Installations on the stable update channel (the default for new installs) pick up new tags. Installations on the `main` channel follow the newest commit.

Full details are in [Releasing](https://hangar.borao.dev/en/docs/contributing/releasing/).
