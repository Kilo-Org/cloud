import * as z from 'zod';

import {
  INVALID_DOMAIN_MESSAGE,
  isValidDomain,
} from '@kilocode/app-shared/organizations/sso-domain';

export {
  DOMAIN_REGEX,
  INVALID_DOMAIN_MESSAGE,
  isValidDomain,
  normalizeSsoDomain,
  OrganizationSSODomainSchema,
} from '@kilocode/app-shared/organizations/sso-domain';

/**
 * Normalizes a company domain input. Accepts bare domains or full URLs.
 * Returns just the hostname, or null if the input is empty/whitespace.
 *
 * Unicode/IDN domains are preserved in their original form (e.g. "münchen.de").
 *
 * We avoid new URL() because it punycode-encodes unicode hostnames
 * and domainToUnicode() from node:url isn't available in the browser.
 */
export function normalizeCompanyDomain(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  let authority = trimmed;

  const protoEnd = authority.indexOf('://');
  if (protoEnd !== -1) authority = authority.slice(protoEnd + 3);

  // Strip userinfo (user:pass@) — only within the authority (before /, ?, or #)
  const authorityEnd = authority.search(/[/?#]/);
  const authorityPart = authorityEnd !== -1 ? authority.slice(0, authorityEnd) : authority;
  const atIndex = authorityPart.lastIndexOf('@');
  if (atIndex !== -1) authority = authority.slice(atIndex + 1);

  const hostname = authority.split(/[/:?#]/)[0];

  return hostname || null;
}

/**
 * Zod schema that normalizes and validates a company domain.
 *
 * Input: string (bare domain or full URL)
 * Output: string (validated domain) or null (if input was empty/whitespace)
 */
export const CompanyDomainSchema = z
  .string()
  .transform(normalizeCompanyDomain)
  .pipe(z.string().refine(isValidDomain, { message: INVALID_DOMAIN_MESSAGE }).nullable());
