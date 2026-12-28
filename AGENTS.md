# AGENTS.md

Rules for AI coding agents (Claude Code, Codex, Cursor and others) working on Hangar. They apply to humans too. Other documents hold the details; this file only points at them.

- What Hangar is and how it fits together: [README.md](README.md)
- Setup, scripts, tests and pull requests: [CONTRIBUTING.md](CONTRIBUTING.md)
- The panel's design system: [DESIGN.md](DESIGN.md)
- The threat model: [SECURITY.md](SECURITY.md)

## Where things are

Each app is split by subject, and the same subject has the same folder name everywhere: `apps`, `supabase`, `services`, `groups`, `domains`, `servers`, `backups`, `vpn`. To change how something works, look in the folder of its subject in the core, then in the agent, then in the panel.

| Folder                                                                                   | What is in it                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/`                                                                       | The **core**. `main.ts` starts it, `http.ts` puts the routes together, `cli.ts` is `./hangar`'s way in                                                                                 |
| `apps/server/src/routes/`                                                                | The REST API, one file per subject. They check who is asking and call the folders below                                                                                                |
| `apps/server/src/mcp/`                                                                   | The MCP server and its tools. They call the same functions as the routes                                                                                                               |
| `apps/server/src/{apps,supabase,services,groups,domains,servers,backups,vpn}/`           | What Hangar manages: the rules, the registry, the calls to the agent                                                                                                                   |
| `apps/server/src/{users,monitoring,system,lib}/`                                         | Accounts and rights; stats, alerts and notifications; Hangar's own updates; database, config, errors                                                                                   |
| `apps/agent/src/`                                                                        | The **agent**, the only one with Docker. `main.ts` holds its routes; `guard.ts` (failover), `dr.ts` (recovery) and `vpn-run.ts` (in the WireGuard container) are programs of their own |
| `apps/agent/src/{apps,supabase,services,backups,servers,proxy,failover,vpn,system,lib}/` | How it is done on a server: containers, files, dumps, nginx/Caddy, replication, WireGuard                                                                                              |
| `apps/panel/src/pages/<subject>/`                                                        | The **panel**'s pages. The page is the file named after it; its parts are next to it                                                                                                   |
| `apps/panel/src/{components,layout,lib,i18n}/`                                           | Shared components (`components/ui/` is the library), the frame around the pages, API client and helpers, languages                                                                     |
| `apps/{server,agent}/test/`                                                              | Tests, in the same folders as what they test. `apps/server/test/api/` runs the real core against a fake agent                                                                          |
| `apps/website/`                                                                          | hangar.borao.dev: landing page and docs. The API, MCP, error and config references are generated from the code                                                                         |
| `templates/`                                                                             | Compose files and settings of Supabase and the one-click services                                                                                                                      |
| `tests/`, `scripts/`                                                                     | End-to-end tests with real Docker; checks, release and helper scripts                                                                                                                  |

- Every source file starts with a comment that says what it is for. Keep it true, and write one for a new file.
- A file that only passes on what its parts export (`servers/move.ts` for `servers/move/`) is the way in: import from it, not from the parts.
- Put a new file into the folder of its subject; only programs live directly in `src/`. When a file grows past about 800 lines, split it by what its parts do.

## Before you change anything

- **Hangar is a root-level control plane.** Only `apps/agent` holds the Docker socket (the agent, and on paired servers the failover guard it starts, `guard.ts`); `apps/server` (core) has no Docker access and talks to the agent over a token-authenticated socket. Keep this split. Never give the core Docker access, and never add a generic "run this command" route to the agent.
- Improve what exists; don't rewrite. Add no new framework, ORM, state library, UI kit or package without a concrete reason agreed in an issue.
- Read the code around your change first, and follow its patterns:
  - REST, MCP and CLI share one service layer in `apps/server/src`;
  - the agent runs commands through `lib/exec.ts`, without a shell.

## UI changes

- **Read [DESIGN.md](DESIGN.md) before any UI change, and follow it.** Use the components in `apps/panel/src/components/ui/` and the shared modules in `components/`. Use the tokens in `apps/panel/src/index.css`.
- Don't:
  - write a second component for a job that already has one;
  - use the native `confirm()`, `prompt()` or `alert()`;
  - hard-code white, black or hex colours;
  - give controls rectangular corners.
- Check both themes (dark and light) and a 375 px wide viewport.
- Don't restyle or redesign existing screens unless the task asks for it.

## Text and languages

- **Every user-facing string goes through i18n** (react-i18next in the panel: `apps/panel/src/locales/<lang>/<namespace>.json`; the server's notifications and emails: `apps/server/src/locales/<lang>/<namespace>.json`). English is canonical; add the Turkish text too. Run `pnpm i18n:check`. See [CONTRIBUTING.md → Translations](CONTRIBUTING.md#translations) for files, key names, placeholders and plurals.
- **API errors use error codes.** Throw `new HttpError(status, 'SOME_CODE', params)` (`apps/server/src/lib/errors.ts`) and add the code's English text to `apps/server/src/locales/en/errors.json` (plus Turkish). The panel shows it with `errorText(e)` from `apps/panel/src/lib/api.ts`, which translates by code. Don't add free-text error messages that the panel shows as they are.
- **Don't make the panel match the server's words.** Texts the server stores (status messages, report lines) are English sentences; when the panel needs to decide something from them, send an id or a flag in the API response instead.
- **The website and the docs (`apps/website`) are English only.** Translations apply to the panel and the server's messages; don't add translated pages, messages or a language switch to the website.
- Code comments, log messages, MCP tool names, descriptions and schemas, and commit messages are **English**.
- Don't translate environment variable names, API field names, database identifiers or user content.

## Data and security

- **Database migrations are append-only.** Add a new entry at the end of the list in `apps/server/src/lib/migrations.ts`. Never edit, reorder or remove a shipped migration; existing installs and old backups depend on the order.
- **Never weaken security defaults**, including:
  - the agent token;
  - the HTTPS-only panel URL;
  - `127.0.0.1` port bindings;
  - two-step login defaults;
  - MCP token scopes (project, read-only, no destructive tools);
  - the outbound URL guards;
  - shell-free command execution;
  - name and path validation in the agent.
- If a task seems to need one of these changed, stop and ask.
- Never commit secrets, real domains, IP addresses or personal data. Use `example.com` and documentation IP ranges in code, tests and docs.
- Don't run destructive or paid tests against a real server. End-to-end scripts (`tests/ci/e2e.sh`, `scripts/smoke.sh`, `tests/e2e/*.mjs`) are for throwaway machines only. `tests/ci/e2e-move.mjs` is the exception: it runs two servers inside containers of its own and removes them.

## Keep the repository clean

- **Don't leave temporary files in the repository:** implementation plans, working notes, analyses, task reports, TODO lists or scratch scripts. Keep them outside the repository. `.gitignore` ignores `/notes/` and `*.local.md` for local notes, but they must never be committed.
- Don't add documentation files nobody asked for. User and operator docs live on the docs site; this repository keeps only the root documents and code comments.
- Don't commit generated output (`dist/`, coverage) or editor and agent configuration (`.claude/`, `.vscode/`).

## Before you commit

Run these from the repository root; all must pass:

```bash
pnpm format        # Prettier
pnpm lint          # ESLint
pnpm typecheck     # tsc for server, agent and panel
pnpm test          # unit and API tests (no Docker needed)
pnpm i18n:check    # translation files (when you touched any text)
```

- Make each commit atomic, using [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/): `feat(apps): …`, `fix(agent): …`, `docs: …`. Details are in [CONTRIBUTING.md](CONTRIBUTING.md#commit-conventions).
- User-visible changes get a line in [CHANGELOG.md](CHANGELOG.md).
- Don't push, force-push, tag, release or deploy unless you were asked to.
