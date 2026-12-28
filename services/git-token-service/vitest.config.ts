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
            // and fs-read fixtures that runtime import tracking cannot see.
            '**': ['../../patches/**', 'src/fixtures/**', 'wrangler*.jsonc'],
          },
        }),
      ]
    : [],
  test: {
    testTimeout: 15_000,
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
