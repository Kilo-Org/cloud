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
            // globally and fs-read web request fixtures to the single test file
            // that reads them so unrelated apps/web edits do not select this workspace.
            '**': ['../../patches/**'],
            'src/prompt-text-equivalence.test.ts': [
              '../../apps/web/src/lib/utils/testdata/**',
              '../../apps/web/src/tests/req_sample/**',
            ],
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
