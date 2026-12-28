import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.test.jsonc' },
      remoteBindings: false,
    }),
  ],
  test: { include: ['test/worker/**/*.test.ts'], testTimeout: 15_000 },
});
