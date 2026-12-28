const DOMAIN_DELIMITERS = /[\s/\\?#:@%]/;
const DOTTED_QUAD = /^(?:\d{1,3}\.){3}\d{1,3}$/;

/** Whether every UTF-16 code unit is ASCII. */
function isAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return false;
  }
  return true;
}

/** Whether the value has a C0 control character, which URL parsing trims or strips. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) <= 0x1f) return true;
  }
  return false;
}

/** Whether the value has whitespace, a URL delimiter, or a C0 control character. */
function hasDomainDelimiter(value: string): boolean {
  return hasControlCharacter(value) || DOMAIN_DELIMITERS.test(value);
}

function decodePunycodeDigit(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x16;
  if (code >= 0x41 && code <= 0x5a) return code - 0x41;
  if (code >= 0x61 && code <= 0x7a) return code - 0x61;
  return -1;
}

function adaptPunycodeBias(delta: number, numPoints: number, firstTime: boolean): number {
  delta = firstTime ? Math.floor(delta / 700) : delta >> 1;
  delta += Math.floor(delta / numPoints);
  let k = 0;
  while (delta > 455) {
    delta = Math.floor(delta / 35);
    k += 36;
  }
  return k + Math.floor((36 * delta) / (delta + 38));
}

/** Decodes an RFC 3492 A-label body, returning null when it is malformed. */
function decodePunycode(input: string): string | null {
  if (input.length === 0) return null;
  const output: number[] = [];
  const delimiter = input.lastIndexOf('-');
  const hasDelimiter = delimiter > 0;
  const basicEnd = hasDelimiter ? delimiter : 0;
  for (let i = 0; i < basicEnd; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0x80) return null;
    output.push(code);
  }
  let n = 128;
  let bias = 72;
  let i = 0;
  for (let position = hasDelimiter ? delimiter + 1 : 0; position < input.length;) {
    const oldI = i;
    let w = 1;
    for (let k = 36; ; k += 36) {
      if (position >= input.length) return null;
      const digit = decodePunycodeDigit(input.charCodeAt(position));
      position += 1;
      if (digit < 0 || digit > Math.floor((0x7fffffff - i) / w)) return null;
      i += digit * w;
      const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
      if (digit < t) break;
      if (w > Math.floor(0x7fffffff / (36 - t))) return null;
      w *= 36 - t;
    }
    const outLength = output.length + 1;
    bias = adaptPunycodeBias(i - oldI, outLength, oldI === 0);
    const quotient = Math.floor(i / outLength);
    if (quotient > 0x10ffff - n) return null;
    n += quotient;
    i %= outLength;
    if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return null;
    output.splice(i, 0, n);
    i += 1;
  }
  let result = '';
  for (const codePoint of output) {
    if (codePoint > 0x10ffff) return null;
    result += String.fromCodePoint(codePoint);
  }
  return result;
}

function decodePunycodeLabel(label: string): string | null {
  if (!label.startsWith('xn--')) return label;
  const decoded = decodePunycode(label.slice(4));
  if (decoded === null) return null;
  let hasNonAscii = false;
  for (const char of decoded) {
    const codePoint = char.codePointAt(0);
    if (codePoint === undefined) continue;
    if (codePoint >= 0x80) hasNonAscii = true;
    if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) return null;
  }
  return hasNonAscii ? decoded : null;
}

function decodeDomainLabels(domain: string): string | null {
  if (!domain.includes('xn--')) return null;
  let changed = false;
  const labels = domain.split('.').map(label => {
    if (!label.startsWith('xn--')) return label;
    const decoded = decodePunycodeLabel(label);
    if (decoded === null) return label;
    changed = true;
    return decoded;
  });
  return changed ? labels.join('.') : null;
}

/**
 * Canonicalizes an email domain to its lowercase ASCII Punycode (A-label) form, matching the
 * WHATWG `new URL` UTS #46 conversion used for SSO domains. Pure ASCII domains without `xn--`
 * skip URL parsing so numeric hosts are never rewritten to IPv4 literals. Whitespace, URL
 * delimiters, C0 control characters, parse failures, and non-dotted-quad inputs rewritten to
 * IPv4 literals are returned lowercased unchanged, preserving surrounding whitespace for callers
 * that rely on it.
 */
export function canonicalizeEmailDomain(domain: string): string {
  const lowered = domain.toLowerCase();
  if (isAscii(lowered) && !lowered.includes('xn--')) return lowered;
  if (hasDomainDelimiter(lowered)) return lowered;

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
 * The lowercase domain spellings that identify the same domain for lookup: the input's lowered
 * form, its canonical Punycode form, and the Unicode form when the canonical form is Punycode.
 * Existing stored rows may still carry any of these forms.
 */
export function emailDomainVariants(domain: string): string[] {
  const lowered = domain.toLowerCase();
  const canonical = canonicalizeEmailDomain(lowered);
  const variants = new Set<string>([lowered, canonical]);
  const decodedCanonical = decodeDomainLabels(canonical);
  if (decodedCanonical !== null) variants.add(decodedCanonical);
  const decodedLowered = decodeDomainLabels(lowered);
  if (decodedLowered !== null) variants.add(decodedLowered);
  return [...variants];
}

/**
 * The raw address with each domain spelling from {@link emailDomainVariants}, preserving the
 * local part's spelling so legacy stored addresses still compare on their original form.
 */
export function emailAddressVariants(email: string): string[] {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at === -1) return [trimmed];
  const local = trimmed.slice(0, at);
  return emailDomainVariants(trimmed.slice(at + 1)).map(domain => `${local}@${domain}`);
}

/**
 * Every normalized spelling needed to match a stored normalized address, including the
 * lowercased raw domain used before IDN canonicalization, the current Punycode form, and the
 * Unicode form when converting the input's Punycode form.
 */
export function normalizedEmailVariants(email: string): string[] {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at === -1) return [trimmed];

  const rawLocal = trimmed.slice(0, at);
  const plusIndex = rawLocal.indexOf('+');
  const local = plusIndex > 0 ? rawLocal.slice(0, plusIndex) : rawLocal;
  const domains = emailDomainVariants(trimmed.slice(at + 1));
  const variants = new Set<string>();

  for (const domain of domains) {
    if (!isGmailEmailDomain(domain)) {
      variants.add(`${local}@${domain}`);
      continue;
    }
    const mailbox = local.replaceAll('.', '');
    variants.add(`${mailbox === '' ? local : mailbox}@gmail.com`);
  }

  return [...variants];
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
