/** @jest-config-loader esbuild-register */

import { accessSync, constants, lstatSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { withBlacksmith } from '@useblacksmith/jest';
import type { Config } from 'jest';

import databaseBackedSuitePaths from '../../packages/db/database-backed-suites.json' with { type: 'json' };

const useBlacksmithTestSelection =
  process.env.BLACKSMITH_TEST_SELECTION === '1' ||
  (process.env.GITHUB_ACTIONS === 'true' && process.env.BLACKSMITH_TEST_SELECTION !== '0');
const isDevLocalTestRun = process.argv.some(arg => arg.includes('/dev/local/'));
const KWF_TRANSFORM_CACHE_ROOT = '/cache/kwf-transforms';
// Native KWF tasks bind an OverlayFS transform cache at the fixed root below
// and set KWF_NATIVE=1 only after the mount is active and writable. A missing
// marker or unusable directory keeps Jest on its local cache default.
function resolveKwfTransformCacheDir(): string | undefined {
  if (process.env.KWF_NATIVE !== '1') return undefined;
  const configured = process.env.KWF_TRANSFORM_CACHE_DIR ?? KWF_TRANSFORM_CACHE_ROOT;
  if (typeof configured !== 'string' || !isAbsolute(configured)) return undefined;
  const root = resolve(configured);
  const familyDir = join(root, 'jest');
  try {
    const rootStats = lstatSync(root);
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return undefined;
    accessSync(root, constants.W_OK | constants.X_OK);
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
const kwfTransformCacheDir = resolveKwfTransformCacheDir();
// Only node:test files that use the subset emulated by the Jest node:test mock.
const devLocalJestCompatibleTests = [
  '<rootDir>/../../dev/local/env-sync/parse.test.ts',
  '<rootDir>/../../dev/local/mobile-android-build.test.ts',
  '<rootDir>/../../dev/local/mobile-env.test.ts',
  '<rootDir>/../../dev/local/runner-compose-env.test.ts',
  '<rootDir>/../../dev/local/tunnel-health.test.ts',
];

const config: Config = {
  ...(kwfTransformCacheDir ? { cacheDirectory: kwfTransformCacheDir } : {}),
  testEnvironment: 'node',
  transform: {
    '^.+\\.[cm]?[jt]sx?$': [
      '@swc/jest',
      {
        jsc: {
          parser: {
            syntax: 'typescript',
            decorators: true,
            //we're doing this to be bug-for-bug compatible with SWC, because that's what Vercel uses
            //And the whole point of testing is to be able to avoid bugs from hitting prod.
          },
          transform: {
            legacyDecorator: true,
            decoratorMetadata: true,
          },
        },
      },
    ],
  },
  moduleNameMapper: {
    '^posthog-js/react$': '<rootDir>/src/lib/posthog-react.tsx',
    '^@/lib/integrations/platforms/github/adapter$':
      '<rootDir>/src/tests/setup/__mocks__/lib/integrations/platforms/github/adapter.ts',
    '^@kilocode/db/(.*)$': '<rootDir>/../../packages/db/src/$1',
    '^@kilocode/db$': '<rootDir>/../../packages/db/src/index.ts',
    '^@kilocode/worker-utils/(.*)$': '<rootDir>/../../packages/worker-utils/src/$1',
    '^@kilocode/worker-utils$': '<rootDir>/../../packages/worker-utils/src/index.ts',
    '^@kilocode/github-egress-client/(.*)$': '<rootDir>/../../packages/github-egress-client/src/$1',
    '^@kilocode/github-egress-client$':
      '<rootDir>/../../packages/github-egress-client/src/index.ts',
    '^@kilocode/worker-uts-auth$': '<rootDir>/../../packages/worker-uts-auth/src/index.ts',
    '^@kilocode/app-shared/(.*)$': '<rootDir>/../../packages/app-shared/src/$1',
    '^@kilocode/web-shared/(.*)$': '<rootDir>/../../packages/web-shared/src/$1',
    '^@kilocode/uts-contracts$': '<rootDir>/../../packages/uts-contracts/src/index.ts',
    '^@cloud-agent-shared/(.*)$': '<rootDir>/../../services/cloud-agent-next/src/shared/$1',
    '^@cloud-agent-shared$':
      '<rootDir>/../../services/cloud-agent-next/src/shared/slash-commands.ts',
    '^(\\.{1,2}/.+)\\.js$': '$1',
    '^@/(.*)$': '<rootDir>/src/$1',
    '^server-only$': '<rootDir>/src/tests/setup/__mocks__/server-only.js',
    '^node:test$': '<rootDir>/src/tests/setup/__mocks__/node-test.ts',
  },
  roots: [
    '<rootDir>',
    '<rootDir>/../../packages/web-shared',
    '<rootDir>/../ai-gateway',
    '<rootDir>/../../packages/db/src',
    ...(isDevLocalTestRun ? ['<rootDir>/../../dev/local'] : []),
  ],
  testMatch: [
    '**/src/**/*.test.ts',
    '**/src/**/*.test.tsx',
    '**/src/components/cloud-agent-next/worktree-review-persistence.test.mts',
    '**/src/components/cloud-agent-next/worktree-review-state.test.mts',
    '**/src/components/cloud-agent-next/worktree-review.test.mts',
    // The workspace-tests job runs the other packages/db suites without a database.
    '!**/packages/db/src/**',
    // Database-backed packages/db suites are declared once in the shared manifest.
    ...databaseBackedSuitePaths.map(suite => `<rootDir>/../../packages/db/${suite}`),
    ...(isDevLocalTestRun ? devLocalJestCompatibleTests : []),
  ],
  testPathIgnorePatterns: [
    '<rootDir>/../../.kilocode/',
    '<rootDir>/../../services/cloud-agent-next/',
    '<rootDir>/../../services/webhook-agent-ingest/',
    '<rootDir>/../../services/session-ingest/',
    '<rootDir>/../../services/gmail-push/',
    '<rootDir>/../../services/security-auto-analysis/',
    '<rootDir>/../../services/kiloclaw/',
    '<rootDir>/../../packages/encryption/',
    '<rootDir>/../../packages/worker-utils/',
    // Script tests are DB-backed and run via `pnpm script`, not jest — except
    // the mcp-catalog, dry-run helper, script-outcome, script-entry-guard, openrouter
    // test-inference, managed-indexing smoke, ai-attribution admin test, stripe trust
    // backfill, fix-failed-top-ups, remove-unreadable-slack-integration, and link-workos
    // tests, which only exercise pure library code or mocked modules, plus
    // managed-indexing garbage-collect, a DB-backed test with a mocked Milvus client,
    // and the expire-free-credits revert test's pure filename-selection check.
    '<rootDir>/src/scripts/(?!mcp-catalog/|openrouter/test-inference\\.test\\.ts$|ai-attribution/test-admin-attributions\\.test\\.ts$|lib/dry-run\\.test\\.ts$|lib/script-outcome\\.test\\.ts$|lib/script-entry-guard\\.test\\.ts$|lib/expire-credits-script-utils\\.test\\.ts$|d2026-03-18_expire-free-credits-revert\\.test\\.ts$|managed-indexing/smoke\\.test\\.ts$|managed-indexing/garbage-collect\\.test\\.ts$|d2025-07-15_fix-failed-top-ups\\.test\\.ts$|d2026-12-02_backfill-organization-stripe-trust-metadata\\.test\\.ts$|d2026-11-21_remove-unreadable-slack-integration\\.test\\.ts$|orgs/link-workos\\.test\\.ts$)',
    '<rootDir>/../../.worktrees/',
  ],
  modulePathIgnorePatterns: ['<rootDir>/../../.worktrees/'],
  transformIgnorePatterns: [
    'node_modules/.pnpm/(?!(@assistant-ui|assistant-cloud|assistant-stream|radix-ui|zustand|safe-content-frame|nanoid@|@pierre\\+diffs|@octokit|universal-user-agent|universal-github-app-jwt|before-after-hook|bottleneck|p-limit|yocto-queue|jose@|ai@|@ai-sdk|@mistralai\\+mistralai@|@standard-schema|@workflow|eventsource-parser|cbor2|@cto\\.af|asn1js@|uuid@|@peculiar\\+asn1-schema|@peculiar\\+asn1-x509|@peculiar\\+utils|htmlparser2@|domhandler@|domutils@|dom-serializer@|domelementtype@|entities@|@linear\\+sdk@|archiver@|zip-stream@|compress-commons@|crc32-stream@|is-stream@))',
  ],

  // Parallel execution configuration
  maxWorkers: process.env.JEST_MAX_WORKERS ? process.env.JEST_MAX_WORKERS : '50%',
  // API router tests import `test-utils` in `beforeAll`; 30s keeps a loaded worker from timing out.
  testTimeout: process.env.CI === 'true' ? 30_000 : 10_000,
  // Recycle workers whose heap exceeds the cap so one heavy suite cannot exhaust the shard.
  workerIdleMemoryLimit: '768MB',

  globalSetup: '<rootDir>/src/tests/setup/globalSetup.ts',
  setupFiles: ['<rootDir>/src/tests/setup/domGlobals.ts'],
  setupFilesAfterEnv: ['<rootDir>/src/tests/setup/workerSetup.ts'],

  silent: process.env.JEST_SILENT === 'true',
};

// withBlacksmith owns the testSequencer and rejects a config that names one. Install the timing
// sequencer after wrapping; in GITHUB_ACTIONS it extends Blacksmith's sequencer so selection
// recording stays intact while --shard uses deterministic duration-weighted partitions.
const testSequencer = '<rootDir>/src/tests/setup/timing-sequencer.cjs';

export default useBlacksmithTestSelection
  ? {
      ...withBlacksmith(config, {
        dependencies: {
          // Globs resolve from repository root: map network-backed DB migrations,
          // per-worker DB partition provisioners (run once per worker, so later
          // tests do not enter their functions), CI service/env definitions, test
          // bootstrap files, and pnpm patches that runtime tracking cannot see.
          '**': [
            'packages/db/src/migrations/**',
            'packages/db/src/schema.ts',
            'packages/db/src/usage-rollup.ts',
            'apps/web/src/lib/kfactory/migrations/**',
            'apps/web/src/lib/usage-partitions.ts',
            'apps/web/src/lib/integrations/db/webhook-event-partitions.ts',
            'apps/web/src/app/globals.css',
            'apps/web/public/.well-known/**',
            'apps/web/public/site.webmanifest',
            'apps/web/next.config.mjs',
            'apps/web/src/app/api/internal/sts-canary/**',
            'apps/web/src/tests/setup/**',
            'apps/web/.env',
            'apps/web/.env.test',
            'apps/web/vercel.json',
            '.env.local.example',
            '.kilo/skills/kilo-mcp/SKILL.md',
            'config/env/**',
            'docs/kfactory-operations.md',
            'docs/kfactory-messages-api.md',
            'docs/kfactory-configurations-api.md',
            'docs/kfactory-local-planning.md',
            'docs/kfactory-examples/**',
            'docs/kfactory-skills/**',
            'packages/usage-contracts/routing-metadata.md',
            'packages/web-shared/src/emails/**',
            'services/*/wrangler.jsonc',
            'services/kiloclaw/controller/src/agent-id-corpus.json',
            'tools/admin-audit/**',
            'services/kilo-mcp/catalog.json',
            'services/kiloclaw-billing/.dev.vars.example',
            '.github/workflows/ci.yml',
            'patches/**',
          ],
        },
      }),
      testSequencer,
    }
  : { ...config, testSequencer };
