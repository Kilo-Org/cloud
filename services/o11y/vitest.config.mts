import { createRequire } from 'node:module';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { configDefaults, defineConfig } from 'vitest/config';

// Same CJS fix the internal read proxy's worker tests use so `pg`'s
// dependencies load under the workers test pool.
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

export default defineConfig({
  plugins: [
    fixPgCjsDependencies(),
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      remoteBindings: false,
      miniflare: {
        bindings: { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key' },
        // Worker unit tests resolve the STS binding to the stub below instead of the deployed
        // broker. The binding names the `SecretsBroker` entrypoint, so the stub exports it.
        serviceBindings: { STS: 'sts-stub' },
        workers: [
          {
            name: 'sts-stub',
            modules: true,
            script: `
              import { WorkerEntrypoint } from 'cloudflare:workers';
              export class SecretsBroker extends WorkerEntrypoint {
                async getBundle() {
                  return { status: 'unavailable', reason: 'internal', retryAfterSeconds: 5 };
                }
              }
              export default class StsStub extends WorkerEntrypoint {
                async fetch() { return new Response('ok'); }
              }
            `,
          },
        ],
      },
    }),
  ],
  test: {
    // Node-only suites (shell helper tests) run in vitest.node.config.ts.
    exclude: [...configDefaults.exclude, 'src/**/*.node.test.ts'],
  },
});
