import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { pgCjsDependenciesPlugin } from '../cloud-agent-next/test/helpers/pg-cjs-plugin.js';

// Integration tests - run in Cloudflare Workers runtime via Miniflare
export default defineConfig({
  plugins: [
    pgCjsDependenciesPlugin(),
    cloudflareTest({
      wrangler: {
        configPath: './wrangler.test.jsonc',
      },
    }),
  ],
  test: {
    testTimeout: 15_000,
    name: 'integration',
    globals: true,
    setupFiles: ['./test/retirement-fixture.ts'],
    include: ['test/integration/**/*.test.ts'],
  },
});
