// Characters that WHATWG URL would strip, reinterpret as host/path/credentials, or
// percent-decode. Reject them so malformed input cannot silently become another domain.
const FORBIDDEN_DOMAIN_CHARS = '/?#:@\\[]%';
const ASCII_ONLY = /^[\p{ASCII}]*$/u;
const IPV4_HOSTNAME = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function hasForbiddenDomainChar(domain: string): boolean {
  for (const char of domain) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
    if (FORBIDDEN_DOMAIN_CHARS.includes(char) || /\s/.test(char)) return true;
  }
  return false;
}

/**
 * Canonicalizes a bare domain to lowercase ASCII Punycode (IDNA A-label) using the
 * platform-agnostic WHATWG URL parser (UTS #46 ToASCII). ASCII input takes the fast path
 * and keeps the existing lowercase-only behavior. Non-ASCII input keeps its original case
 * so the URL parser applies UTS #46 case mapping once. Returns null for empty input,
 * URL-like characters, or hosts the URL parser would rewrite through its IPv4 parser.
 */
export function canonicalizeDomainToAscii(domain: string): string | null {
  if (!domain || hasForbiddenDomainChar(domain)) return null;
  if (ASCII_ONLY.test(domain)) return domain.toLowerCase();

  let hostname: string;
  try {
    hostname = new URL(`http://${domain}`).hostname;
  } catch {
    return null;
  }
  // WHATWG URL parses numeric hosts with its IPv4 parser, which rewrites label counts
  // (e.g. `１２７.１` -> `127.0.0.1`). Never return an unrelated address.
  if (IPV4_HOSTNAME.test(hostname)) return null;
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
 * collapsing it to empty, and canonicalizes googlemail.com to gmail.com. The domain is
 * canonicalized before lowercasing so its UTS #46 case mapping is applied once.
 */
export function normalizeEmail(email: string): string {
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf('@');
  if (at === -1) return trimmed.toLowerCase();

  let local = trimmed.slice(0, at).toLowerCase();
  const rawDomain = trimmed.slice(at + 1);
  const domain = canonicalizeDomainToAscii(rawDomain) ?? rawDomain.toLowerCase();

  const plusIndex = local.indexOf('+');
  if (plusIndex > 0) {
    local = local.slice(0, plusIndex);
  }

  if (!isGmailEmailDomain(domain)) return `${local}@${domain}`;

  const mailbox = local.replaceAll('.', '');
  return `${mailbox === '' ? local : mailbox}@gmail.com`;
}
