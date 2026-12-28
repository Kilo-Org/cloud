import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^cloudflare:durable-objects$/,
        replacement: fileURLToPath(
          new URL('./test/stubs/cloudflare-durable-objects.ts', import.meta.url).href
        ),
      },
    ],
  },
  test: {
    name: 'postgres',
    globals: true,
    environment: 'node',
    include: ['test/postgres/**/*.test.ts'],
    setupFiles: ['test/postgres/setup.ts'],
    fileParallelism: false,
    testTimeout: 20_000,
  },
});
