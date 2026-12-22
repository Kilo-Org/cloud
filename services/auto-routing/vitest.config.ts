import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      'cloudflare:durable-objects': resolve(
        import.meta.dirname,
        'src/test-support/cloudflare-durable-objects-stub.ts'
      ),
      'cloudflare:workers': resolve(
        import.meta.dirname,
        'src/test-support/cloudflare-workers-stub.ts'
      ),
    },
  },
  test: {
    testTimeout: 15_000,
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Needs a migrated Postgres at POSTGRES_URL; run with `test:postgres`.
    exclude: ['src/**/*.postgres.test.ts'],
  },
});
