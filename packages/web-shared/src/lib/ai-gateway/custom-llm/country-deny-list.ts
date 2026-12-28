import type { CustomLlmDefinition } from '@kilocode/db/schema-types';

/**
 * Vercel's `x-vercel-ip-country`, or null when it is absent, as in local development, or is not a
 * two-letter country code.
 */
export function requestCountryCode(headers: Headers | undefined): string | null {
  const code = headers?.get('x-vercel-ip-country')?.trim().toUpperCase();
  return code !== undefined && /^[A-Z]{2}$/.test(code) ? code : null;
}

/**
 * Whether inference may serve the custom LLM. A definition with a deny list needs a known country:
 * without one the gateway cannot tell that the request does not come from a denied country.
 */
export function isCustomLlmServedInCountry(
  definition: CustomLlmDefinition,
  countryCode: string | null
): boolean {
  const denied = definition.country_deny_list ?? [];
  return denied.length === 0 || (countryCode !== null && !denied.includes(countryCode));
}

/**
 * Whether a model list hides the custom LLM. Lists are also built without a request, so an unknown
 * country hides nothing; {@link isCustomLlmServedInCountry} decides inference.
 */
export function isCustomLlmDeniedInCountry(
  definition: CustomLlmDefinition,
  countryCode: string | null
): boolean {
  return countryCode !== null && (definition.country_deny_list?.includes(countryCode) ?? false);
}
