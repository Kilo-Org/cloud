import { defineConfig } from 'vitest/config';

export default defineConfig({
  assetsInclude: ['**/*.sql'],
  test: {
    name: 'postgres',
    environment: 'node',
    setupFiles: ['./test/node-cloudflare-durable-objects.ts'],
    include: ['test/postgres/**/*.test.ts'],
    testTimeout: 20_000,
  },
});
