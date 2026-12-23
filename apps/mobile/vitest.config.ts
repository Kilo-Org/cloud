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
              'src/global.css',
              'targets/**',
            ],
            // Scope full src/** scans ONLY to the directory-walking contract tests so
            // normal unit tests retain warm selective skipping on incremental src/ edits.
            'src/lib/app-route-layout-files.test.ts': ['src/app/**'],
            'src/lib/case-guard.test.ts': ['src/**'],
            'src/lib/deep-link-destination.test.ts': ['src/app/**'],
            'src/lib/form-sheet-contract.test.ts': ['src/**'],
            'src/lib/harness-state-route-contract.test.ts': ['src/app/**'],
            'src/lib/route-layout-guard.test.ts': ['src/app/**'],
            'src/lib/tab-press.test.ts': ['src/app/**'],
            'src/lib/vitest-project-coverage.test.ts': ['src/**'],
            'src/lib/app-actions/platform-parity.test.ts': ['src/lib/app-actions/**'],
            'src/lib/auth/uts-procedure-coverage.test.ts': ['src/**'],
            'src/lib/credits/platform-parity.test.ts': ['src/lib/credits/**'],
            'src/lib/navigation/navigation-swap-contract.test.ts': ['src/**'],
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
