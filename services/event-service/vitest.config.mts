import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { configDefaults, defineConfig } from 'vitest/config';

// Self-referencing symbol: miniflare resolves this to the current (runner) worker,
// letting tests call RPC methods on our own entrypoint.
const kCurrentWorker = Symbol.for('miniflare.kCurrentWorker');

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      remoteBindings: false,
      miniflare: {
        // Route tests run production, which reads NEXTAUTH_SECRET only through the STS binding;
        // a route test defines its own binding. Pin WORKER_ENV, since a local .dev.vars
        // (`development`) would otherwise override the wrangler var and read the Secrets Store.
        bindings: {
          WORKER_ENV: 'production',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        },
        serviceBindings: {
          EVENT_SERVICE_SELF: kCurrentWorker,
          // The wrangler config binds the deployed `sts`; tests resolve that name to the stub.
          STS: 'sts-stub',
          UTS_FEED: () => {
            throw new Error('Tests requiring UTS must install their own feed');
          },
        },
        // Worker unit tests resolve the STS binding to the stub below instead of the deployed
        // broker. The binding names the `SecretsBroker` entrypoint, so the stub exports it; it
        // answers every bundle request `unavailable`.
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
    testTimeout: 15_000,
    // Disabled to avoid workerd crashes in the connection-ticket suite; revisit when upstream is fixed.
    isolate: false,
    setupFiles: ['./src/__tests__/setup.ts'],
    // Node-only suites (Wrangler's config reader) run in vitest.node.config.ts.
    exclude: [...configDefaults.exclude, 'src/**/*.node.test.ts'],
  },
});
