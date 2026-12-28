import { defineConfig } from '@playwright/test';

const reportDir = process.env.KFACTORY_M0_REPORT_DIR ?? 'test-results/kfactory-m0-smoke';

export default defineConfig({
  testDir: './tests/kfactory-m0-smoke',
  testMatch: /m0-smoke\.spec\.ts/,
  outputDir: `${reportDir}/playwright-artifacts`,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  timeout: 900_000,
  expect: { timeout: 30_000 },
  reporter: 'list',
  use: {
    baseURL: process.env.KFACTORY_M0_BASE_URL ?? 'https://app.kilo.ai',
    trace: 'retain-on-failure',
  },
});
