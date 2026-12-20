import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { fixPgCjsDependencies } from '../uts/test/pg-cjs-dependencies';

export default defineConfig({
  plugins: [
    fixPgCjsDependencies(),
    cloudflareTest({ wrangler: { configPath: './wrangler.test.jsonc' } }),
  ],
  test: {
    include: ['test/worker/**/*.test.ts'],
    setupFiles: ['./test/worker/setup.ts'],
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
