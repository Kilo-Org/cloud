import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { pgCjsDependenciesPlugin } from './test/helpers/pg-cjs-plugin.js';
import { renderE2eWorkersTest } from './test/e2e/deploy/render-e2e-worker-config.mjs';

// e2e-surface tests in the real Workers runtime (Miniflare). This is a separate
// config from `vitest.workers.config.ts`: it exercises the real `src/e2e-entry.ts`
// and the real Durable Object classes, not `test/test-worker.ts`.
//
// `HYPERDRIVE` is mandatory because `authMiddleware` dereferences
// `env.HYPERDRIVE.connectionString` before it can reject a missing token, and the
// allocation route's `requireCurrentSessionAccess` queries PostgreSQL. The
// database is the same local/CI Postgres the rest of the repo uses; point
// `E2E_TEST_DATABASE_URL` (or `POSTGRES_URL`) at it, or keep the default
// `postgres://postgres:postgres@localhost:5432/postgres`.
const databaseUrl =
  process.env.E2E_TEST_DATABASE_URL ??
  process.env.POSTGRES_URL ??
  'postgres://postgres:postgres@localhost:5432/postgres';
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??= databaseUrl;

// Derive the test Worker config from wrangler.jsonc before Vitest loads it.
renderE2eWorkersTest();

export default defineConfig({
  plugins: [
    pgCjsDependenciesPlugin(),
    cloudflareTest({
      wrangler: {
        configPath: './.wrangler/wrangler.e2e-workers.jsonc',
      },
      miniflare: {
        compatibilityFlags: ['service_binding_extra_handlers'],
      },
    }),
  ],
  test: {
    testTimeout: 15_000,
    name: 'e2e-workers',
    globals: true,
    include: ['test/e2e/workers/**/*.test.ts'],
  },
});
