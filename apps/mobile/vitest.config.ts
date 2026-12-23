import blacksmith from '@useblacksmith/vitest';
import { defineConfig } from 'vitest/config';

import mountedConfig from './vitest.mounted.config';
import pureConfig from './vitest.pure.config';

const useBlacksmithTestSelection =
  process.env.BLACKSMITH_TEST_SELECTION === '1' ||
  (process.env.GITHUB_ACTIONS === 'true' && process.env.BLACKSMITH_TEST_SELECTION !== '0');

export default defineConfig({
  plugins: useBlacksmithTestSelection
    ? [
        blacksmith({
          dependencies: {
            // pnpm patches modify packages at unchanged versions, which runtime
            // package tracking cannot detect. Globs resolve from this config root.
            '**': [
              '../../patches/**',
              '../../pnpm-workspace.yaml',
              '.env',
              'app.config.ts',
              'drizzle/**',
              'index.js',
              'modules/**',
              'plugins/**',
              'scripts/assert-expo-config.mjs',
              'scripts/fixtures/**',
              'src/**',
              'targets/**',
            ],
          },
        }),
      ]
    : [],
  test: {
    // Pass imported project objects (not string file paths) so @useblacksmith/vitest
    // attaches its transform and configureVitest hooks to both Vitest 5 projects.
    projects: [pureConfig, mountedConfig],
  },
});
