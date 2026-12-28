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
            // and fs-read wrangler config, workers.yaml env parity, and sibling
            // o11y alert source.
            '**': [
              '../../patches/**',
              '../../config/env/workers.yaml',
              'wrangler.jsonc',
              '../o11y/src/alerting/dead-letter-queue.ts',
            ],
            'src/**/*.runtime.test.ts': [
              'src/**',
              '../../packages/encryption/src/**',
              '../../packages/service-token-client/src/**',
              '../../packages/sts-contracts/src/**',
              '../../packages/usage-contracts/src/**',
              '../../packages/verify/src/**',
              '../../packages/worker-utils/src/**',
            ],
          },
        }),
      ]
    : [],
  test: { environment: 'node', include: ['src/**/*.test.ts'], testTimeout: 15_000 },
});
