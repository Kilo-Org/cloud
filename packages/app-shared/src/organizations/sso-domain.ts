import * as z from 'zod';

// Each label: starts/ends with letter or digit, may contain hyphens in the middle.
// TLD must be 2+ chars. Supports unicode via \p{L} and \p{N}.
export const DOMAIN_REGEX =
  /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}][\p{L}\p{N}-]*[\p{L}\p{N}]$/u;

export const INVALID_DOMAIN_MESSAGE = 'Please enter a valid domain (e.g. acme.com)';

/**
 * Validates that a string looks like a valid domain.
 * Accepts ASCII, unicode (IDN), and punycode domains.
 */
export function isValidDomain(domain: string): boolean {
  if (domain.length > 253) return false;
  if (!DOMAIN_REGEX.test(domain)) return false;
  return domain.split('.').every(label => label.length <= 63);
}

/** Whether a normalized domain contains a Punycode (`xn--`) label. */
export function hasPunycodeLabel(domain: string): boolean {
  return /(?:^|\.)xn--/i.test(domain);
}

const ASCII_DOMAIN = /^[A-Za-z0-9.-]+$/;

/**
 * Normalizes an SSO domain: trims, lowercases, validates it, and canonicalizes
 * internationalized domain names to ASCII Punycode.
 * Returns the normalized domain, or null if it is not a valid domain.
 *
 * Unlike `normalizeCompanyDomain`, this does NOT accept URLs: an SSO domain is
 * a bare domain (e.g. "acme.com"), and "https://acme.com" is rejected.
 */
export function normalizeSsoDomain(domain: string): string | null {
  const trimmed = domain.trim();
  if (!isValidDomain(trimmed)) return null;
  // Plain ASCII domains are already canonical; avoid allocating a URL for them.
  // ASCII lowercasing is locale-independent, unlike Unicode case folding.
  if (ASCII_DOMAIN.test(trimmed)) return trimmed.toLowerCase();
  let hostname: string;
  try {
    // Browser-safe WHATWG URL parsing converts U-labels to A-labels using
    // UTS#46. Parse the original trimmed input, not a JS-lowercased copy, so
    // contextual mappings such as Greek capital sigma select the same A-label
    // as the browser and the DNS name.
    hostname = new URL(`http://${trimmed}`).hostname;
  } catch {
    return null;
  }
  if (!ASCII_DOMAIN.test(hostname) || !isValidDomain(hostname)) return null;
  return hostname;
}

/**
 * Zod schema for an SSO domain: trimmed, lowercased and validated. Unlike
 * `CompanyDomainSchema`, it accepts bare domains only, never URLs.
 */
export const OrganizationSSODomainSchema = z.string().transform((input, ctx) => {
  const normalized = normalizeSsoDomain(input);
  if (normalized === null) {
    ctx.addIssue({ code: 'custom', message: INVALID_DOMAIN_MESSAGE });
    return z.NEVER;
  }
  return normalized;
});
