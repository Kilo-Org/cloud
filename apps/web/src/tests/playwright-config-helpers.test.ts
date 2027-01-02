import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PlaywrightTestConfig } from '@playwright/test';
import { loadE2eEnv } from '../../tests/e2e-env';
import {
  factoryDatabaseUrlFromPostgresUrl,
  kfactoryViewerBaseUrl,
  kfactoryViewerBlobStoreId,
  kfactoryViewerTokenPath,
} from '../../tests/kfactory-viewer/env';
import { createKfactoryViewerPlaywrightConfig } from '../../tests/kfactory-viewer/playwright-config';

const TOUCHED_ENV_KEYS = [
  'DOTENV_PRECEDENCE',
  'DOTENV_ONLY_ENV',
  'DOTENV_ONLY_TEST',
  'DOTENV_OVERRIDE',
  'DOTENV_OUTSIDE',
  'DOTENV_ENV_ONLY_PRESET',
  'DOTENV_FIRST_CALL',
  'DOTENV_SECOND_CALL',
  'POSTGRES_URL',
  'KFACTORY_VIEWER_MODE',
  'KFACTORY_VIEWER_PORT',
  'KFACTORY_VIEWER_BLOB_PORT',
  'KFACTORY_M0_LOCAL_REPORT_DIR',
  'E2E_FAKE_UTS_CLIENT_KEY',
];

let originalCwd: string;
let originalEnv: NodeJS.ProcessEnv;
let root: string;

function writeEnvFile(name: string, contents: string) {
  writeFileSync(join(root, name), contents);
}

type SingleWebServer = {
  command: string;
  url: string;
  reuseExistingServer: boolean;
  timeout: number;
  stdout: string;
  stderr: string;
  env: Record<string, string>;
};

function webServerOf(config: PlaywrightTestConfig): SingleWebServer {
  if (!config.webServer || Array.isArray(config.webServer)) {
    throw new Error('expected a single webServer config');
  }
  return config.webServer as SingleWebServer;
}

beforeEach(() => {
  originalCwd = process.cwd();
  originalEnv = { ...process.env };
  root = mkdtempSync(join(tmpdir(), 'playwright-config-helpers-'));
  process.chdir(root);
  for (const key of TOUCHED_ENV_KEYS) {
    delete process.env[key];
  }
});

afterEach(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  rmSync(root, { recursive: true, force: true });
});

describe('loadE2eEnv', () => {
  it('loads .env, .env.test, and .env.test.local in order', () => {
    writeEnvFile('.env', 'DOTENV_PRECEDENCE=from-env\nDOTENV_ONLY_ENV=env\n');
    writeEnvFile('.env.test', 'DOTENV_PRECEDENCE=from-test\nDOTENV_ONLY_TEST=test\n');
    writeEnvFile('.env.test.local', 'DOTENV_PRECEDENCE=from-local\n');

    const result = loadE2eEnv();

    expect(result).toEqual({
      DOTENV_PRECEDENCE: 'from-local',
      DOTENV_ONLY_ENV: 'env',
      DOTENV_ONLY_TEST: 'test',
    });
    expect(process.env.DOTENV_PRECEDENCE).toBe('from-local');
  });

  it('respects override flags per file and excludes unrelated env keys', () => {
    process.env.DOTENV_OVERRIDE = 'preexisting';
    process.env.DOTENV_ENV_ONLY_PRESET = 'preexisting';
    process.env.DOTENV_OUTSIDE = 'outside';
    writeEnvFile('.env', 'DOTENV_OVERRIDE=from-env\nDOTENV_ENV_ONLY_PRESET=from-env\n');
    writeEnvFile('.env.test', 'DOTENV_OVERRIDE=from-test\n');

    const result = loadE2eEnv();

    expect(result).toEqual({
      DOTENV_OVERRIDE: 'from-test',
      DOTENV_ENV_ONLY_PRESET: 'preexisting',
    });
    expect(result).not.toHaveProperty('DOTENV_OUTSIDE');
  });

  it('tracks parsed keys per call', () => {
    writeEnvFile('.env', 'DOTENV_FIRST_CALL=one\n');
    expect(loadE2eEnv()).toEqual({ DOTENV_FIRST_CALL: 'one' });

    writeEnvFile('.env', 'DOTENV_SECOND_CALL=two\n');
    expect(loadE2eEnv()).toEqual({ DOTENV_SECOND_CALL: 'two' });
  });
});

describe('createKfactoryViewerPlaywrightConfig', () => {
  const postgresUrl = `${'postgres'}:${'//'}127.0.0.1:5432/kilo`;

  it('derives enabled-mode settings from dotenv before invoking the callback', () => {
    process.env.POSTGRES_URL = postgresUrl;
    writeEnvFile(
      '.env.test',
      [
        'KFACTORY_VIEWER_MODE=enabled',
        'KFACTORY_VIEWER_PORT=3320',
        'KFACTORY_VIEWER_BLOB_PORT=4321',
        'KFACTORY_M0_LOCAL_REPORT_DIR=dotenv-report',
        'DOTENV_SERVER_VALUE=e2e',
      ].join('\n')
    );
    const seen: { mode?: string; reportDir?: string } = {};

    const config = createKfactoryViewerPlaywrightConfig(({ mode }) => {
      seen.mode = mode;
      seen.reportDir = process.env.KFACTORY_M0_LOCAL_REPORT_DIR;
      return {
        testDir: './tests/kfactory-m0-smoke',
        testMatch: /local\.spec\.ts/,
        outputDir: `${seen.reportDir}/playwright-artifacts`,
        timeout: 600_000,
        expect: { timeout: 30_000 },
      };
    });

    const factoryDatabaseUrl = factoryDatabaseUrlFromPostgresUrl(postgresUrl);
    const webServer = webServerOf(config);

    expect(seen).toEqual({ mode: 'enabled', reportDir: 'dotenv-report' });
    expect(config.testDir).toBe('./tests/kfactory-m0-smoke');
    expect(config.testMatch).toEqual(/local\.spec\.ts/);
    expect(config.outputDir).toBe('dotenv-report/playwright-artifacts');
    expect(config.timeout).toBe(600_000);
    expect(config.expect).toEqual({ timeout: 30_000 });
    expect(config.globalSetup).toBe('./tests/uts/global-setup.ts');
    expect(config.fullyParallel).toBe(false);
    expect(config.workers).toBe(1);
    expect(config.retries).toBe(0);
    expect(config.forbidOnly).toBe(!!process.env.CI);
    expect(config.reporter).toBe('list');
    const baseUrl = kfactoryViewerBaseUrl(3320);

    expect(config.use).toEqual({
      baseURL: baseUrl,
      trace: 'retain-on-failure',
    });
    expect(webServer.command).toBe('pnpm run copy:swagger-ui-assets && pnpm next dev -p 3320');
    expect(webServer.url).toBe(baseUrl);
    expect(webServer.reuseExistingServer).toBe(false);
    expect(webServer.timeout).toBe(180_000);
    expect(webServer.stdout).toBe('ignore');
    expect(webServer.stderr).toBe('pipe');
    expect(webServer.env).toMatchObject({
      DOTENV_SERVER_VALUE: 'e2e',
      NODE_ENV: 'development',
      DEBUG_SHOW_DEV_UI: 'true',
      APP_URL_OVERRIDE: baseUrl,
      NEXTAUTH_URL: baseUrl,
      PORT: '3320',
      LOCAL_EMAIL_OUTBOX_IN_AUTOMATED_TEST: '1',
      LOCAL_EMAIL_OPEN_BROWSER: 'false',
      FACTORY_DATABASE_URL: factoryDatabaseUrl,
      FACTORY_MIGRATION_DATABASE_URL: factoryDatabaseUrl,
      FACTORY_BLOB_STORE_ID: kfactoryViewerBlobStoreId,
      VERCEL_OIDC_TOKEN_FILE: kfactoryViewerTokenPath,
    });
    const blobUrl = new URL(webServer.env.VERCEL_BLOB_API_URL);
    expect(blobUrl.protocol).toBe('http:');
    expect(blobUrl.port).toBe('4321');
    expect(blobUrl.pathname).toBe('/');
  });

  it('blanks factory and blob env vars in missing-stores mode', () => {
    process.env.POSTGRES_URL = postgresUrl;
    process.env.KFACTORY_VIEWER_MODE = 'missing-stores';
    writeEnvFile('.env.test', 'FACTORY_DATABASE_URL=should-be-overridden\n');

    let seenMode: string | undefined;
    const config = createKfactoryViewerPlaywrightConfig(({ mode }) => {
      seenMode = mode;
      return {
        testDir: './tests/kfactory-viewer',
        testMatch: /access-variants\.spec\.ts/,
        timeout: 120_000,
        expect: { timeout: 15_000 },
      };
    });

    const webServer = webServerOf(config);

    expect(seenMode).toBe('missing-stores');
    expect(webServer.env).toMatchObject({
      FACTORY_DATABASE_URL: '',
      FACTORY_MIGRATION_DATABASE_URL: '',
      FACTORY_BLOB_STORE_ID: '',
      VERCEL_BLOB_API_URL: '',
      VERCEL_OIDC_TOKEN_FILE: '',
    });
  });
});
