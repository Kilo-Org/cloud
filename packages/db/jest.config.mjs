/**
 * The database-backed suites in this package — `schema.test.ts`, the
 * commit-switch repository test, and the webhook-events partitioning test —
 * connect to `POSTGRES_URL` and need a migrated
 * database to run against. The `workspace-tests` matrix that runs this package's
 * `test` script provides no database, so `test` covers the suites that need
 * none, including the migration-journal guard (which reads generated files
 * only) and the spend-alert schema guard.
 *
 * To run the database-backed suites, point `POSTGRES_URL` at a migrated database
 * and run `jest --testPathIgnorePatterns /node_modules/`.
 */
const databaseBackedSuites = [
  '<rootDir>/src/schema.test.ts',
  '<rootDir>/src/kiloclaw-commit-switch-qualification-repository.test.ts',
  '<rootDir>/src/webhook-events-partitioning.test.ts',
  '<rootDir>/src/device-session-realtime-outbox.test.ts',
];

/** @type {import('jest').Config} */
export default {
  testEnvironment: 'node',
  // The database-backed suites above are filtered out in environments without a
  // migrated database. When explicitly targeting one of them in such an
  // environment, pass `--passWithNoTests` on that command line instead of
  // enabling it for the package's `test` script, so a broken or empty suite
  // run cannot report success.
  transform: {
    '^.+\\.(t|j)sx?$': [
      '@swc/jest',
      {
        jsc: {
          parser: {
            syntax: 'typescript',
          },
        },
      },
    ],
  },
  testMatch: ['<rootDir>/src/**/*.test.ts'],
  testPathIgnorePatterns: ['/node_modules/', ...databaseBackedSuites],
};
