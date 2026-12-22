# AGENTS.md

Rules for AI coding agents (Claude Code, Codex, Cursor and others) working on Hangar. They apply to humans too. Other documents hold the details; this file only points at them.

- What Hangar is and how it fits together: [README.md](README.md)
- Setup, scripts, tests and pull requests: [CONTRIBUTING.md](CONTRIBUTING.md)
- The panel's design system: [DESIGN.md](DESIGN.md)
- The threat model: [SECURITY.md](SECURITY.md)

## Before you change anything

- **Hangar is a root-level control plane.** Only `apps/agent` holds the Docker socket (the agent, and on paired servers the failover guard it starts, `guard.ts`); `apps/server` (core) has no Docker access and talks to the agent over a token-authenticated socket. Keep this split. Never give the core Docker access, and never add a generic "run this command" route to the agent.
- Improve what exists; don't rewrite. Add no new framework, ORM, state library, UI kit or package without a concrete reason agreed in an issue.
- Read the code around your change first, and follow its patterns:
  - REST, MCP and CLI share one service layer in `apps/server/src`;
  - the agent runs commands through `exec.ts`, without a shell.

## UI changes

- **Read [DESIGN.md](DESIGN.md) before any UI change, and follow it.** Use the components in `apps/panel/src/ui.tsx` and the shared modules. Use the tokens in `apps/panel/src/index.css`.
- Don't:
  - write a second component for a job that already has one;
  - use the native `confirm()`, `prompt()` or `alert()`;
  - hard-code white, black or hex colours;
  - give controls rectangular corners.
- Check both themes (dark and light) and a 375 px wide viewport.
- Don't restyle or redesign existing screens unless the task asks for it.

## Text and languages

- **Every user-facing string goes through i18n** (react-i18next in the panel: `apps/panel/src/locales/<lang>/<namespace>.json`; the server's notifications and emails: `apps/server/src/locales/<lang>/<namespace>.json`). English is canonical; add the Turkish text too. Run `pnpm i18n:check`. See [CONTRIBUTING.md → Translations](CONTRIBUTING.md#translations) for files, key names, placeholders and plurals.
- **API errors use error codes.** Throw `new HttpError(status, 'SOME_CODE', params)` (`apps/server/src/errors.ts`) and add the code's English text to `apps/server/src/locales/en/errors.json` (plus Turkish). The panel shows it with `errorText(e)` from `apps/panel/src/api.ts`, which translates by code. Don't add free-text error messages that the panel shows as they are.
- **Don't make the panel match the server's words.** Texts the server stores (status messages, report lines) are English sentences; when the panel needs to decide something from them, send an id or a flag in the API response instead.
- **The website and the docs (`apps/website`) are English only.** Translations apply to the panel and the server's messages; don't add translated pages, messages or a language switch to the website.
- Code comments, log messages, MCP tool names, descriptions and schemas, and commit messages are **English**.
- Don't translate environment variable names, API field names, database identifiers or user content.

## Data and security

- **Database migrations are append-only.** Add a new entry at the end of the list in `apps/server/src/db.ts`. Never edit, reorder or remove a shipped migration; existing installs and old backups depend on the order.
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
