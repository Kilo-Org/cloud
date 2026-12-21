import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { NODE_RUNTIME_TEST_FILES, WORKERS_UNIT_TEST_FILES } from './test/vitest-suites';

/** Workers-runtime unit tests that are also pure route tests and run in the Node unit project. */
const NODE_COMPATIBLE_WORKERS_UNIT_TEST_FILES: readonly string[] = [
  'test/unit/native-signin.test.ts',
  'test/unit/signin-native-scope.test.ts',
];

export default defineConfig({
  resolve: {
    alias: {
      'cloudflare:workers': fileURLToPath(
        new URL('./test/node-cloudflare-workers.ts', import.meta.url).href
      ),
    },
  },
  test: {
    // `pnpm test` runs the unit, repo and script projects, which need no database.
    projects: [
      {
        extends: true,
        // Pure Node unit tests: no Workers runtime or bindings. The Workers-runtime unit tests
        // run in the Workers pool (vitest.config.ts).
        test: {
          name: 'unit',
          environment: 'node',
          include: ['test/unit/**/*.test.ts', ...NODE_RUNTIME_TEST_FILES],
          exclude: WORKERS_UNIT_TEST_FILES.filter(
            file => !NODE_COMPATIBLE_WORKERS_UNIT_TEST_FILES.includes(file)
          ),
          testTimeout: 20_000,
        },
      },
      {
        extends: true,
        test: {
          name: 'repo',
          environment: 'node',
          include: ['test/repo/**/*.test.ts'],
        },
      },
      {
        extends: true,
        // The sign-in pages' browser script, run in a fresh JavaScript context (node:vm), which
        // the Workers runtime does not offer, and the checks of the provider sign-in proof.
        test: {
          name: 'script',
          environment: 'node',
          include: ['test/script/**/*.test.ts'],
        },
      },
      {
        extends: true,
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
