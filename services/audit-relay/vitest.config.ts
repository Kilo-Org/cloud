import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: './wrangler.test.jsonc' } })],
  test: {
    testTimeout: 15_000,
    include: ['test/**/*.test.ts'],
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: ['zod'],
        },
      },
    },
  },
});
