import { defineConfig } from 'vitest/config';

export default defineConfig({
  assetsInclude: ['**/*.sql'],
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./test/node-cloudflare-durable-objects.ts'],
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text'],
      exclude: ['node_modules/', '**/*.test.ts'],
    },
  },
});
