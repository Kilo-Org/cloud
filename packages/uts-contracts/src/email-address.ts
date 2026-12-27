/** Whether a domain is one of the Gmail mailbox domains whose local parts ignore dots. */
export function isGmailEmailDomain(domain: string | null | undefined): boolean {
  return domain === 'gmail.com' || domain === 'googlemail.com';
}

const EMAIL_DOMAIN_URL_DELIMITER = /[\s:/\\?#[\]%@]/;

function isPlainAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return false;
  }
  return true;
}

/**
 * Canonicalizes an email domain: lowercases it and converts IDN and compatibility spellings to
 * their ASCII Punycode (A-label) form using WHATWG URL (UTS #46). Inputs that contain whitespace
 * or URL delimiter/authority characters are returned lowercased without parsing, and any parse
 * that changes the URL structure is rejected the same way, so surrounding whitespace and URL
 * syntax are never trimmed or stripped.
 */
export function canonicalizeEmailDomain(domain: string): string {
  const lowered = domain.toLowerCase();
  if (isPlainAscii(lowered) && !lowered.includes('xn--')) return lowered;
  if (EMAIL_DOMAIN_URL_DELIMITER.test(lowered)) return lowered;
  try {
    const url = new URL(`https://${lowered}`);
    if (
      url.username !== '' ||
      url.password !== '' ||
      url.port !== '' ||
      url.pathname !== '/' ||
      url.search !== '' ||
      url.hash !== '' ||
      url.hostname === ''
    ) {
      return lowered;
    }
    return url.hostname.toLowerCase();
  } catch {
    return lowered;
  }
}

/**
 * Canonicalizes an email address for duplicate detection and per-mailbox limits: trims and
 * lowercases it, drops a `+tag` only when the local part has text before the `+` (a leading `+`
 * is kept because no shorter mailbox remains), drops dots from a Gmail local part without
 * collapsing it to empty, and canonicalizes the domain and googlemail.com to gmail.com.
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
