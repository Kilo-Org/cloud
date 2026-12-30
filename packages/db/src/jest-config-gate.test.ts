import { describe, expect, it } from '@jest/globals';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const packageRoot = path.join(__dirname, '..');
const manifestPath = path.join(packageRoot, 'database-backed-suites.json');
const suitePaths = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as string[];
const databaseBackedSuites = suitePaths.map(suite => `<rootDir>/${suite}`);
const schemaSuite = '<rootDir>/src/schema.test.ts';
const otherDatabaseBackedSuites = databaseBackedSuites.filter(suite => suite !== schemaSuite);
const configPath = path.join(packageRoot, 'jest.config.mjs');

const databaseEnvVariables = [
  'POSTGRES_URL',
  'POSTGRES_URL_PRODUCTION',
  'USE_PRODUCTION_DB',
] as const;

async function loadIgnoredSuites(
  env: Partial<Record<(typeof databaseEnvVariables)[number], string>>,
  argv: string[],
  targetConfigPath = configPath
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
    { encoding: 'utf8', env: { ...childEnv, JEST_CONFIG_PATH: targetConfigPath } }
  );

  return JSON.parse(stdout) as string[];
}

describe('database-backed suite manifest', () => {
  it('lists unique existing src test suites including the schema suite', () => {
    expect(suitePaths.length).toBeGreaterThan(0);
    expect(new Set(suitePaths).size).toBe(suitePaths.length);
    for (const suite of suitePaths) {
      expect(suite).toMatch(/^src\/[^/]+\.test\.ts$/);
      expect(fs.existsSync(path.join(packageRoot, suite))).toBe(true);
    }
    expect(suitePaths).toContain('src/schema.test.ts');
  });
});

describe('database-backed suite gate', () => {
  it('ignores every database-backed suite by default', async () => {
    const ignored = await loadIgnoredSuites({}, ['node', 'jest']);

    expect(ignored).toEqual(['/node_modules/', ...databaseBackedSuites]);
  });

  it('derives ignored suites from the sibling manifest', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'db-jest-config-'));
    try {
      const tempConfigPath = path.join(tempRoot, 'jest.config.mjs');
      const syntheticSuite = 'src/synthetic-database-backed.test.ts';
      fs.copyFileSync(configPath, tempConfigPath);
      fs.writeFileSync(
        path.join(tempRoot, 'database-backed-suites.json'),
        JSON.stringify([...suitePaths, syntheticSuite])
      );

      const ignored = await loadIgnoredSuites({}, ['node', 'jest'], tempConfigPath);

      expect(ignored).toEqual([
        '/node_modules/',
        ...databaseBackedSuites,
        `<rootDir>/${syntheticSuite}`,
      ]);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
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
