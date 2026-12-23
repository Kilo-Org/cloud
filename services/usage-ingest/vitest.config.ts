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
            // and fs-read wrangler config and sibling o11y alert source.
            '**': [
              '../../patches/**',
              'wrangler.jsonc',
              '../o11y/src/alerting/dead-letter-queue.ts',
            ],
          },
        }),
      ]
    : [],
  test: { environment: 'node', include: ['src/**/*.test.ts'] },
});
