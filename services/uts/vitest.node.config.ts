import { defineConfig } from 'vitest/config';
import { NODE_RUNTIME_TEST_FILES, WORKERS_UNIT_TEST_FILES } from './test/vitest-suites';

export default defineConfig({
  test: {
    // `pnpm test` runs the unit, repo and script projects, which need no database.
    projects: [
      {
        // Pure Node unit tests: no Workers runtime or bindings. The Workers-runtime unit tests
        // run in the Workers pool (vitest.config.ts).
        test: {
          name: 'unit',
          environment: 'node',
          include: ['test/unit/**/*.test.ts', ...NODE_RUNTIME_TEST_FILES],
          // oauth-params needs no Workers binding; it runs in both pools (Node needs `duplex`).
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
        },
      },
      {
        // The sign-in pages' browser script, run in a fresh JavaScript context (node:vm), which
        // the Workers runtime does not offer, and the checks of the provider sign-in proof.
        test: {
          name: 'script',
          environment: 'node',
          include: ['test/script/**/*.test.ts'],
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
        },
      },
    ],
  },
});
