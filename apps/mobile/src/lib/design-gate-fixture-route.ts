const USAGE_SCOPE_FIXTURE = /dev\/usage-scope-fixture\/([^/?#]+)/;
const ORG_AUTO_ROUTING_FIXTURE = /dev\/org-auto-routing-fixture\/([^/?#]+)/;
const BYOK_CATALOG_MODE_FIXTURE = /(?:^|\/)dev\/byok-catalog-mode-fixture\/([^/?#]+)\/?$/;
const BYOK_KILO_CREDITS_FALLBACK_FIXTURE =
  /(?:^|\/)dev\/byok-kilo-credits-fallback-fixture\/([^/?#]+)\/?$/;
const CODE_REVIEWER_ANALYTICS_REPO_FILTER_FIXTURE =
  /(?:^|\/)dev\/code-reviewer-analytics-repo-filter-fixture\/([^/?#]+)\/?$/;
const CODE_REVIEWER_AUTO_RESOLVE_FIXTURE =
  /(?:^|\/)dev\/code-reviewer-auto-resolve-fixture\/([^/?#]+)\/?$/;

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
  const codeReviewerAnalyticsRepoFilter = CODE_REVIEWER_ANALYTICS_REPO_FILTER_FIXTURE.exec(path);
  if (codeReviewerAnalyticsRepoFilter) {
    return `/(auth)/code-reviewer-analytics-repo-filter-fixture?state=${codeReviewerAnalyticsRepoFilter[1]}`;
  }
  const codeReviewerAutoResolve = CODE_REVIEWER_AUTO_RESOLVE_FIXTURE.exec(path);
  if (codeReviewerAutoResolve) {
    return `/(auth)/code-reviewer-auto-resolve-fixture?state=${codeReviewerAutoResolve[1]}`;
  }
  return null;
}
