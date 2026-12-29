import { defineConfig, devices } from '@playwright/test';
import { config as loadEnv } from 'dotenv';
import { fakeUtsAppEnv } from './tests/uts/client-key';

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

const port = process.env.PORT ? Number(process.env.PORT) : 3000;
// Use localhost instead of 127.0.0.1 to match cookie domain
const baseURL = `http://localhost:${port}`;

/**
 * See https://playwright.dev/docs/test-configuration.
 */
export default defineConfig({
  testDir: './tests/e2e',
  globalSetup: './tests/uts/global-setup.ts',
  /* Run tests in files in parallel */
  fullyParallel: true,
  /* Fail the build on CI if you accidentally left test.only in the source code. */
  forbidOnly: !!process.env.CI,
  /* Retry on CI only */
  retries: process.env.CI ? 2 : 0,
  /* Opt out of parallel tests on CI. */
  workers: process.env.CI ? 1 : undefined,
  /* Reporter to use. See https://playwright.dev/docs/test-reporters */
  reporter: process.env.CI ? 'html' : 'list',
  /* Shared settings for all the projects below. See https://playwright.dev/docs/api/class-testoptions. */
  use: {
    /* Base URL to use in actions like `await page.goto('/')`. */
    baseURL,
    /* Collect trace when retrying the failed test. See https://playwright.dev/docs/trace-viewer */
    trace: 'on-first-retry',
  },

  /* Configure projects for major browsers */
  projects: [
    // Setup project - runs once to authenticate (doesn't use storageState)
    {
      name: 'setup',
      testMatch: /.*\.setup\.ts/,
    },
    // Chromatic requires Chrome for snapshotting
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        /* Use authenticated state for all tests (except setup) */
        storageState: 'playwright/.auth/state.json',
        /* High resolution viewport for crisp screenshots */
        viewport: { width: 1920, height: 1080 },
        /* Device scale factor for retina-quality screenshots */
        deviceScaleFactor: 2,
      },
      dependencies: ['setup'],
    },
  ],

  /* Run your local dev server before starting the tests */
  webServer: {
    // Always use dev mode for Playwright tests - never production
    command: `pnpm run copy:swagger-ui-assets && pnpm run copy:monaco-assets && pnpm next dev -p ${port}`,
    url: baseURL,
    // A server started elsewhere does not hold this run's UTS client key, so no session would work.
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: 'ignore',
    stderr: 'pipe',
    env: {
      ...e2eEnv,
      // Always use development mode for Playwright tests
      NODE_ENV: 'development',
      DEBUG_SHOW_DEV_UI: 'true',
      APP_URL_OVERRIDE: baseURL,
      NEXTAUTH_URL: baseURL,
      PORT: String(port),
      ...fakeUtsAppEnv(),
      // Specs read emailed codes from dev/logs/emails.
      LOCAL_EMAIL_OUTBOX_IN_AUTOMATED_TEST: '1',
      LOCAL_EMAIL_OPEN_BROWSER: 'false',
    },
  },
});
