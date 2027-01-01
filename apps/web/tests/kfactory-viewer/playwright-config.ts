import { defineConfig, type PlaywrightTestConfig } from '@playwright/test';
import { loadE2eEnv } from '../e2e-env';
import { fakeUtsAppEnv } from '../uts/client-key';
import {
  factoryDatabaseUrlFromPostgresUrl,
  kfactoryViewerBaseUrl,
  kfactoryViewerBlobStoreId,
  kfactoryViewerBlobUrl,
  kfactoryViewerMode,
  kfactoryViewerPorts,
  kfactoryViewerTokenPath,
  requiredPostgresUrl,
  type KFactoryViewerMode,
} from './env';

type KfactoryViewerPlaywrightOptions = Pick<
  PlaywrightTestConfig,
  'testDir' | 'testMatch' | 'outputDir' | 'timeout' | 'expect'
>;

export function createKfactoryViewerPlaywrightConfig(
  options: (context: { mode: KFactoryViewerMode }) => KfactoryViewerPlaywrightOptions
): PlaywrightTestConfig {
  const e2eEnv = loadE2eEnv();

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

  return defineConfig({
    ...options({ mode }),
    globalSetup: './tests/uts/global-setup.ts',
    fullyParallel: false,
    workers: 1,
    retries: 0,
    forbidOnly: !!process.env.CI,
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
        ...fakeUtsAppEnv(),
        LOCAL_EMAIL_OUTBOX_IN_AUTOMATED_TEST: '1',
        LOCAL_EMAIL_OPEN_BROWSER: 'false',
        ...modeFactoryEnv,
      },
    },
  });
}
