/** Whether a domain is one of the Gmail mailbox domains whose local parts ignore dots. */
export function isGmailEmailDomain(domain: string | null | undefined): boolean {
  return domain === 'gmail.com' || domain === 'googlemail.com';
}

const ASCII_DOMAIN = /^[a-z0-9.-]+$/;
const MAX_CANONICAL_DOMAIN_INPUT_LENGTH = 1024;
const UNICODE_DOT_SEPARATOR = /[.。．｡]/;
const WHITESPACE_REGEX = /\s/;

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
  for (let index = 0; index < basicEnd; index += 1) {
    const code = input.charCodeAt(index);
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

function isValidPunycodeLabel(label: string): boolean {
  if (!label.startsWith('xn--')) return true;
  const decoded = decodePunycode(label.slice(4));
  if (decoded === null) return false;
  let hasNonAscii = false;
  for (const char of decoded) {
    const codePoint = char.codePointAt(0);
    if (codePoint === undefined) continue;
    if (codePoint >= 0x80) hasNonAscii = true;
    if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) return false;
  }
  return hasNonAscii;
}

function hasUnsupportedAsciiDomainCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0x80) continue;
    const isLowerLetter = code >= 0x61 && code <= 0x7a;
    const isDigit = code >= 0x30 && code <= 0x39;
    if (!isLowerLetter && !isDigit && code !== 0x2d && code !== 0x2e) return true;
  }
  return false;
}

function canonicalizeEmailDomain(domain: string): string {
  const lowered = domain.toLowerCase();
  if (lowered.length > MAX_CANONICAL_DOMAIN_INPUT_LENGTH) return lowered;
  if (ASCII_DOMAIN.test(lowered) && !lowered.includes('xn--')) return lowered;
  if (
    WHITESPACE_REGEX.test(lowered) ||
    hasUnsupportedAsciiDomainCharacter(lowered) ||
    !lowered.split(UNICODE_DOT_SEPARATOR).every(isValidPunycodeLabel)
  ) {
    return lowered;
  }

  try {
    const hostname = new URL(`https://${lowered}`).hostname.toLowerCase();
    return ASCII_DOMAIN.test(hostname) ? hostname : lowered;
  } catch {
    return lowered;
  }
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
