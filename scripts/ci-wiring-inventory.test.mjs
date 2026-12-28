import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { load } from 'js-yaml';

import { wiringExtras, wiringSuites } from './ci-wiring-suites.mjs';

// This guard runs in the `test-scripts` job, not in `ci-wiring`: a guard inside
// the list it protects disappears together with its own row. Both expectations
// are literals on purpose. Change them in the same commit as the suite list.
const EXPECTED_SUITES = [
  'scripts/stacked-ci.test.mjs',
  'scripts/changed-dependencies.test.mjs',
  'scripts/build-key-inputs.test.mjs',
  'scripts/ttsc-plugin-key.test.mjs',
  'scripts/affected-workspaces.test.mjs',
  'scripts/changed-workspaces.test.mjs',
  'scripts/changes-filter-retry.test.mjs',
  'scripts/typecheck-ci.test.mjs',
  'scripts/wiring-imports.test.mjs',
  'scripts/deploy-bundle.test.mjs',
  'scripts/deploy-prebuilt-worker.test.mjs',
  'scripts/deployment-workflows.test.mjs',
  'scripts/axiom-deploy-annotations.test.mjs',
  'scripts/sync-eas-secrets.test.mjs',
  'scripts/preserve-kiloclaw-image.test.mjs',
  'scripts/vercel-live-commit.test.mjs',
  'scripts/vercel-app-decision.test.mjs',
  'scripts/workflow-fingerprint.test.mjs',
  'scripts/main-workflow-failure.test.mjs',
  'scripts/production-deploy-failure.test.mjs',
  'scripts/meta-janitor-approve.test.mjs',
  'scripts/mobile-sbom-workflow.test.mjs',
  'scripts/sts-deployment-watch.test.mjs',
  'scripts/wrangler-nonproduction-fence.test.mjs',
  'scripts/sts-deploy-token.test.mjs',
  'scripts/inherit-secret-bindings.test.mjs',
  'scripts/r2-temp-credentials.test.mjs',
  'scripts/sts-bundle-action.test.mjs',
  'scripts/sts-db-lease-action.test.mjs',
  'scripts/prod-operator-runner.test.mjs',
  'scripts/prod-operator-http-loop.test.mjs',
  'scripts/sts-github-app-token.test.mjs',
  'scripts/vercel-oidc-token-action.test.mjs',
  'scripts/firewall-rule-inventory.test.mjs',
  'scripts/vercel-firewall-rules.test.mjs',
  'scripts/ci/mcp-catalog-token.test.mjs',
  'scripts/ci/resolve-base-sha.test.mjs',
  'scripts/ci/verify-main-tree-reuse.test.mjs',
  'scripts/ci/scan-commit-range-trufflehog.test.mjs',
  'scripts/ci/verify-kwf-receipt.test.mjs',
  'scripts/ci/verify-kwf-verified-pr.test.mjs',
  'scripts/ci/match-path-filters.test.mjs',
  'scripts/ci/cloud-agent-plan.test.mjs',
  'scripts/ci/full-inventory.test.mjs',
  'scripts/pnpm-store-node-cache.test.mjs',
  'scripts/ci/check-cache-key.test.mjs',
  'scripts/ci/check-uts-migrations-needed.test.mjs',
  'scripts/ci/cancel-destroyed-merge-group.test.mjs',
  'scripts/ci/run-with-flake-telemetry.test.mjs',
  'scripts/ci/execution-record.test.mjs',
  'scripts/ci/ci-quarantine.test.mjs',
  'scripts/ci/oxfmt-cache.test.mjs',
  'scripts/ci/trpc-program-probe.test.mjs',
  'scripts/ci/pnpm-seed.test.mjs',
  'scripts/ci/pnpm-seed-consumer.test.mjs',
  'scripts/ci-wiring-shards.test.mjs',
];

test('the wiring job runs exactly the pinned suites', () => {
  assert.deepEqual(wiringSuites, EXPECTED_SUITES);
});

test('the wiring job runs exactly the pinned extra commands', () => {
  assert.deepEqual(
    wiringExtras.map(extra => extra.command),
    [
      'pnpm --filter cloud-agent-next test:runtime-ci',
      'node --test scripts/kilo-app-release-workflow.test.mjs',
    ]
  );
});

test('the wiring job starts the sharded runner with the matrix length as denominator', () => {
  const ci = load(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  const step = ci.jobs['ci-wiring'].steps.find(item => item.name === 'Test workflow wiring');
  assert.equal(step.run, 'node scripts/ci-wiring-suites.mjs --shard "$SHARD"');
  assert.deepEqual(step.env, { SHARD: '${{ matrix.shard }}/${{ strategy.job-total }}' });
});
