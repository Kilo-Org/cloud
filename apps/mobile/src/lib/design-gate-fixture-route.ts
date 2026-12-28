const USAGE_SCOPE_FIXTURE = /dev\/usage-scope-fixture\/([^/?#]+)/;
const ORG_AUTO_ROUTING_FIXTURE = /dev\/org-auto-routing-fixture\/([^/?#]+)/;
const BYOK_KILO_CREDITS_FALLBACK_FIXTURE =
  /(?:^|\/)dev\/byok-kilo-credits-fallback-fixture\/([^/?#]+)\/?$/;
const PROFILE_VARIABLES_FIXTURE = /(?:^|\/)dev\/profile-variables-fixture\/([^/?#]+)\/?$/;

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
  const byokFallback = BYOK_KILO_CREDITS_FALLBACK_FIXTURE.exec(path);
  if (byokFallback) {
    return `/(auth)/byok-kilo-credits-fallback-fixture?state=${byokFallback[1]}`;
  }
  const profileVariables = PROFILE_VARIABLES_FIXTURE.exec(path);
  if (profileVariables) {
    return `/(auth)/profile-variables-fixture?state=${profileVariables[1]}`;
  }
  return null;
}
