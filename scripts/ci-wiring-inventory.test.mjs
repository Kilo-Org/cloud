import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { load } from 'js-yaml';

import { evaluateFilters } from './ci/match-path-filters.mjs';
import { wiringExtras, wiringSuiteParts, wiringSuites } from './ci-wiring-suites.mjs';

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
  'scripts/check-worker-routing.test.mjs',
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
  'scripts/ci/mcp-catalog-token.test.mjs',
  'scripts/ci/resolve-base-sha.test.mjs',
  'scripts/ci/verify-main-tree-reuse.test.mjs',
  'scripts/ci/scan-commit-range-trufflehog.test.mjs',
  'scripts/ci/verify-kwf-receipt.test.mjs',
  'scripts/ci/verify-kwf-verified-pr.test.mjs',
  'scripts/ci/match-path-filters.test.mjs',
  'scripts/ci/cloud-agent-plan.test.mjs',
  'scripts/ci/full-inventory.test.mjs',
  'scripts/ci/full-verdict.test.mjs',
  'scripts/ci/deploy-batch.test.mjs',
  'scripts/ci/deploy-candidate.test.mjs',
  'scripts/ci/deploy-identical-inputs.test.mjs',
  'scripts/ci/deploy-reader-probe.test.mjs',
  'scripts/pnpm-store-node-cache.test.mjs',
  'scripts/ci/check-cache-key.test.mjs',
  'scripts/ci/pack-selected-tests.test.mjs',
  'scripts/ci/selected-obligations.test.mjs',
  'scripts/ci/kwf-plan.test.mjs',
  'scripts/ci/kwf-task.test.mjs',
  'scripts/ci/kwf-task-cache.test.mjs',
  'scripts/ci/kwf-prewarm-transforms.test.mjs',
  'scripts/ci/run-packed-tests.test.mjs',
  'scripts/ci/check-uts-migrations-needed.test.mjs',
  'scripts/ci/cancel-destroyed-merge-group.test.mjs',
  'scripts/ci/run-with-flake-telemetry.test.mjs',
  'scripts/ci/execution-record.test.mjs',
  'scripts/ci/ci-quarantine.test.mjs',
  'scripts/ci/oxfmt-cache.test.mjs',
  'scripts/ci/trpc-program-probe.test.mjs',
  'scripts/ci/pnpm-seed.test.mjs',
  'scripts/ci/ttsc-seed.test.mjs',
  'scripts/ci/pnpm-seed-consumer.test.mjs',
  'scripts/ci-wiring-shards.test.mjs',
];

test('the wiring job runs exactly the pinned suites', () => {
  assert.deepEqual(wiringSuites, EXPECTED_SUITES);
});

const EXPECTED_PARTS = {
  'scripts/ci/execution-record.test.mjs': 12,
  'scripts/ci/scan-commit-range-trufflehog.test.mjs': 3,
  'scripts/ci/selected-obligations.test.mjs': 8,
  'scripts/deployment-workflows.test.mjs': 8,
  'scripts/vercel-app-decision.test.mjs': 4,
};

const partCounts = parts =>
  Object.fromEntries(Object.entries(parts).map(([file, entry]) => [file, entry.parts]));

function validateParts(parts) {
  assert.deepEqual(partCounts(parts), EXPECTED_PARTS);
}

test('the wiring job splits exactly the pinned suites into the pinned parts', () => {
  validateParts(wiringSuiteParts);
});

test('the wiring parts pin rejects a removed partition entry', () => {
  const parts = { ...wiringSuiteParts };
  delete parts['scripts/ci/execution-record.test.mjs'];
  assert.throws(() => validateParts(parts), assert.AssertionError);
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

const readCi = () =>
  load(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
const shardStep = ci =>
  ci.jobs['ci-wiring'].steps.find(step => step.name === 'Test workflow wiring');
const resultStep = ci => ci.jobs.test.steps.find(step => step.name === 'Check test results');
const filtersStep = ci => ci.jobs.changes.steps.find(step => step.id === 'filters');

// The contract of the job, except its runner label, kept out of the job itself: a run that
// skips `ci-wiring`, or one of its legs, also skips every check inside it.
function validateWiringJob(ci) {
  assert.equal(ci.defaults, undefined);
  // The job condition and the required check both trust this selection, so a
  // wrong value would skip the job with a passing check.
  assert.equal(ci.jobs.changes.outputs.wiring, '${{ steps.filters.outputs.wiring }}');
  assert.deepEqual(filtersStep(ci), {
    name: 'Evaluate path filters',
    id: 'filters',
    env: {
      BASE_SHA: '${{ steps.base.outputs.base_sha }}',
      MAIN_REUSED: '${{ steps.main_reuse.outputs.reused }}',
      SKIP_HEAVY:
        "${{ steps.main_reuse.outputs.reused == 'true' || steps.kwf_receipt.outputs.reused == 'true' }}",
    },
    run:
      'if [ "${FORCE_FULL:-}" = "true" ]; then\n' +
      '  node scripts/ci/match-path-filters.mjs --full >> "$GITHUB_OUTPUT"\n' +
      'else\n' +
      '  node scripts/ci/match-path-filters.mjs >> "$GITHUB_OUTPUT"\n' +
      'fi\n',
  });
  const { steps, ...job } = ci.jobs['ci-wiring'];
  delete job['runs-on'];
  assert.deepEqual(job, {
    needs: 'changes',
    if: "(vars.CI_LEGACY_GHA_SHARDS == 'true' || needs.changes.outputs.force_full == 'true') && needs.changes.outputs.wiring == 'true'",
    name: 'ci-wiring (${{ matrix.shard }}/12)',
    strategy: {
      'fail-fast': false,
      matrix: { shard: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] },
    },
    'timeout-minutes': 10,
  });
  // The exact step also rules out a condition, `continue-on-error`, another
  // shell and another working directory.
  const step = shardStep(ci);
  assert.deepEqual(step, {
    name: 'Test workflow wiring',
    env: { SHARD: '${{ matrix.shard }}/${{ strategy.job-total }}' },
    run: 'node scripts/ci-wiring-suites.mjs --shard "$SHARD"',
  });
  const install = steps.findIndex(({ run }) => /^pnpm install /.test(run ?? ''));
  assert.ok(install >= 0 && install < steps.indexOf(step), 'install before the suites');

  assert.ok(ci.jobs.test.needs.includes('ci-wiring'));
  const result = { ...resultStep(ci) };
  delete result.run;
  assert.deepEqual(result, {
    name: 'Check test results',
    env: {
      LEGACY_SHARDS:
        "${{ vars.CI_LEGACY_GHA_SHARDS == 'true' || needs.changes.outputs.force_full == 'true' }}",
      RESULTS: '${{ toJSON(needs.*.result) }}',
      REPO_GUARDS_RESULT: '${{ needs.repo-guards.result }}',
      WIRING_SELECTED: '${{ needs.changes.outputs.wiring }}',
      WIRING_RESULT: '${{ needs.ci-wiring.result }}',
      WORKSPACE_MATRIX: '${{ needs.changes.outputs.workspace_matrix }}',
      WORKSPACE_RESULT: '${{ needs.workspace-tests.result }}',
      WORKSPACE_EXPECTED: '${{ needs.changes.outputs.workspace_expected }}',
      WORKSPACE_COMPLETED: '${{ toJSON(needs.workspace-tests.outputs) }}',
    },
  });
}

test('the wiring job and the required check keep their contract', () => {
  validateWiringJob(readCi());
});

const defects = {
  'selection from another filter': ci =>
    (ci.jobs.changes.outputs.wiring = '${{ steps.filters.outputs.harness_sdk }}'),
  'constant selection': ci => (ci.jobs.changes.outputs.wiring = 'false'),
  'selection step that reports every tree as reused': ci =>
    (filtersStep(ci).env.MAIN_REUSED = 'true'),
  'selection step that overrides the filter': ci =>
    (filtersStep(ci).run += '\necho "wiring=false" >> "$GITHUB_OUTPUT"'),
  'missing step': ci => ci.jobs['ci-wiring'].steps.pop(),
  'conditional step': ci => (shardStep(ci).if = "matrix.shard != '1'"),
  'step that ignores its failure': ci => (shardStep(ci)['continue-on-error'] = true),
  'step with another shell': ci => (shardStep(ci).shell = 'bash {0} || true'),
  'step in another directory': ci => (shardStep(ci)['working-directory'] = 'apps/mobile'),
  'step before the install': ci => ci.jobs['ci-wiring'].steps.unshift(shardStep(ci)),
  'narrower job condition': ci => (ci.jobs['ci-wiring'].if += " && github.event_name == 'push'"),
  'job without a gate': ci => delete ci.jobs['ci-wiring'].if,
  'job that ignores its failure': ci => (ci.jobs['ci-wiring']['continue-on-error'] = true),
  'job with other defaults': ci => (ci.jobs['ci-wiring'].defaults = { run: { shell: 'sh' } }),
  'fail-fast matrix': ci => (ci.jobs['ci-wiring'].strategy['fail-fast'] = true),
  'missing leg': ci => ci.jobs['ci-wiring'].strategy.matrix.shard.pop(),
  'repeated legs': ci => (ci.jobs['ci-wiring'].strategy.matrix.shard = [2, 2, 4, 4]),
  'excluded leg': ci => (ci.jobs['ci-wiring'].strategy.matrix.exclude = [{ shard: 1 }]),
  'job the required check does not need': ci =>
    (ci.jobs.test.needs = ci.jobs.test.needs.filter(need => need !== 'ci-wiring')),
  'required check without the wiring result': ci => delete resultStep(ci).env.WIRING_RESULT,
  'conditional required check': ci => (resultStep(ci).if = 'false'),
};
for (const [defect, apply] of Object.entries(defects)) {
  test(`the wiring contract rejects: ${defect}`, () => {
    const ci = readCi();
    apply(ci);
    assert.throws(() => validateWiringJob(ci), assert.AssertionError);
  });
}

test('the required check accepts a skipped wiring job only when wiring was not selected', () => {
  const { run } = resultStep(readCi());
  const passes = (
    selected,
    wiring,
    { legacy = 'true', results = JSON.stringify(['success', wiring]) } = {}
  ) =>
    spawnSync('bash', ['-c', run], {
      env: {
        ...process.env,
        LEGACY_SHARDS: legacy,
        REPO_GUARDS_RESULT: 'success',
        RESULTS: results,
        WIRING_SELECTED: selected,
        WIRING_RESULT: wiring,
        WORKSPACE_MATRIX: '[]',
        WORKSPACE_RESULT: 'skipped',
        WORKSPACE_EXPECTED: '{}',
        WORKSPACE_COMPLETED: '{}',
      },
    }).status === 0;
  assert.equal(passes('true', 'success'), true);
  assert.equal(passes('false', 'skipped'), true);
  assert.equal(passes('true', 'skipped'), false, 'selected but skipped');
  assert.equal(passes('', 'skipped'), false, 'no selection reported');
  for (const selected of ['true', 'false']) {
    assert.equal(passes(selected, 'failure'), false);
    assert.equal(passes(selected, 'cancelled'), false);
  }
  // Native CI runs the shards directly: the shared result check still rejects
  // every failed delegated job while legacy-only checks stand down.
  assert.equal(
    passes('true', 'skipped', {
      legacy: 'false',
      results: JSON.stringify(['success', 'skipped']),
    }),
    true,
    'legacy-only wiring is not required when native CI runs the shards'
  );
  assert.equal(
    passes('true', 'skipped', { legacy: 'false', results: JSON.stringify(['failure']) }),
    false,
    'a failed delegated job still fails the required test check'
  );
});

test('the path filters always report the wiring selection', () => {
  const select = (changedFiles, options) =>
    evaluateFilters({ changedFiles, baseValid: true, eventName: 'pull_request', ...options })
      .wiring;
  assert.equal(select(['README.md']), 'false');
  assert.equal(select(['.github/workflows/ci.yml']), 'true');
  assert.equal(select([], { full: true }), 'true');
  assert.equal(select(['.github/workflows/ci.yml'], { mainReused: true }), 'false');
});
