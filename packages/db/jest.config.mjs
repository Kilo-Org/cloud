/**
 * The database-backed suites in this package — `schema.test.ts`, the
 * commit-switch repository test, and the webhook-events partitioning test —
 * connect to `POSTGRES_URL` and need a migrated
 * database to run against. The `workspace-tests` matrix that runs this package's
 * `test` script provides no database, so `test` covers the suites that need
 * none, including the migration-journal guard (which reads generated files
 * only) and the spend-alert schema guard.
 *
 * When `POSTGRES_URL` is set, `schema.test.ts` runs against that database.
 */
const databaseBackedSuites = [
  '<rootDir>/src/schema.test.ts',
  '<rootDir>/src/kiloclaw-commit-switch-qualification-repository.test.ts',
  '<rootDir>/src/webhook-events-partitioning.test.ts',
  '<rootDir>/src/device-session-realtime-outbox.test.ts',
];

const ignoredSuites = process.env.POSTGRES_URL
  ? databaseBackedSuites.filter(suite => !suite.endsWith('schema.test.ts'))
  : databaseBackedSuites;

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
  testPathIgnorePatterns: ['/node_modules/', ...ignoredSuites],
};
