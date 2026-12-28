import { defineConfig } from '@playwright/test';
import { config as loadEnv } from 'dotenv';
import {
  factoryDatabaseUrlFromPostgresUrl,
  kfactoryViewerBaseUrl,
  kfactoryViewerBlobStoreId,
  kfactoryViewerBlobUrl,
  kfactoryViewerMode,
  kfactoryViewerPorts,
  kfactoryViewerTokenPath,
  kfactoryViewerUtsClientKey,
  requiredPostgresUrl,
} from './tests/kfactory-viewer/env';

const e2eEnvKeys = new Set<string>();

function loadE2eEnvFile(path: string, override = false) {
  const result = loadEnv({ path, override });
  for (const key of Object.keys(result.parsed ?? {})) {
    e2eEnvKeys.add(key);
  }
}

loadE2eEnvFile('.env');
loadE2eEnvFile('.env.test', true);
loadE2eEnvFile('.env.test.local', true);

const e2eEnv = Object.fromEntries(
  [...e2eEnvKeys].flatMap(key => {
    const value = process.env[key];
    return value === undefined ? [] : [[key, value]];
  })
);

const mode = kfactoryViewerMode();
const postgresUrl = requiredPostgresUrl();
const factoryDatabaseUrl = factoryDatabaseUrlFromPostgresUrl(postgresUrl);
const port = kfactoryViewerPorts().primary;
const baseUrl = kfactoryViewerBaseUrl(port);

const enabledFactoryEnv = {
  FACTORY_DATABASE_URL: factoryDatabaseUrl,
  FACTORY_MIGRATION_DATABASE_URL: factoryDatabaseUrl,
  FACTORY_BLOB_STORE_ID: kfactoryViewerBlobStoreId,
  VERCEL_BLOB_API_URL: kfactoryViewerBlobUrl(),
  VERCEL_OIDC_TOKEN_FILE: kfactoryViewerTokenPath,
};

const modeFactoryEnv =
  mode === 'enabled'
    ? enabledFactoryEnv
    : {
        ...enabledFactoryEnv,
        FACTORY_DATABASE_URL: '',
        FACTORY_MIGRATION_DATABASE_URL: '',
        FACTORY_BLOB_STORE_ID: '',
        VERCEL_BLOB_API_URL: '',
        VERCEL_OIDC_TOKEN_FILE: '',
      };

export default defineConfig({
  testDir: './tests/kfactory-viewer',
  testMatch: mode === 'enabled' ? /viewer\.spec\.ts/ : /access-variants\.spec\.ts/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  use: {
    baseURL: baseUrl,
    trace: 'retain-on-failure',
  },
  webServer: {
    command: `pnpm run copy:swagger-ui-assets && pnpm next dev -p ${port}`,
    url: baseUrl,
    reuseExistingServer: false,
    timeout: 180_000,
    stdout: 'ignore',
    stderr: 'pipe',
    env: {
      ...e2eEnv,
      NODE_ENV: 'development',
      DEBUG_SHOW_DEV_UI: 'true',
      APP_URL_OVERRIDE: baseUrl,
      NEXTAUTH_URL: baseUrl,
      PORT: String(port),
      // UTS browser sessions are served locally only with `VERCEL` unset and these labels.
      VERCEL_ENV: 'development',
      VERCEL_TARGET_ENV: 'development',
      // A local STS would replace the client key below.
      STS_URL: '',
      UTS_KILO_WEB_CLIENT_KEY: kfactoryViewerUtsClientKey(),
      LOCAL_EMAIL_OUTBOX_IN_AUTOMATED_TEST: '1',
      LOCAL_EMAIL_OPEN_BROWSER: 'false',
      ...modeFactoryEnv,
    },
  },
});
