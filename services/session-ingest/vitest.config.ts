import blacksmith from '@useblacksmith/vitest';
import { defineConfig } from 'vitest/config';

const useBlacksmithTestSelection =
  process.env.BLACKSMITH_TEST_SELECTION === '1' ||
  (process.env.GITHUB_ACTIONS === 'true' && process.env.BLACKSMITH_TEST_SELECTION !== '0');

export default defineConfig({
  plugins: useBlacksmithTestSelection
    ? [
        blacksmith({
          dependencies: {
            // Globs resolve from this config root; map repo-root pnpm patches
            // and fs-read SQLite migrations that runtime import tracking cannot see.
            '**': ['../../patches/**', 'drizzle/**', 'wrangler*.jsonc'],
          },
        }),
      ]
    : [],
  assetsInclude: ['**/*.sql'],
  test: {
    testTimeout: 15_000,
    globals: true,
    environment: 'node',
    setupFiles: ['./test/node-cloudflare-durable-objects.ts'],
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text'],
      exclude: ['node_modules/', '**/*.test.ts'],
    },
  },
});
