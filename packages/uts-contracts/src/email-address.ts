const DOMAIN_DELIMITERS = /[\s/\\?#:@%]/;
const DOTTED_QUAD = /^(?:\d{1,3}\.){3}\d{1,3}$/;

/** Whether every UTF-16 code unit is ASCII. */
function isAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return false;
  }
  return true;
}

/**
 * Canonicalizes an email domain to its lowercase ASCII Punycode (A-label) form, matching the
 * WHATWG `new URL` UTS #46 conversion used for SSO domains. Pure ASCII domains without `xn--`
 * skip URL parsing so numeric hosts are never rewritten to IPv4 literals. Whitespace and URL
 * delimiters, parse failures, and non-dotted-quad inputs rewritten to IPv4 literals are returned
 * lowercased unchanged, preserving surrounding whitespace for callers that rely on it.
 */
export function canonicalizeEmailDomain(domain: string): string {
  const lowered = domain.toLowerCase();
  if (isAscii(lowered) && !lowered.includes('xn--')) return lowered;
  if (DOMAIN_DELIMITERS.test(lowered)) return lowered;

  let hostname: string;
  try {
    hostname = new URL(`https://${lowered}`).hostname.toLowerCase();
  } catch {
    return lowered;
  }
  if (hostname === '' || !isAscii(hostname)) return lowered;
  if (DOTTED_QUAD.test(hostname) && !DOTTED_QUAD.test(lowered)) return lowered;
  return hostname;
}

/** Whether a domain is one of the Gmail mailbox domains whose local parts ignore dots. */
export function isGmailEmailDomain(domain: string | null | undefined): boolean {
  return domain === 'gmail.com' || domain === 'googlemail.com';
}

/**
 * Canonicalizes an email address for duplicate detection and per-mailbox limits: trims and
 * lowercases it, drops a `+tag` only when the local part has text before the `+` (a leading `+`
 * is kept because no shorter mailbox remains), drops dots from a Gmail local part without
 * collapsing it to empty, and canonicalizes googlemail.com to gmail.com.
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
