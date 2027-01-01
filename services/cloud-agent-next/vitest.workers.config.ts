import { accessSync, constants, existsSync, lstatSync, statfsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { pgCjsDependenciesPlugin } from './test/helpers/pg-cjs-plugin.js';
import { FAKE_DOWNLOADED_RUNTIME_ENV } from './test/integration/helpers/fake-runtime-env.js';

const WARM_VITE_CACHE_ROOT = '/home/runner/actions-runner/_work/.kwf-jest-cache';
const KWF_TRANSFORM_CACHE_ROOT = '/cache/kwf-transforms';
// Native KWF tasks bind an OverlayFS transform cache at the fixed root below
// and set KWF_NATIVE=1 only after the mount is active and writable. Laned
// runs keep their suffix under that root so each lane writes its own OverlayFS
// upper directory instead of colliding with the shared unsuffixed lowerdir
// (the trusted warmer seeds only the unsuffixed base directory).
function resolveKwfTransformCacheDir(): string | undefined {
  if (process.env.KWF_NATIVE !== '1') return undefined;
  const configured = process.env.KWF_TRANSFORM_CACHE_DIR ?? KWF_TRANSFORM_CACHE_ROOT;
  if (typeof configured !== 'string' || !isAbsolute(configured)) return undefined;
  const root = resolve(configured);
  const familyDir = `${root}/vite-cloud-agent-next${process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX ?? ''}`;
  try {
    const rootStats = lstatSync(root);
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return undefined;
    accessSync(root, constants.W_OK | constants.X_OK);
    const fsStats = statfsSync(root);
    if (fsStats.blocks > 0 && fsStats.bavail / fsStats.blocks <= 0.2) return undefined;
    try {
      const familyStats = lstatSync(familyDir);
      if (familyStats.isSymbolicLink() || !familyStats.isDirectory()) return undefined;
      accessSync(familyDir, constants.W_OK | constants.X_OK);
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
        return undefined;
      }
    }
    return familyDir;
  } catch {
    return undefined;
  }
}
function resolveWarmCacheDir(): string | undefined {
  const nativeCacheDir = resolveKwfTransformCacheDir();
  if (nativeCacheDir) return nativeCacheDir;
  const isWarmSpot =
    process.env.KWF_WARM_RUNNER === '1' ||
    (process.env.RUNNER_NAME?.startsWith('kwf-spot-') ?? false);
  if (!isWarmSpot || !existsSync(WARM_VITE_CACHE_ROOT)) return undefined;
  try {
    accessSync(WARM_VITE_CACHE_ROOT, constants.W_OK);
    const fsStats = statfsSync(WARM_VITE_CACHE_ROOT);
    if (fsStats.blocks > 0 && fsStats.bavail / fsStats.blocks <= 0.2) return undefined;
    // Laned rows run two Vitest processes in one job; each lane gets its own
    // cache root so concurrent dep-optimizer writes never share a directory.
    return `${WARM_VITE_CACHE_ROOT}/vite-cloud-agent-next${process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX ?? ''}`;
  } catch {
    return undefined;
  }
}
const warmCacheDir = resolveWarmCacheDir();
// A laned row must never fall back to the shared default cacheDir: when the
// warm root is unusable, each lane still gets its own cache under TMPDIR.
const viteCacheSuffix = process.env.CLOUD_AGENT_VITE_CACHE_SUFFIX ?? '';
const lanedCacheDir =
  warmCacheDir ??
  (viteCacheSuffix === '' ? undefined : join(tmpdir(), `vite-cloud-agent-next${viteCacheSuffix}`));

// `test/test-worker.ts` loads the uts-feed Worker's own `FeedReader` source by
// relative path so the integration suite binds the real feed entrypoint. That
// source resolves its workspace dependencies from `services/uts-feed/node_modules`,
// which a `cloud-agent-next...` install does not link, so map the workspace
// packages its module graph imports to their sources.
const utsFeedWorkspaceAliases = [
  ['@kilocode/sts-contracts', '../../packages/sts-contracts/src/index.ts'],
  ['@kilocode/sts-contracts/service-names', '../../packages/sts-contracts/src/service-names.ts'],
  ['@kilocode/uts-contracts', '../../packages/uts-contracts/src/index.ts'],
  ['@kilocode/verify', '../../packages/verify/src/index.ts'],
].flatMap(([name, relative]) => {
  const sourceDirectory = fileURLToPath(
    new URL(relative.slice(0, relative.lastIndexOf('/') + 1), import.meta.url)
  );
  return [
    {
      find: new RegExp(`^${name}$`),
      replacement: fileURLToPath(new URL(relative, import.meta.url).href),
    },
    {
      find: new RegExp(`^${name}/(.+)$`),
      replacement: `${sourceDirectory}$1.ts`,
    },
  ];
});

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

    // The managed lookup refuses as the deployed service does for an owner with no installation.
    async getCloudAgentAuthForRepo(params) {
      return params.githubRepo === 'o/ambiguous'
        ? {
            success: false,
            reason: 'no_installation_found',
            rejectionProvenance: 'ambiguous_eligible_installations',
          }
        : { success: false, reason: 'no_installation_found', rejectionProvenance: 'managed_lookup_miss' };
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
  ...(lanedCacheDir ? { cacheDir: lanedCacheDir } : {}),
  resolve: {
    alias: utsFeedWorkspaceAliases,
  },
  plugins: [
    pgCjsDependenciesPlugin(),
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
          enabled: true,
          include: [
            '@cloudflare/containers',
            'zod',
            'hono',
            'hono/factory',
            'hono/http-exception',
            'ulid',
            'drizzle-orm',
            'drizzle-orm/durable-sqlite',
            'drizzle-orm/durable-sqlite/migrator',
            'drizzle-orm/pg-core',
            'drizzle-orm/sqlite-core',
            'drizzle-orm/pg-proxy',
            'drizzle-orm/errors',
            '@trpc/server',
            '@trpc/server/rpc',
            '@trpc/server/http',
            '@trpc/server/unstable-core-do-not-import',
            '@trpc/server/adapters/fetch',
            '@hono/trpc-server',
            'jose',
            '@sentry/core',
            'jsonc-parser',
            'hono/body-limit',
          ],
        },
      },
    },
  },
});
