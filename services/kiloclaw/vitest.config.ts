import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // Node unit tests do not run inside workerd, so the workerd-only
      // `cloudflare:durable-objects` module (imported by DO classes for
      // retryable()) is replaced with a no-op stand-in.
      'cloudflare:durable-objects': resolve(
        dirname(fileURLToPath(import.meta.url)),
        './src/test-stubs/cloudflare-durable-objects.ts'
      ),
    },
  },
  // Treat .sql imports as raw text (needed for drizzle-orm/durable-sqlite migrations)
  assetsInclude: ['**/*.sql'],
  test: {
    testTimeout: 15_000,
    name: 'unit',
    globals: true,
    environment: 'node',
    setupFiles: ['src/test-setup.ts'],
    include: ['src/**/*.test.ts', 'controller/src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: ['node_modules/', 'dist/', '**/*.test.ts'],
    },
    server: {
      deps: {
        external: [],
      },
    },
  },
});
