import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests/kfactory-approval',
  outputDir: 'test-results/kfactory-approval',
  forbidOnly: true,
  timeout: 60_000,
  use: {
    ...devices['Desktop Chrome'],
    channel: 'chrome',
    baseURL: process.env.FACTORY_WORKFLOW_E2E_BASE_URL ?? 'http://localhost:3000',
    storageState: process.env.FACTORY_WORKFLOW_E2E_STORAGE_STATE,
    proxy: { server: 'http://127.0.0.1:1', bypass: 'localhost,127.0.0.1' },
    javaScriptEnabled: false,
    serviceWorkers: 'block',
  },
});
