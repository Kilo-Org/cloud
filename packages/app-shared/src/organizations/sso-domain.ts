import * as z from 'zod';

// Characters that WHATWG URL would strip, reinterpret as host/path/credentials, or
// percent-decode. Reject them so malformed input cannot silently become another domain.
const FORBIDDEN_DOMAIN_CHARS = /[\u0000-\u0020\u007f-\u009f\s/?#:@\\\[\]%]/;
const ASCII_ONLY = /^[\x00-\x7f]*$/;
const IPV4_HOSTNAME = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * Canonicalizes a bare domain to lowercase ASCII Punycode (IDNA A-label) using the
 * platform-agnostic WHATWG URL parser (UTS #46 ToASCII). Keep in sync with the
 * canonicalizer in `@kilocode/uts-contracts`.
 */
export function canonicalizeDomainToAscii(domain: string): string | null {
  if (!domain || FORBIDDEN_DOMAIN_CHARS.test(domain)) return null;
  if (ASCII_ONLY.test(domain)) return domain.toLowerCase();

  let hostname: string;
  try {
    hostname = new URL(`http://${domain}`).hostname;
  } catch {
    return null;
  }
  if (IPV4_HOSTNAME.test(hostname)) return null;
  return hostname;
}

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

/**
 * Normalizes an SSO domain: trims, lowercases, and validates it.
 * Returns the normalized domain, or null if it is not a valid domain.
 *
 * Unlike `normalizeCompanyDomain`, this does NOT accept URLs: an SSO domain is
 * a bare domain (e.g. "acme.com"), and "https://acme.com" is rejected.
 */
export function normalizeSsoDomain(domain: string): string | null {
  const trimmed = domain.trim();
  if (!trimmed) return null;
  const canonical = canonicalizeDomainToAscii(trimmed);
  return canonical !== null && isValidDomain(canonical) ? canonical : null;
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
