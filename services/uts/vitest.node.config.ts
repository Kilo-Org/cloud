import { fileURLToPath } from 'node:url';
import blacksmith from '@useblacksmith/vitest';
import { defineConfig } from 'vitest/config';
import { NODE_RUNTIME_TEST_FILES, WORKERS_UNIT_TEST_FILES } from './test/vitest-suites';

const useBlacksmithTestSelection =
  process.env.BLACKSMITH_TEST_SELECTION === '1' ||
  (process.env.GITHUB_ACTIONS === 'true' && process.env.BLACKSMITH_TEST_SELECTION !== '0');

export default defineConfig({
  resolve: {
    alias: [
      {
        find: '@kilocode/web-shared/lib/constants',
        replacement: fileURLToPath(
          new URL('../../packages/web-shared/src/lib/constants.ts', import.meta.url).href
        ),
      },
    ],
  },
  plugins: useBlacksmithTestSelection
    ? [
        blacksmith({
          dependencies: {
            // Globs resolve from this config root; map repo-root pnpm patches
            // and fs-read migrations, scripts, wrangler configs and sources
            // that runtime import tracking cannot see.
            '**': [
              '../../patches/**',
              'migrations/**',
              'drizzle/**',
              'scripts/provision-kid-revoker-roles.sql',
              'scripts/**/*.ts',
              'scripts/local-db.sh',
              'scripts/local-postgres.env',
              'test/migration-gate.sh',
              'wrangler*.jsonc',
              '../../.github/workflows/ci.yml',
              'import-continuity-evidence.json',
              '../../**/wrangler*.json',
              '../../**/wrangler*.jsonc',
              '../../**/wrangler*.toml',
              '../../config/**',
              '../../dev/local/auth/workloads.json',
            ],
            'test/db/**/*.test.ts': ['src/**'],
            // The top-level directory guard must run for any change under
            // services/uts, including one that only adds a directory.
            'test/db/top-level-directories.test.ts': ['**'],
            'test/repo/**/*.test.ts': ['src/**'],
            'test/runtime/**/*.test.ts': ['src/**'],
            'test/script/**/*.test.ts': ['src/**'],
          },
        }),
      ]
    : [],
  test: {
    testTimeout: 15_000,
    // `pnpm test` runs the unit, repo and script projects, which need no database.
    projects: [
      {
        // Pure Node unit tests: no Workers runtime or bindings. The Workers-runtime unit tests
        // run in the Workers pool (vitest.config.ts).
        test: {
          name: 'unit',
          environment: 'node',
          include: ['test/unit/**/*.test.ts', ...NODE_RUNTIME_TEST_FILES],
          // The OAuth parameter test also runs in the Node unit project (`pnpm test:unit`).
          exclude: WORKERS_UNIT_TEST_FILES.filter(
            file => file !== 'test/unit/oauth-params.test.ts'
          ),
          testTimeout: 20_000,
        },
      },
      {
        test: {
          name: 'repo',
          environment: 'node',
          include: ['test/repo/**/*.test.ts'],
          testTimeout: 15_000,
        },
      },
      {
        // The sign-in pages' browser script, run in a fresh JavaScript context (node:vm), which
        // the Workers runtime does not offer, and the checks of the provider sign-in proof.
        test: {
          name: 'script',
          environment: 'node',
          include: ['test/script/**/*.test.ts'],
          testTimeout: 15_000,
        },
      },
      {
        // `pnpm test:postgres`. Needs the identity-store Postgres: `pnpm db:up` (see README,
        // "Local database and tests").
        test: {
          name: 'db',
          environment: 'node',
          include: ['test/db/**/*.test.ts'],
          globalSetup: ['test/db/global-setup.ts'],
          hookTimeout: 30_000,
          testTimeout: 20_000,
        },
      },
    ],
  },
});
