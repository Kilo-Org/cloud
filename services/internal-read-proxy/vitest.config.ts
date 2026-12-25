import { createRequire } from 'node:module';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

function fixPgCjsDependencies() {
  return {
    name: 'fix-pg-cjs-dependencies',
    enforce: 'pre' as const,
    resolveId(source: string, importer?: string) {
      if (importer === undefined) return undefined;
      if (source === 'pg-protocol') {
        return createRequire(importer).resolve('pg-protocol/dist/index.js');
      }
      if (source === 'pg-pool') {
        return createRequire(importer).resolve(source);
      }
      return undefined;
    },
  };
}

const rpcAuthTest = 'test/worker/do-rpc-auth.test.ts';
const wrangler = { configPath: './wrangler.test.jsonc' };

export default defineConfig({
  plugins: [fixPgCjsDependencies()],
  test: {
    projects: [
      {
        extends: true,
        plugins: [cloudflareTest({ wrangler })],
        test: {
          name: 'worker',
          include: ['test/worker/**/*.test.ts'],
          exclude: [rpcAuthTest],
          testTimeout: 20_000,
        },
      },
      {
        extends: true,
        plugins: [
          cloudflareTest({
            wrangler,
            miniflare: {
              bindings: {
                IRP_DO_RPC_HMAC_KEY: 'irp-do-rpc-test-hmac-key-0123456789',
                IRP_DO_RPC_HMAC_KEY_PREVIOUS: 'irp-do-rpc-prev-hmac-key-0123456789',
              },
            },
          }),
        ],
        test: {
          name: 'rpc-auth',
          include: [rpcAuthTest],
          testTimeout: 20_000,
        },
      },
      {
        extends: true,
        test: {
          name: 'config',
          environment: 'node',
          include: ['test/wrangler-config.test.ts'],
        },
      },
    ],
  },
});
