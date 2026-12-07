import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // Node unit tests do not run inside workerd, so the workerd-only
      // `cloudflare:durable-objects` module (imported by DO classes for
      // retryable()) is replaced with a no-op stand-in.
      'cloudflare:durable-objects': fileURLToPath(
        new URL('./src/test-stubs/cloudflare-durable-objects.ts', import.meta.url)
      ),
    },
  },
  // Treat .sql imports as raw text (needed for drizzle-orm/durable-sqlite migrations)
  assetsInclude: ['**/*.sql'],
  test: {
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
