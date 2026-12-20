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
    }),
  ],
  test: {
    name: 'integration',
    globals: true,
    setupFiles: ['./test/retirement-fixture.ts'],
    include: ['test/integration/**/*.test.ts'],
  },
});
