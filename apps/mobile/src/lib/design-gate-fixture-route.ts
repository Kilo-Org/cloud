const USAGE_SCOPE_FIXTURE = /dev\/usage-scope-fixture\/([^/?#]+)/;
const ORG_AUTO_ROUTING_FIXTURE = /dev\/org-auto-routing-fixture\/([^/?#]+)/;
const BYOK_CATALOG_MODE_FIXTURE = /(?:^|\/)dev\/byok-catalog-mode-fixture\/([^/?#]+)\/?$/;
const BYOK_KILO_CREDITS_FALLBACK_FIXTURE =
  /(?:^|\/)dev\/byok-kilo-credits-fallback-fixture\/([^/?#]+)\/?$/;
const CODE_REVIEWER_AUTO_RESOLVE_FIXTURE =
  /(?:^|\/)dev\/code-reviewer-auto-resolve-fixture\/([^/?#]+)\/?$/;
const ORG_MODES_FIXTURE = /(?:^|\/)dev\/org-modes-fixture\/([^/?#]+)\/?$/;
const CODE_REVIEW_ATTEMPT_PICKER_FIXTURE =
  /(?:^|\/)dev\/code-review-attempt-picker-fixture\/([^/?#]+)\/?$/;
const PROVIDERS_GATEWAYS_FIXTURE = /(?:^|\/)dev\/providers-gateways-fixture\/([^/?#]+)\/?$/;
const BITBUCKET_OAUTH_FIXTURE = /(?:^|\/)dev\/bitbucket-oauth-fixture\/([^/?#]+)\/?$/;
const CODE_REVIEWER_COMPUTE_FIXTURE = /(?:^|\/)dev\/code-reviewer-compute-fixture\/([^/?#]+)\/?$/;
const CODE_REVIEWER_EXCLUDED_BRANCHES_FIXTURE =
  /(?:^|\/)dev\/code-reviewer-excluded-branches-fixture\/([^/?#]+)\/?$/;
const RUNTIME_CONTINUATION_FIXTURE = /(?:^|\/)dev\/runtime-continuation-fixture\/([^/?#]+)\/?$/;
const TRIGGER_SKIP_IF_RUNNING_FIXTURE =
  /(?:^|\/)dev\/trigger-skip-if-running-fixture\/([^/?#]+)\/?$/;
const PROFILE_NETWORK_SECRETS_FIXTURE =
  /(?:^|\/)dev\/profile-network-secrets-fixture\/(loading|empty|happy|sheet|error)\/?$/;

/**
 * The development-only design-gate fixture routes that map a link state onto
 * one fixed mobile fixture screen. Returns null when the link names none of
 * them so the caller can continue through the other redirect handlers.
 */
export function designGateFixtureRoute(path: string): string | null {
  const usageScope = USAGE_SCOPE_FIXTURE.exec(path);
  if (usageScope) {
    return `/(auth)/usage-scope-fixture?state=${usageScope[1]}`;
  }
  const orgAutoRoute = ORG_AUTO_ROUTING_FIXTURE.exec(path);
  if (orgAutoRoute) {
    return `/(auth)/org-auto-routing-fixture?state=${orgAutoRoute[1]}`;
  }
  const byokCatalogMode = BYOK_CATALOG_MODE_FIXTURE.exec(path);
  if (byokCatalogMode) {
    return `/(auth)/byok-catalog-mode-fixture?state=${byokCatalogMode[1]}`;
  }
  const byokFallback = BYOK_KILO_CREDITS_FALLBACK_FIXTURE.exec(path);
  if (byokFallback) {
    return `/(auth)/byok-kilo-credits-fallback-fixture?state=${byokFallback[1]}`;
  }
  const codeReviewerAutoResolve = CODE_REVIEWER_AUTO_RESOLVE_FIXTURE.exec(path);
  if (codeReviewerAutoResolve) {
    return `/(auth)/code-reviewer-auto-resolve-fixture?state=${codeReviewerAutoResolve[1]}`;
  }
  const orgModes = ORG_MODES_FIXTURE.exec(path);
  if (orgModes) {
    return `/(auth)/org-modes-fixture?state=${orgModes[1]}`;
  }
  const codeReviewAttemptPicker = CODE_REVIEW_ATTEMPT_PICKER_FIXTURE.exec(path);
  if (codeReviewAttemptPicker) {
    return `/(auth)/code-review-attempt-picker-fixture?state=${codeReviewAttemptPicker[1]}`;
  }
  const providersGateways = PROVIDERS_GATEWAYS_FIXTURE.exec(path);
  if (providersGateways) {
    return `/(auth)/providers-gateways-fixture?state=${providersGateways[1]}`;
  }
  const bitbucketOAuth = BITBUCKET_OAUTH_FIXTURE.exec(path);
  if (bitbucketOAuth) {
    return `/(auth)/bitbucket-oauth-fixture?state=${bitbucketOAuth[1]}`;
  }
  const codeReviewerCompute = CODE_REVIEWER_COMPUTE_FIXTURE.exec(path);
  if (codeReviewerCompute) {
    return `/(auth)/code-reviewer-compute-fixture?state=${codeReviewerCompute[1]}`;
  }
  const codeReviewerExcludedBranches = CODE_REVIEWER_EXCLUDED_BRANCHES_FIXTURE.exec(path);
  if (codeReviewerExcludedBranches) {
    return `/(auth)/code-reviewer-excluded-branches-fixture?state=${codeReviewerExcludedBranches[1]}`;
  }
  const runtimeContinuation = RUNTIME_CONTINUATION_FIXTURE.exec(path);
  if (runtimeContinuation) {
    return `/(auth)/runtime-continuation-fixture?state=${runtimeContinuation[1]}`;
  }
  const triggerSkipIfRunning = TRIGGER_SKIP_IF_RUNNING_FIXTURE.exec(path);
  if (triggerSkipIfRunning) {
    return `/(auth)/trigger-skip-if-running-fixture?state=${triggerSkipIfRunning[1]}`;
  }
  const profileNetworkSecrets = PROFILE_NETWORK_SECRETS_FIXTURE.exec(path);
  if (profileNetworkSecrets) {
    return `/(auth)/profile-network-secrets-fixture?state=${profileNetworkSecrets[1]}`;
  }
  return null;
}
