/** Whether a domain is one of the Gmail mailbox domains whose local parts ignore dots. */
export function isGmailEmailDomain(domain: string | null | undefined): boolean {
  return domain === 'gmail.com' || domain === 'googlemail.com';
}

const PLAIN_ASCII_DOMAIN = /^[a-z0-9.-]+$/;
const URL_DELIMITER_OR_WHITESPACE = /[\s:/?#@\\]/;

/**
 * Canonicalizes an email domain to its lowercase ASCII Punycode (A-label) form, matching
 * `normalizeSsoDomain` and WHATWG URL. Plain lowercase ASCII domains without `xn--` keep their
 * exact spelling (including IPv4 shorthands), while domains containing whitespace or URL
 * delimiters and malformed Punycode labels fall back to the lowercased input.
 */
export function canonicalizeEmailDomain(domain: string): string {
  const lowered = domain.toLowerCase();
  if (PLAIN_ASCII_DOMAIN.test(lowered) && !lowered.includes('xn--')) return lowered;
  if (URL_DELIMITER_OR_WHITESPACE.test(lowered)) return lowered;
  try {
    return new URL(`https://${lowered}`).hostname.toLowerCase();
  } catch {
    return lowered;
  }
}

/**
 * Canonicalizes an email address for duplicate detection and per-mailbox limits: trims and
 * lowercases it, drops a `+tag` only when the local part has text before the `+` (a leading `+`
 * is kept because no shorter mailbox remains), canonicalizes the domain to lowercase ASCII
 * Punycode, drops dots from a Gmail local part without collapsing it to empty, and
 * canonicalizes googlemail.com to gmail.com.
 */
export function normalizeEmail(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at === -1) return trimmed;

  let local = trimmed.slice(0, at);
  const domain = canonicalizeEmailDomain(trimmed.slice(at + 1));

  const plusIndex = local.indexOf('+');
  if (plusIndex > 0) {
    local = local.slice(0, plusIndex);
  }

  if (!isGmailEmailDomain(domain)) return `${local}@${domain}`;

  const mailbox = local.replaceAll('.', '');
  return `${mailbox === '' ? local : mailbox}@gmail.com`;
}
