/** Whether a domain is one of the Gmail mailbox domains whose local parts ignore dots. */
export function isGmailEmailDomain(domain: string | null | undefined): boolean {
  return domain === 'gmail.com' || domain === 'googlemail.com';
}

const SIMPLE_ASCII_DOMAIN = /^[a-z0-9.-]+$/;
// Whitespace, control characters, and URL syntax can be stripped or reinterpreted by the URL
// parser, so domains containing them are left untouched rather than rewritten.
const UNSAFE_URL_HOST_CHARACTER = /[\s/:?#@\\[\]%]/;

function hasUnsafeUrlHostCharacter(value: string): boolean {
  if (UNSAFE_URL_HOST_CHARACTER.test(value)) return true;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * Canonicalizes an email domain to lowercase ASCII Punycode (A-label) form using the same WHATWG
 * URL IDNA rules as `normalizeSsoDomain`. Simple ASCII domains without Punycode take a fast path;
 * inputs containing whitespace, control characters, or URL syntax are returned lowercased without
 * stripping or truncating them, and malformed Punycode never throws.
 */
export function canonicalizeEmailDomain(domain: string): string {
  const lowered = domain.toLowerCase();
  if (lowered.length === 0 || hasUnsafeUrlHostCharacter(lowered)) return lowered;
  if (SIMPLE_ASCII_DOMAIN.test(lowered) && !lowered.includes('xn--')) return lowered;
  if (hasUnsafeUrlHostCharacter(lowered.normalize('NFKC'))) return lowered;

  try {
    return new URL(`https://${lowered}/`).hostname.toLowerCase();
  } catch {
    return lowered;
  }
}

/**
 * Canonicalizes an email address for duplicate detection and per-mailbox limits: trims and
 * lowercases it, canonicalizes the domain to ASCII Punycode, drops a `+tag` only when the local
 * part has text before the `+` (a leading `+` is kept because no shorter mailbox remains), drops
 * dots from a Gmail local part without collapsing it to empty, and canonicalizes googlemail.com to
 * gmail.com.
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
