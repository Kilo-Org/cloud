import { defineConfig } from '@playwright/test';

const isCi = process.env['CI'] !== undefined && process.env['CI'] !== '';

export default defineConfig({
  expect: { timeout: 15_000 },
  forbidOnly: isCi,
  /* Balance individual tests across `--shard` boundaries while `workers: 1`
     keeps each shard serial on its single display. */
  fullyParallel: true,
  reporter: isCi ? 'html' : 'list',
  retries: isCi ? 2 : 0,
  testDir: './tests/e2e',
  timeout: 30_000,
  use: {
    screenshot: 'only-on-failure',
    trace: isCi ? 'on-first-retry' : 'retain-on-failure',
    video: isCi ? 'on-first-retry' : 'retain-on-failure',
  },
  workers: 1,
});
