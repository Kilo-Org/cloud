// The `ci-wiring` job runs these suites in one `node --test` invocation. The
// list and the command live here so every suite that pins that job reads one
// definition, and their assertions cannot disagree about what the job must
// run. A suite added to, removed from, or reordered in this list belongs in
// the job's step in the same change.
export const wiringSuites = [
  'scripts/stacked-ci.test.mjs',
  'scripts/changed-dependencies.test.mjs',
  'scripts/build-key-inputs.test.mjs',
  'scripts/ttsc-plugin-key.test.mjs',
  'scripts/affected-workspaces.test.mjs',
  'scripts/changed-workspaces.test.mjs',
  'scripts/changes-filter-retry.test.mjs',
  'scripts/typecheck-ci.test.mjs',
  'scripts/deploy-bundle.test.mjs',
  'scripts/deploy-prebuilt-worker.test.mjs',
  'scripts/deployment-workflows.test.mjs',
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
  'scripts/sts-github-app-token.test.mjs',
  'scripts/vercel-oidc-token-action.test.mjs',
  'scripts/firewall-rule-inventory.test.mjs',
  'scripts/vercel-firewall-rules.test.mjs',
  'scripts/ci/mcp-catalog-token.test.mjs',
  'scripts/ci/retained-disk-backfill.test.mjs',
  'scripts/ci/resolve-base-sha.test.mjs',
  'scripts/ci/verify-main-tree-reuse.test.mjs',
  'scripts/ci/match-path-filters.test.mjs',
  'scripts/pnpm-store-node-cache.test.mjs',
  'scripts/ci/check-cache-key.test.mjs',
  'scripts/ci/check-uts-migrations-needed.test.mjs',
];

export const wiringCommand = `node --test ${wiringSuites.join(' ')}`;
