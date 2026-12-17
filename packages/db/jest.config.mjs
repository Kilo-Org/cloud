/**
 * The database-backed suites in this package — the commit-switch repository
 * test, the webhook-events partitioning test, and the device-session outbox
 * test — connect to `POSTGRES_URL` and need a migrated database to run against.
 * The `workspace-tests` matrix that runs this package's `test` script provides
 * no database, so `test` covers the suites that need none, including the
 * migration-journal guard (which reads generated files only), the spend-alert
 * schema guard, and the non-database checks in `schema.test.ts` (its DB-backed
 * suites skip when `POSTGRES_URL` is unset).
 *
 * To run the database-backed suites, point `POSTGRES_URL` at a migrated database
 * and run `jest --testPathIgnorePatterns /node_modules/`.
 */
const databaseBackedSuites = [
  '<rootDir>/src/kiloclaw-commit-switch-qualification-repository.test.ts',
  '<rootDir>/src/webhook-events-partitioning.test.ts',
  '<rootDir>/src/device-session-realtime-outbox.test.ts',
];

/** @type {import('jest').Config} */
export default {
  testEnvironment: 'node',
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
