import { defineConfig } from '@playwright/test';

const isCi = process.env['CI'] !== undefined && process.env['CI'] !== '';
// Live local-backend specs share one dev mailbox, so they stay serial.
const isLocalBackendE2e = process.env['EXTENSION_LOCAL_BACKEND_E2E'] === '1';

export default defineConfig({
  expect: { timeout: 15_000 },
  forbidOnly: isCi,
  fullyParallel: !isLocalBackendE2e,
  reporter: isCi ? 'html' : 'list',
  retries: isCi ? 2 : 0,
  testDir: './tests/e2e',
  timeout: 30_000,
  use: {
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    video: 'retain-on-failure',
  },
  workers: isLocalBackendE2e ? 1 : '50%',
});
