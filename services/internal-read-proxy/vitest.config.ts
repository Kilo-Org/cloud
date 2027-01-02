import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { pgCjsDependenciesPlugin } from '../cloud-agent-next/test/helpers/pg-cjs-plugin.js';

const rpcAuthTest = 'test/worker/do-rpc-auth.test.ts';
const r2GrantsCompatTest = 'test/worker/r2-grants-compat.test.ts';
const wrangler = { configPath: './wrangler.test.jsonc' };

export default defineConfig({
  plugins: [pgCjsDependenciesPlugin()],
  test: {
    projects: [
      {
        extends: true,
        plugins: [
          cloudflareTest({
            wrangler,
            miniflare: {
              bindings: {
                R2_GRANTS_V2_ENABLED: 'true',
              },
            },
          }),
        ],
        test: {
          name: 'worker',
          include: ['test/worker/**/*.test.ts'],
          exclude: [rpcAuthTest, r2GrantsCompatTest],
          testTimeout: 20_000,
        },
      },
      {
        extends: true,
        plugins: [cloudflareTest({ wrangler })],
        test: {
          name: 'r2-grants-compat',
          include: [r2GrantsCompatTest],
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
    ],
  },
});
