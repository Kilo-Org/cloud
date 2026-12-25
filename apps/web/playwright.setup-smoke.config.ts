import { defineConfig, devices } from '@playwright/test';
import { resolveAppUrl } from '@kilocode/web-shared/lib/constants';
import { readLocalAppEnvValue } from '@kilocode/web-shared/lib/dev-app-env';

/**
 * The base URL that drives the dev stack the smoke test runs against.
 *
 * The dev stack serves the origin its own env names: `resolveAppUrl` builds
 * every absolute auth redirect from APP_URL_OVERRIDE
 * (`@kilocode/web-shared/lib/constants`), and a worktree's .env.local points
 * that at a LAN IP for phone testing or at
 * 127.0.0.1 for the device harness. A NextAuth session cookie is host-scoped,
 * so browsing localhost while the server redirects to that other origin drops
 * the session mid-sign-in and profile.spec.ts spends its whole timeout in
 * page.waitForURL — the same localhost/127.0.0.1 trap playwright.config.ts
 * documents. Follow the origin the server canonicalises to; an explicit
 * PLAYWRIGHT_BASE_URL still wins.
 */
export function resolveBaseUrl(
  dir: string,
  env: Record<string, string | undefined> = process.env
): string {
  if (env.PLAYWRIGHT_BASE_URL !== undefined) return env.PLAYWRIGHT_BASE_URL;

  const appUrlOverride = readLocalAppEnvValue('APP_URL_OVERRIDE', { dir, env });

  try {
    return resolveAppUrl({ appUrlOverride, nodeEnv: 'development', port: env.PORT });
  } catch {
    // A malformed override keeps the dev-port fallback rather than breaking Playwright startup.
    return resolveAppUrl({ nodeEnv: 'development', port: env.PORT });
  }
}

const baseURL = resolveBaseUrl(__dirname);

export default defineConfig({
  testDir: './tests/setup-smoke',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: process.env.CI
    ? [
        ['html', { open: 'never' }],
        ['json', { outputFile: 'test-results/setup-smoke-results.json' }],
      ]
    : 'list',
  outputDir: 'test-results/setup-smoke',
  use: {
    baseURL,
    screenshot: 'only-on-failure',
    trace: 'on-all-retries',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
      },
    },
  ],
});
