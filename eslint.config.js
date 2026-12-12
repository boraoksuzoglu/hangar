// ESLint flat config. Formatting is Prettier's job (eslint-config-prettier
// turns off every rule that would fight it); this only catches bugs.
import { defineConfig, globalIgnores } from 'eslint/config';
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

export default defineConfig(
  // Vendored and runtime template files (templates/) are not Hangar's code.
  globalIgnores([
    '**/node_modules/',
    '**/dist/',
    'coverage/',
    'templates/',
    // The website's build output and Next.js' generated types.
    'apps/website/.next/',
    'apps/website/out/',
    'apps/website/next-env.d.ts',
  ]),
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2023, sourceType: 'module' },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: {
      // Unused variables are bugs or leftovers, but `_`-prefixed names and
      // rest siblings (`const { a, ...rest } = x`) are deliberate.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none', ignoreRestSiblings: true },
      ],
      // JSON from the agent, GitHub, Supabase and Docker is typed loosely on
      // purpose in many places; typing all of it is a separate refactor.
      '@typescript-eslint/no-explicit-any': 'off',
      // `catch {}` and empty `.catch(() => {})` handlers are used on purpose
      // for best-effort clean-up.
      'no-empty': ['error', { allowEmptyCatch: true }],
      // `let [a, b] = …` where only one of them is reassigned is fine.
      'prefer-const': ['error', { destructuring: 'all' }],
      // Errors are rethrown with a cleaned-up message on purpose: the original
      // can carry a URL with a token (webhooks, Telegram), so it is not kept as
      // `cause` (which would end up in the logs).
      'preserve-caught-error': 'off',
    },
  },
  {
    // The server, the agent and the scripts run on Node.
    files: [
      'apps/server/**',
      'apps/agent/**',
      'tools/**',
      'scripts/**',
      'tests/**',
      '*.js',
      'apps/panel/vite.config.ts',
    ],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    // The panel runs in the browser.
    files: ['apps/panel/src/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { 'react-hooks': reactHooks },
    // Only the classic hook rules for now. The React Compiler rules of the
    // plugin's recommended config (set-state-in-effect, refs, purity, …)
    // report about 40 places that need refactoring; turn them on after that.
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    // The website (Next.js): React components rendered at build time and in
    // the browser, plus Node scripts (generators, preview server).
    files: ['apps/website/**/*.{ts,tsx,mjs}'],
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  prettier,
);
