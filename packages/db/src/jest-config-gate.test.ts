import { describe, expect, it } from '@jest/globals';
import { execFileSync } from 'child_process';
import * as path from 'path';

const schemaSuite = '<rootDir>/src/schema.test.ts';
const otherDatabaseBackedSuites = [
  '<rootDir>/src/kiloclaw-commit-switch-qualification-repository.test.ts',
  '<rootDir>/src/webhook-events-partitioning.test.ts',
  '<rootDir>/src/device-session-realtime-outbox.test.ts',
];
const configPath = path.join(__dirname, '..', 'jest.config.mjs');

const databaseEnvVariables = [
  'POSTGRES_URL',
  'POSTGRES_URL_PRODUCTION',
  'USE_PRODUCTION_DB',
] as const;

async function loadIgnoredSuites(
  env: Partial<Record<(typeof databaseEnvVariables)[number], string>>,
  argv: string[]
): Promise<string[]> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const name of databaseEnvVariables) {
    delete childEnv[name];
  }
  Object.assign(childEnv, env);

  const stdout = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { pathToFileURL } from 'node:url';
const module = await import(pathToFileURL(process.env.JEST_CONFIG_PATH).href);
process.stdout.write(JSON.stringify(module.default.testPathIgnorePatterns));`,
      ...argv,
    ],
    { encoding: 'utf8', env: { ...childEnv, JEST_CONFIG_PATH: configPath } }
  );

  return JSON.parse(stdout) as string[];
}

describe('database-backed suite gate', () => {
  it('ignores every database-backed suite by default', async () => {
    const ignored = await loadIgnoredSuites({}, ['node', 'jest']);

    expect(ignored).toEqual(expect.arrayContaining([schemaSuite, ...otherDatabaseBackedSuites]));
  });

  it('allows an explicitly targeted schema run when POSTGRES_URL is configured', async () => {
    const ignored = await loadIgnoredSuites({ POSTGRES_URL: 'configured' }, [
      'node',
      'jest',
      'src/schema.test.ts',
      '-t',
      'coverage',
    ]);

    expect(ignored).not.toContain(schemaSuite);
    expect(ignored).toEqual(expect.arrayContaining(otherDatabaseBackedSuites));
  });

  it('keeps the schema suite ignored in production mode without the production URL', async () => {
    const ignored = await loadIgnoredSuites(
      { POSTGRES_URL: 'configured', USE_PRODUCTION_DB: 'true' },
      ['node', 'jest', 'src/schema.test.ts']
    );

    expect(ignored).toContain(schemaSuite);
  });

  it('allows the targeted schema run in production mode with the production URL', async () => {
    const ignored = await loadIgnoredSuites(
      {
        POSTGRES_URL: 'configured',
        POSTGRES_URL_PRODUCTION: 'prod-configured',
        USE_PRODUCTION_DB: 'true',
      },
      ['node', 'jest', 'src/schema.test.ts']
    );

    expect(ignored).not.toContain(schemaSuite);
  });

  it('ignores POSTGRES_URL_PRODUCTION when production mode is not enabled', async () => {
    const ignored = await loadIgnoredSuites({ POSTGRES_URL_PRODUCTION: 'prod-configured' }, [
      'node',
      'jest',
      'src/schema.test.ts',
    ]);

    expect(ignored).toContain(schemaSuite);
  });

  it('keeps database-backed suites ignored for a non-schema run', async () => {
    const ignored = await loadIgnoredSuites({ POSTGRES_URL: 'configured' }, [
      'node',
      'jest',
      'src/database-url.test.ts',
    ]);

    expect(ignored).toContain(schemaSuite);
  });
});
