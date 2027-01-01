import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { pgCjsDependenciesPlugin } from '../cloud-agent-next/test/helpers/pg-cjs-plugin.js';

const rpcAuthTest = 'test/worker/do-rpc-auth.test.ts';
const wrangler = { configPath: './wrangler.test.jsonc' };

export default defineConfig({
  plugins: [pgCjsDependenciesPlugin()],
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
    ],
  },
});
