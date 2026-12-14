import { createRequire } from 'node:module';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { FAKE_DOWNLOADED_RUNTIME_ENV } from './test/integration/helpers/fake-runtime-env.js';
import { UTS_FEED_PROBE_SCRIPT } from './test/integration/helpers/uts-feed-probe-script.js';

/**
 * An auxiliary Worker behind a real service binding. It throws the same typed
 * error the deployed token service throws for an upstream GitHub denial, so the
 * client test observes the error after RPC serialization.
 */
const GIT_TOKEN_SERVICE_RPC_STUB = `
  import { WorkerEntrypoint } from 'cloudflare:workers';

  export default class extends WorkerEntrypoint {
    async issueGitHubSessionCapability() {
      throw Object.assign(new Error('Failed to generate GitHub installation token'), {
        name: 'GitHubTokenGenerationError',
        status: 403,
      });
    }
  }
`;

// Test worker for the personal commit signing binding. The Worker suite never
// signs a real commit; it proves admission and error mapping around the binding.
const GIT_COMMIT_SIGNER_STUB = `
  import { WorkerEntrypoint } from 'cloudflare:workers';

  export default class extends WorkerEntrypoint {
    async signGitCommit() {
      return { success: false, reason: 'signing_unavailable' };
    }
  }
`;

// Integration tests - run in Cloudflare Workers runtime via Miniflare
// Use cloudflare:test utilities: env, runInDurableObject, createMessageBatch, etc.
export default defineConfig({
  plugins: [
    {
      name: 'fix-pg-cjs-dependencies',
      enforce: 'pre',
      resolveId(source: string, importer?: string) {
        if (importer === undefined) return undefined;
        if (source === 'pg-protocol') {
          return createRequire(importer).resolve('pg-protocol/dist/index.js');
        }
        if (source === 'pg-pool') return createRequire(importer).resolve(source);
        return undefined;
      },
    },
    cloudflareTest({
      wrangler: {
        // Use the test-specific wrangler config with only the Durable Objects
        // the integration suite needs.
        configPath: './wrangler.test.jsonc',
      },
      miniflare: {
        bindings: {
          RUNTIME_STARTUP_MODE: 'downloaded',
          RUNTIME_RELEASE_DESCRIPTOR: FAKE_DOWNLOADED_RUNTIME_ENV.RUNTIME_RELEASE_DESCRIPTOR,
          NATIVE_RUNTIME_IMAGE: 'runtime-free',
        },
        serviceBindings: {
          GIT_TOKEN_SERVICE_RPC_TEST: { name: 'git-token-service-rpc-stub' },
          GIT_COMMIT_SIGNER: { name: 'git-commit-signer-stub' },
          // The production binding name, so the probe exercises the binding the Durable
          // Objects read under it.
          UTS_FEED: {
            name: 'uts-feed-probe-live',
            entrypoint: 'FeedReader',
            props: { unavailable: false },
          },
          UTS_FEED_DOWN: {
            name: 'uts-feed-probe-down',
            entrypoint: 'FeedReader',
            props: { unavailable: true },
          },
        },
        workers: [
          {
            name: 'git-token-service-rpc-stub',
            compatibilityDate: '2026-10-01',
            modules: true,
            script: GIT_TOKEN_SERVICE_RPC_STUB,
          },
          {
            name: 'git-commit-signer-stub',
            compatibilityDate: '2026-10-01',
            modules: true,
            script: GIT_COMMIT_SIGNER_STUB,
          },
          {
            name: 'uts-feed-probe-live',
            compatibilityDate: '2026-10-01',
            modules: true,
            script: UTS_FEED_PROBE_SCRIPT,
          },
          {
            name: 'uts-feed-probe-down',
            compatibilityDate: '2026-10-01',
            modules: true,
            script: UTS_FEED_PROBE_SCRIPT,
          },
        ],
        // Faster queue processing in tests
        queueConsumers: {
          EXECUTION_QUEUE: {
            maxBatchTimeout: 50,
          },
        },
        // Required for SELF.queue() testing
        compatibilityFlags: ['service_binding_extra_handlers'],
      },
    }),
  ],
  test: {
    name: 'integration',
    globals: true,
    // The push framing test needs a real receiving server, which cannot run inside workerd.
    globalSetup: ['./test/integration/helpers/upstream-echo-server.ts'],
    setupFiles: ['./test/integration/helpers/setup-runtime.ts'],
    include: ['test/integration/**/*.test.ts'],
    // Each test drives real Durable Objects through workerd, and the suite
    // polls for up to its own 10 s budget (test/integration/wait-for.ts).
    // A smaller test budget fails a healthy wait before that budget ends.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    deps: {
      optimizer: {
        ssr: {
          include: ['@cloudflare/containers'],
        },
      },
    },
  },
});
