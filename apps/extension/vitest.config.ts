import blacksmith from '@useblacksmith/vitest';
import { defineConfig } from 'vitest/config';

const useBlacksmithTestSelection =
  process.env['BLACKSMITH_TEST_SELECTION'] === '1' ||
  (process.env['GITHUB_ACTIONS'] === 'true' &&
    process.env['BLACKSMITH_TEST_SELECTION'] !== '0');

export default defineConfig({
  plugins: useBlacksmithTestSelection
    ? [
        blacksmith({
          dependencies: {
            // Globs resolve from this config root; map repo-root pnpm patches
            // and fs-read sources, icon assets, and manifest that runtime
            // import tracking cannot see.
            '**': [
              '../../patches/**',
              'src/**',
              'entrypoints/**',
              'public/icon/icon.svg',
              'package.json',
            ],
          },
        }),
      ]
    : [],
  resolve: {
    alias: {
      '#imports': new URL('src/__stubs__/imports.ts', import.meta.url).pathname,
      '@': new URL('.', import.meta.url).pathname,
    },
  },
  test: {
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
    },
    environment: 'node',
    globals: false,
    include: [
      'src/**/*.test.ts',
      'src/**/*.test.tsx',
      'entrypoints/**/*.test.ts',
      'entrypoints/**/*.test.tsx',
      'scripts/**/*.test.ts',
    ],
    setupFiles: ['./vitest.setup.ts'],
  },
});
