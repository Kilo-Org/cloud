import {
  canonicalizeEmailDomain,
  emailAddressVariants,
  emailDomainVariants,
  normalizeEmail as normalizeCanonicalEmail,
  normalizedEmailVariants,
} from '@kilocode/uts-contracts';

export {
  canonicalizeEmailDomain,
  emailAddressVariants,
  emailDomainVariants,
  normalizedEmailVariants,
};

/**
 * Splits an address at its last `@` into the local part and the domain. An
 * address without `@` yields no domain.
 */
function splitAtLastAt(email: string): { local: string; domain: string } | null {
  const at = email.lastIndexOf('@');
  if (at === -1) return null;
  return { local: email.slice(0, at), domain: email.slice(at + 1) };
}

/**
 * The canonical domain of an address: lowercased and IDNA-canonicalized to ASCII
 * Punycode. Unlike `getDeliveredEmailAddress`, it does not trim the input: the
 * address is passed through as stored, so an address carrying surrounding
 * whitespace yields a domain with that whitespace.
 */
export function getLowerDomainFromEmail(email: string): string | null {
  const split = splitAtLastAt(email);
  if (split === null || split.domain === '') return null;
  return canonicalizeEmailDomain(split.domain);
}

/**
 * The mailbox an outbound message is delivered to, trimmed and lowercased.
 *
 * Unlike `normalizeEmail`, it keeps a `+` suffix and Gmail dots, so it is safe
 * as the identity of a delivered credential: two addresses that differ in more
 * than case are two identities here. Use `normalizeEmail` for duplicate
 * detection and signup eligibility, never for deciding who a credential
 * authenticates.
 */
export function getDeliveredEmailAddress(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Normalizes an email address for duplicate detection. The canonical rule lives in
 * `@kilocode/uts-contracts` so Web, UTS send limits, and seed utilities agree.
 */
export function normalizeEmail(email: string): string {
  return normalizeCanonicalEmail(email);
}
