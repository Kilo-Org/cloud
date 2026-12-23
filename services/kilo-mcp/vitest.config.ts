import { readFileSync } from 'node:fs';
import blacksmith from '@useblacksmith/vitest';
import { defineConfig, type Plugin } from 'vitest/config';

const useBlacksmithTestSelection =
  process.env.BLACKSMITH_TEST_SELECTION === '1' ||
  (process.env.GITHUB_ACTIONS === 'true' && process.env.BLACKSMITH_TEST_SELECTION !== '0');

/**
 * `cloudflare:workers` (DurableObject, WorkerEntrypoint) does not exist under
 * plain node vitest. The OAuth provider library and the store import it at
 * module load, so alias it to a stub — the same pattern as
 * services/auto-routing/vitest.config.ts.
 */
const cloudflareWorkersStub = new URL(
  './src/test-support/cloudflare-workers-stub.ts',
  import.meta.url
).pathname;

/** `cloudflare:durable-objects` (the `retryable` RPC mark) is workerd-only too. */
const cloudflareDurableObjectsStub = new URL(
  './src/test-support/cloudflare-durable-objects-stub.ts',
  import.meta.url
).pathname;

/** Serve `.sql` and `.md` imports as raw text, matching Wrangler's edge text loader. */
function rawSql(): Plugin {
  return {
    name: 'raw-sql',
    enforce: 'pre',
    load(id) {
      if (id.endsWith('.sql') || id.endsWith('.md')) {
        return `export default ${JSON.stringify(readFileSync(id, 'utf8'))};`;
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [
    rawSql(),
    ...(useBlacksmithTestSelection
      ? [
          blacksmith({
            dependencies: {
              // Globs resolve from this config root; map repo-root pnpm patches
              // and fs-read catalog, registry manifest, wrangler config, SQL
              // migrations and skills that runtime import tracking cannot see.
              '**': [
                '../../patches/**',
                'catalog.json',
                'server.json',
                'wrangler.jsonc',
                'drizzle/**',
                'src/**/*.md',
                'src/**/*.sql',
                '../../.kilo/skills/**',
              ],
            },
          }),
        ]
      : []),
  ],
  resolve: {
    alias: {
      'cloudflare:workers': cloudflareWorkersStub,
      'cloudflare:durable-objects': cloudflareDurableObjectsStub,
    },
  },
  test: {
    name: 'unit',
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // The provider is a node_modules ESM package that imports
    // `cloudflare:workers` at load; process it through Vite so the alias above
    // rewrites that specifier instead of handing it to Node's ESM loader.
    server: {
      deps: {
        inline: ['@cloudflare/workers-oauth-provider'],
      },
    },
    // Verbose lists every passing test by name and prints the analytics
    // module's decisive `[kilo-mcp] analytics ...` log lines. The default
    // reporter hides both, so the local-proof lines the worker emits could
    // not be captured as evidence (gr1 backend gate).
    reporters: ['verbose'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: ['node_modules/', 'dist/', '**/*.test.ts'],
    },
  },
});
