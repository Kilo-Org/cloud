import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { configDefaults, defineConfig } from 'vitest/config';

const kCurrentWorker = Symbol.for('miniflare.kCurrentWorker');

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      remoteBindings: false,
      miniflare: {
        // Worker unit tests must not inherit the developer-local `.dev.vars`
        // `PUSH_SINK_MODE=log` that the E2E stack enables: the sink would
        // replace the real Expo send and make the dispatch tests observe
        // `delivered` instead of the ticket outcomes they assert. Pin the
        // production default-off value here; the sink tests opt in explicitly
        // through `setPushSinkModeForTesting`. They run as `development`, so
        // they read the Secrets Store bindings they spy on, not the STS bundle
        // that `production` (the wrangler.jsonc value) reads; a production test
        // passes its own env and binding.
        bindings: {
          PUSH_SINK_MODE: '',
          WORKER_ENV: 'development',
          // Production requires STS without a selector; the unit suite exercises the staging
          // profile, where these switches still admit the shared secret.
          STS_ENVIRONMENT: 'staging',
          INTERNAL_CREDENTIAL_ACCEPT: 'legacy-only',
          // The Gateway low-balance contract is STS-only and off in the unit profile; the
          // production value is `sts-only` (asserted in src/wrangler-config.node.test.ts).
          LOW_BALANCE_DISPATCH_CREDENTIAL_ACCEPT: 'disabled',
        },
        secretsStoreSecrets: {
          APNS_PRIVATE_KEY: { store_id: 'test-store', secret_name: 'APNS_PRIVATE_KEY' },
          EXPO_ACCESS_TOKEN: { store_id: 'test-store', secret_name: 'EXPO_ACCESS_TOKEN' },
          NEXTAUTH_SECRET: { store_id: 'test-store', secret_name: 'NEXTAUTH_SECRET' },
          INTERNAL_API_SECRET: { store_id: 'test-store', secret_name: 'INTERNAL_API_SECRET' },
        },
        // Worker unit tests resolve the STS binding to a local stub, never the
        // deployed broker. The binding mirrors wrangler.jsonc: the named
        // `SecretsBroker` entrypoint with `props.caller`. The stub refuses every
        // bundle; a production test injects its own synthetic binding.
        serviceBindings: {
          EVENT_SERVICE: 'event-service-stub',
          STS: {
            name: 'sts-stub',
            entrypoint: 'SecretsBroker',
            props: { caller: 'notifications' },
          },
          UTS_FEED: () => {
            throw new Error('Tests requiring UTS must install their own feed');
          },
          SELF: kCurrentWorker,
        },
        workers: [
          {
            name: 'event-service-stub',
            modules: true,
            script: `
              import { WorkerEntrypoint } from 'cloudflare:workers';
              export default class EventServiceStub extends WorkerEntrypoint {
                async fetch() { return new Response('ok'); }
                async isUserInContext() { return false; }
              }
            `,
          },
          {
            name: 'sts-stub',
            modules: true,
            script: `
              import { WorkerEntrypoint } from 'cloudflare:workers';
              export class SecretsBroker extends WorkerEntrypoint {
                async getBundle() {
                  return { status: 'denied', reason: 'unknown_workload' };
                }
                async mintTokens(request) {
                  return {
                    status: 'ok',
                    tokens: request.tokens.map(({ audience, scope }) => ({
                      status: 'denied',
                      audience,
                      scope,
                      reason: 'unknown_scope',
                    })),
                  };
                }
              }
            `,
          },
        ],
      },
    }),
  ],
  test: {
    passWithNoTests: true,
    setupFiles: ['./src/__tests__/setup.ts'],
    // Node-only suites (Wrangler's config reader) run in vitest.node.config.ts.
    exclude: [...configDefaults.exclude, 'src/**/*.node.test.ts'],
  },
});
