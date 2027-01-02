import {
  canonicalizeEmailDomain,
  normalizeEmail as normalizeCanonicalEmail,
  normalizeEmailVariants as normalizeCanonicalEmailVariants,
} from '@kilocode/uts-contracts';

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
 * The domain of an address, canonicalized: trimmed, lowercased, and converted
 * from IDN or Punycode forms to its lowercase ASCII A-label. Returns null when
 * the address has no domain.
 */
export function getLowerDomainFromEmail(email: string): string | null {
  const split = splitAtLastAt(email);
  return split === null ? null : canonicalizeEmailDomain(split.domain) || null;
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

/**
 * Every stored normalized spelling of an address: the canonical A-label form and the
 * earlier lower-case Unicode forms. Use for lookups against rows written before domains
 * were canonicalized.
 */
export function normalizeEmailVariants(email: string): string[] {
  return normalizeCanonicalEmailVariants(email);
}
