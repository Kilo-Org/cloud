/**
 * Runtime-neutral provider safety-identifier contract shared by Node and Web
 * Crypto callers. Keep this module free of runtime imports and crypto APIs.
 */

export const PROVIDER_HASH_SALT = 'd20250815';

export const OPENROUTER_PROVIDER_HASH_PEPPER = 'henk is a boss';
export const VERCEL_PROVIDER_HASH_PEPPER = 'vercel';

export function providerSpecificHashInput(payload: string, pepper: string): string {
  return PROVIDER_HASH_SALT + pepper + payload;
}

export function openRouterUpstreamSafetyIdentifierInput(
  organizationId: string,
  userHash: string
): string {
  // OpenRouter combines organization, user, and safety_identifier with hyphens for its identifier.
  // applyTrackingIds sends the same downstream hash for both request fields, requiring both copies.
  return `${organizationId}-${userHash}-${userHash}`;
}
