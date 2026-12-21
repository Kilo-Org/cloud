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
 * and either name the suite on the command line or run
 * `jest --testPathIgnorePatterns /node_modules/`.
 */
import { basename } from 'node:path';

const databaseBackedSuites = [
  '<rootDir>/src/schema.test.ts',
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
  testPathIgnorePatterns: [
    '/node_modules/',
    ...(nameDatabaseBackedSuiteExplicitly() ? [] : databaseBackedSuites),
  ],
};

function nameDatabaseBackedSuiteExplicitly() {
  return databaseBackedSuites.some(suite =>
    process.argv.slice(2).some(arg => arg.endsWith(basename(suite)))
  );
}
