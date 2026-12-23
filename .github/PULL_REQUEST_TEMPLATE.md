<!-- Thanks for contributing! Please read CONTRIBUTING.md first. One feature or fix per pull request. -->

## What and why

<!-- What does this change, and why? Link the issue: "Closes #123". -->

## How it was tested

<!-- Commands you ran, scenarios you checked by hand. For UI changes: screenshots of the light and dark themes and of a 375 px wide view. -->

## Checklist

- [ ] `pnpm format:check`, `pnpm lint`, `pnpm typecheck` and `pnpm test` pass.
- [ ] Behaviour changes come with tests (or the PR explains why a test is not practical).
- [ ] `pnpm i18n:check` passes; user-facing text goes through i18n (English first, plus Turkish or a note that I need help with it).
- [ ] UI changes follow [DESIGN.md](https://github.com/boraoksuzoglu/hangar/blob/main/DESIGN.md).
- [ ] Docs, README and [CHANGELOG.md](https://github.com/boraoksuzoglu/hangar/blob/main/CHANGELOG.md) (under Unreleased) are updated where people who run Hangar will notice the change.
- [ ] Database changes are a **new** migration appended in `apps/server/src/lib/migrations.ts`; shipped migrations are not edited, reordered or removed.
- [ ] Security defaults are not weakened.
- [ ] No secrets, real domains, IP addresses or personal data, and no working notes, plans or reports in the diff.
