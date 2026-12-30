import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import blacksmith from '@useblacksmith/vitest';
import { defineConfig, type Plugin } from 'vitest/config';

const useBlacksmithTestSelection =
  process.env.BLACKSMITH_TEST_SELECTION === '1' ||
  (process.env.GITHUB_ACTIONS === 'true' && process.env.BLACKSMITH_TEST_SELECTION !== '0');

// Mirrors the wrangler.jsonc Text rule for `**/*.sql`: Durable Object migrations
// import migration SQL as modules. `vitest related` analyzes every test file's
// import graph regardless of vi.mock factories, so without this loader the
// .sql files fail to parse as JavaScript and the command exits 1.
const sqlAsText: Plugin = {
  name: 'wrangler-sql-as-text',
  enforce: 'pre',
  load(id) {
    const file = id.split('?')[0];
    if (!file.endsWith('.sql')) return null;
    return `export default ${JSON.stringify(readFileSync(file, 'utf8'))};`;
  },
};

// `src/telemetry/report-consumer.glanceable.test.ts` loads
// `apps/web/src/lib/active-sessions-list.ts` so the real active-session query
// stays under test. That file's graph imports its own modules through the web
// app's `@/…` alias and through `@kilocode/web-shared/lib/…`, neither of which
// this service resolves by package name, so map both here. Only the `@/` modules
// that graph imports have aliases: a directory-wide alias makes the
// affected-workspace detector walk all of `apps/web/src` and fail closed onto
// every web change. `@kilocode/db/…`, `@cloudflare/…` and friends keep their
// package names.
const webAppAliases = [
  ['@/lib/active-sessions-read-error', '../../apps/web/src/lib/active-sessions-read-error.ts'],
  ['@/lib/auth/kilo-token-signing', '../../apps/web/src/lib/auth/kilo-token-signing.ts'],
  ['@/lib/bounded-service-fetch', '../../apps/web/src/lib/bounded-service-fetch.ts'],
  [
    '@/lib/cloud-agent/hosted-session-rows',
    '../../apps/web/src/lib/cloud-agent/hosted-session-rows.ts',
  ],
  [
    '@/lib/cloud-agent/session-sync-summaries',
    '../../apps/web/src/lib/cloud-agent/session-sync-summaries.ts',
  ],
  ['@/lib/session-associated-pr', '../../apps/web/src/lib/session-associated-pr.ts'],
  ['@/lib/session-ingest-web-request', '../../apps/web/src/lib/session-ingest-web-request.ts'],
  ['@/lib/web-config.server', '../../apps/web/src/lib/web-config.server.ts'],
].map(([find, relative]) => ({
  find,
  replacement: fileURLToPath(new URL(relative, import.meta.url).href),
}));
// Map only the specific @kilocode/web-shared modules imported by the
// active-sessions-list graph above (avoiding a directory-wide alias into
// packages/web-shared/src that causes scripts/affected-workspaces.mjs to trigger
// all 9 cloud-agent-next CI shards on every unrelated web-shared or db change).
const webSharedAliases = [
  ['@kilocode/web-shared/lib/cloudflare-ip', '../../packages/web-shared/src/lib/cloudflare-ip.ts'],
  ['@kilocode/web-shared/lib/config.server', '../../packages/web-shared/src/lib/config.server.ts'],
  ['@kilocode/web-shared/lib/constants', '../../packages/web-shared/src/lib/constants.ts'],
  ['@kilocode/web-shared/lib/dotenvx', '../../packages/web-shared/src/lib/dotenvx.ts'],
  ['@kilocode/web-shared/lib/drizzle', '../../packages/web-shared/src/lib/drizzle.ts'],
  [
    '@kilocode/web-shared/lib/http/forwarded-hop',
    '../../packages/web-shared/src/lib/http/forwarded-hop.ts',
  ],
  [
    '@kilocode/web-shared/lib/observability/answer-budget-error',
    '../../packages/web-shared/src/lib/observability/answer-budget-error.ts',
  ],
  [
    '@kilocode/web-shared/lib/ai-gateway/production-secret-names',
    '../../packages/web-shared/src/lib/ai-gateway/production-secret-names.ts',
  ],
  [
    '@kilocode/web-shared/lib/ai-gateway/report-window',
    '../../packages/web-shared/src/lib/ai-gateway/report-window.ts',
  ],
  ['@kilocode/web-shared/lib/read-replicas', '../../packages/web-shared/src/lib/read-replicas.ts'],
  ['@kilocode/web-shared/lib/server-secret', '../../packages/web-shared/src/lib/server-secret.ts'],
  [
    '@kilocode/web-shared/lib/service-credential-failure',
    '../../packages/web-shared/src/lib/service-credential-failure.ts',
  ],
  [
    '@kilocode/web-shared/lib/service-fetch-timeout',
    '../../packages/web-shared/src/lib/service-fetch-timeout.ts',
  ],
  [
    '@kilocode/web-shared/lib/service-sender-auth',
    '../../packages/web-shared/src/lib/service-sender-auth.ts',
  ],
  [
    '@kilocode/web-shared/lib/sts-secret-read-failure',
    '../../packages/web-shared/src/lib/sts-secret-read-failure.ts',
  ],
  ['@kilocode/web-shared/lib/tokens', '../../packages/web-shared/src/lib/tokens.ts'],
  ['@kilocode/web-shared/lib/utils.server', '../../packages/web-shared/src/lib/utils.server.ts'],
  [
    '@kilocode/web-shared/lib/worker-connect-retry',
    '../../packages/web-shared/src/lib/worker-connect-retry.ts',
  ],
].map(([find, relative]) => ({
  find,
  replacement: fileURLToPath(new URL(relative, import.meta.url).href),
}));
const durableObjectsStub = fileURLToPath(
  new URL('./test/stubs/cloudflare-durable-objects.ts', import.meta.url).href
);

// Unit tests - run in Node (fast, supports vi.mock and global mocking)
export default defineConfig({
  plugins: [
    sqlAsText,
    ...(useBlacksmithTestSelection
      ? [
          blacksmith({
            dependencies: {
              // pnpm patches modify packages at unchanged versions, which runtime
              // package tracking cannot detect. Globs resolve from this config root.
              '**': [
                '../../patches/**',
                '../../.github/workflows/ci.yml',
                '../../.github/workflows/cloud-agent-runtime-publish.yml',
                '../../.github/workflows/deploy-cloud-agent-next.yml',
                '../../.github/workflows/deploy-workers.yml',
                '../../apps/web/tsconfig.json',
                '../../dev/local/wrangler-registry.ts',
                '../../packages/sandbox-sdk/src/development.ts',
                '../../packages/session-ingest-contracts/src/cloud-agent-billing.ts',
                'scripts/dev-sandbox-tls.ts',
                'Dockerfile.containers.runtime-free',
                'deploy/aws/ec2-image/kilo-role',
                'deploy/aws/ec2-image/toolset.sh',
                'deploy/aws/runtime/launch-document.mjs',
                'deploy/aws/template.ec2.json',
                'package.json',
                'runtime-targets.json',
                'scripts/dev.sh',
                'scripts/kilo-git-credential',
                'src/control-plane/session/drizzle/meta/**',
                'test/e2e/deploy/upload-access-secrets.sh',
                'test/e2e/wrangler.fake-llm.jsonc',
                'wrapper/**',
                'wrangler.jsonc',
              ],
              // The suite readdir-scans every apps/web/src source file for
              // @cloud-agent-shared imports, so any web source change can
              // change its result.
              'src/shared/environment-build-status.test.ts': [
                '../../apps/web/src/**',
                'src/shared/**',
              ],
              'src/uts-local-credentials.test.ts': ['src/**'],
            },
          }),
        ]
      : []),
  ],
  resolve: {
    alias: [
      { find: /^cloudflare:durable-objects$/, replacement: durableObjectsStub },
      {
        find: /^server-only$/,
        replacement: fileURLToPath(
          new URL('../../apps/web/src/tests/setup/__mocks__/server-only.js', import.meta.url).href
        ),
      },
      {
        find: /^@kilocode\/sts-contracts$/,
        replacement: fileURLToPath(
          new URL('../../packages/sts-contracts/src/index.ts', import.meta.url).href
        ),
      },
      ...webAppAliases,
      ...webSharedAliases,
    ],
  },
  test: {
    testTimeout: 15_000,
    name: 'unit',
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts', 'scripts/**/*.test.ts', 'test/unit/**/*.test.ts'],
    // The duplication checker runs in the `other` CI part via `test:checkers`,
    // so exclude it from unit shards to avoid running it twice.
    exclude: ['test/integration/**/*.test.ts', 'scripts/check-duplication.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: ['node_modules/', 'dist/', '**/*.test.ts'],
    },
    server: {
      deps: {
        external: ['@cloudflare/containers'],
      },
    },
  },
});
