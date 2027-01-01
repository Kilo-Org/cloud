import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { pgCjsDependenciesPlugin } from '../cloud-agent-next/test/helpers/pg-cjs-plugin.js';

export default defineConfig({
  plugins: [
    pgCjsDependenciesPlugin(),
    cloudflareTest({ wrangler: { configPath: './wrangler.test.jsonc' } }),
  ],
  test: {
    include: ['test/worker/**/*.test.ts'],
    setupFiles: ['./test/worker/setup.ts'],
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
