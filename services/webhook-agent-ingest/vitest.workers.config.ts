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
      miniflare: {
        outboundService() {
          throw new Error('External fetch is disabled for webhook integration tests');
        },
      },
    }),
  ],
  test: {
    testTimeout: 15_000,
    name: 'integration',
    globals: true,
    include: ['test/integration/**/*.test.ts'],
    setupFiles: ['test/integration/setup.ts'],
  },
});
