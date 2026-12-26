/**
 * The database-backed suites in this package — `schema.test.ts`, the
 * commit-switch repository test, and the webhook-events partitioning test —
 * connect to `POSTGRES_URL` and need a migrated
 * database to run against. The `workspace-tests` matrix that runs this package's
 * `test` script provides no database, so `test` covers the suites that need
 * none, including the migration-journal guard (which reads generated files
 * only) and the spend-alert schema guard. The web suite runs the database-backed
 * ones in CI; keep the list in `apps/web/jest.config.ts` in sync.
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

// An explicitly targeted run of the schema suite (for example
// `jest src/schema.test.ts -t <name>`) is allowed when a database is
// configured; default `pnpm test` coverage stays DB-free.
const explicitSchemaSuiteRun =
  Boolean(process.env.POSTGRES_URL) &&
  process.argv.slice(2).some(arg => /(?:^|\/)schema\.test\.ts$/.test(arg));
const ignoredSuites = explicitSchemaSuiteRun
  ? databaseBackedSuites.filter(suite => !suite.endsWith('/schema.test.ts'))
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
