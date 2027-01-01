import blacksmith from '@useblacksmith/vitest';
import { defineConfig } from 'vitest/config';

const useBlacksmithTestSelection =
  process.env.BLACKSMITH_TEST_SELECTION === '1' ||
  (process.env.GITHUB_ACTIONS === 'true' && process.env.BLACKSMITH_TEST_SELECTION !== '0');

export default defineConfig({
  plugins: [
    {
      name: 'yaml-text',
      transform(code, id) {
        if (!id.endsWith('.yaml')) return null;
        return { code: `export default ${JSON.stringify(code)};`, map: null };
      },
    },
    ...(useBlacksmithTestSelection
      ? [
          blacksmith({
            dependencies: {
              // Globs resolve from this config root; map repo-root pnpm patches
              // and fs-read policies, SQL, workflows, env config and worker
              // wrangler configs that runtime import tracking cannot see.
              '**': [
                '../../patches/**',
                'policy/**',
                'sql/**',
                'src/local.ts',
                'README.md',
                'wrangler*.jsonc',
                '../../**/src/secrets.ts',
                '../../**/wrangler*.json',
                '../../**/wrangler*.jsonc',
                '../../**/wrangler*.toml',
                '../../.github/**',
                '../../config/**',
                '../../dev/local/auth/workloads.json',
                '../../packages/db/src/schema.ts',
                '../../packages/web-shared/src/lib/bouncer/sts-auth-contract.ts',
                '../../packages/web-shared/src/lib/read-replicas.ts',
                '../../scripts/prod-operator/**',
                '../../services/github-egress/deploy/aws/template.egress.json',
                '../../services/github-egress/deploy/aws/verify-bundle.mjs',
                '../../services/usage-ingest/README.md',
                '../../services/uts/migrations/**',
                '../../services/uts/production-migration-target.json',
              ],
              'test/runtime/**/*.test.ts': [
                'src/**',
                'test/fixtures/**',
                'test/worker/**',
                '../../packages/sts-contracts/src/**',
                '../../packages/uts-contracts/src/**',
                '../../packages/verify/src/**',
                '../../packages/worker-utils/src/**',
              ],
            },
          }),
        ]
      : []),
  ],
  test: {
    environment: 'node',
    // The repo suites share one PostgreSQL cluster and one set of cluster-wide roles
    // (`kilocode_app`, `kilocode_web`, `kilo_lease_issuer`), so two files must never run at
    // once.
    fileParallelism: false,
    // Postgres integration tests shell out to `docker exec ... psql` repeatedly, which
    // routinely exceeds Vitest's 5s default under CI load.
    testTimeout: 20_000,
    include: ['test/repo/**/*.test.ts', 'test/runtime/**/*.test.ts'],
  },
});
