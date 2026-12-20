import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { fixPgCjsDependencies } from '../uts/test/pg-cjs-dependencies';

// Integration tests - run in Cloudflare Workers runtime via Miniflare
export default defineConfig({
  plugins: [
    fixPgCjsDependencies(),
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
    name: 'integration',
    globals: true,
    include: ['test/integration/**/*.test.ts'],
    setupFiles: ['test/integration/setup.ts'],
  },
});
