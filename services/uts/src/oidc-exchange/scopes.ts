import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
} from '@kilocode/uts-contracts';

export const WORKLOAD_OIDC_ALLOWED_SCOPE = KILO_GATEWAY_INFERENCE_SCOPE;
export const WORKLOAD_OIDC_AUDIENCE = KILO_GATEWAY_AUDIENCE;

export const WORKLOAD_OIDC_MCP_SCOPES = [
  KILO_MCP_CATALOG_READ_SCOPE,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
] as const;

export const WORKLOAD_OIDC_EXT_AUTH_SCOPES = [
  WORKLOAD_OIDC_ALLOWED_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
] as const;

export type WorkloadExtAuthScope = (typeof WORKLOAD_OIDC_EXT_AUTH_SCOPES)[number];

export function isWorkloadExtAuthScope(scope: string): scope is WorkloadExtAuthScope {
  return (WORKLOAD_OIDC_EXT_AUTH_SCOPES as readonly string[]).includes(scope);
}

/**
 * The OAuth `scope` claim as a list of tokens: a whitespace-delimited string, or an array of
 * strings. Any other shape yields no granted scopes (fail closed).
 */
export function parseOidcScopeClaim(claim: unknown): string[] {
  if (typeof claim === 'string') return claim.trim().split(/\s+/).filter(Boolean);
  if (Array.isArray(claim)) {
    return claim.filter((entry): entry is string => typeof entry === 'string');
  }
  return [];
}

/** The tokens of a trust policy's `extraClaims.scope` allowlist pin. */
export function parsePolicyPinnedScopes(claim: unknown): string[] {
  if (typeof claim !== 'string') return [];
  return parseOidcScopeClaim(claim);
}

/** Whether a policy's `extraClaims.scope` names any Kilo workload/MCP scope. */
export function policyPinsWorkloadScope(policy: { extraClaims: Record<string, string> }): boolean {
  return parsePolicyPinnedScopes(policy.extraClaims['scope']).some(isWorkloadExtAuthScope);
}

/**
 * Per-policy scope opt-in gate:
 * - A policy whose `extraClaims.scope` names any Kilo workload/MCP scope treats that claim as an
 *   explicit allowlist across every workload scope (gateway inference and MCP alike).
 * - Existing policies without `extraClaims.scope`, or with only customer-defined non-Kilo values,
 *   authorize only `kilo-gateway:inference` and refuse MCP scopes.
 */
export function policyAllowsWorkloadScope(
  policy: { extraClaims: Record<string, string> },
  scope: WorkloadExtAuthScope
): boolean {
  const pinnedScopes = parsePolicyPinnedScopes(policy.extraClaims['scope']);
  if (pinnedScopes.some(isWorkloadExtAuthScope)) {
    return pinnedScopes.includes(scope);
  }
  return scope === WORKLOAD_OIDC_ALLOWED_SCOPE;
}
