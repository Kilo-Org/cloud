import 'server-only';

import {
  resolveEffectiveOrganizationSsoPolicy,
  type EffectiveOrganizationSsoPolicy,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';

// createTRPCContext supplies a new Headers object per request. Weak keys keep
// this memo within that request, including concurrent reads sharing a request.
const policiesByRequest = new WeakMap<
  Headers,
  Map<string, Promise<EffectiveOrganizationSsoPolicy>>
>();

/**
 * Resolves the effective SSO policy for an organization, sharing one in-flight or resolved read
 * per request headers instance and canonical organization id. Failed reads are evicted so a
 * transient failure or unavailable policy is never cached.
 */
export function resolveRequestSsoPolicy(
  organizationId: string,
  headers?: Headers
): Promise<EffectiveOrganizationSsoPolicy> {
  const canonicalOrganizationId = organizationId.toLowerCase();
  if (!headers) return resolveEffectiveOrganizationSsoPolicy(canonicalOrganizationId);
  let policies = policiesByRequest.get(headers);
  if (!policies) {
    policies = new Map();
    policiesByRequest.set(headers, policies);
  }
  const requestPolicies = policies;
  let shared = requestPolicies.get(canonicalOrganizationId);
  if (!shared) {
    shared = resolveEffectiveOrganizationSsoPolicy(canonicalOrganizationId).catch(error => {
      requestPolicies.delete(canonicalOrganizationId);
      throw error;
    });
    requestPolicies.set(canonicalOrganizationId, shared);
  }
  return shared;
}
