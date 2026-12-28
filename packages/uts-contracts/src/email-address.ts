/** Whether a domain is one of the Gmail mailbox domains whose local parts ignore dots. */
export function isGmailEmailDomain(domain: string | null | undefined): boolean {
  return domain === 'gmail.com' || domain === 'googlemail.com';
}

const SIMPLE_ASCII_DOMAIN = /^[a-z0-9.-]+$/;
// Whitespace, control characters, and URL syntax can be stripped or reinterpreted by the URL
// parser, so domains containing them are left untouched rather than rewritten.
const UNSAFE_URL_HOST_CHARACTER = /[\s/:?#@\\[\]%]/;

// Code points UTS-46 marks as ignored: the WHATWG URL host parser drops them before canonicalizing.
// Removing them before measuring a host keeps that host bound from discarding labels that would
// still canonicalize to a short DNS name.
const IDNA_IGNORED_CODE_POINT_RANGES: readonly (readonly [number, number])[] = [
  [0x00ad, 0x00ad],
  [0x034f, 0x034f],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x200b, 0x200b],
  [0x2060, 0x2064],
  [0x206a, 0x206f],
  [0x3164, 0x3164],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0x1bca0, 0x1bca3],
  [0x1d173, 0x1d17a],
  [0xe0000, 0xe01ef],
];

function hasNonAsciiCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    if (value.charCodeAt(index) > 0x7f) return true;
  }
  return false;
}

function isIdnaIgnoredCodePoint(codePoint: number): boolean {
  for (const [start, end] of IDNA_IGNORED_CODE_POINT_RANGES) {
    if (codePoint >= start && codePoint <= end) return true;
  }
  return false;
}

function hasUnsafeUrlHostCharacter(value: string): boolean {
  if (UNSAFE_URL_HOST_CHARACTER.test(value)) return true;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/** Removes the code points the WHATWG URL IDNA mapping drops from a host. */
export function stripIdnaIgnoredCodePoints(value: string): string {
  if (!hasNonAsciiCharacter(value)) return value;
  let result = '';
  let sliceStart = 0;
  for (let index = 0; index < value.length;) {
    const codePoint = value.codePointAt(index);
    if (codePoint === undefined) break;
    const width = codePoint > 0xffff ? 2 : 1;
    if (isIdnaIgnoredCodePoint(codePoint)) {
      result += value.slice(sliceStart, index);
      sliceStart = index + width;
    }
    index += width;
  }
  return sliceStart === 0 ? value : result + value.slice(sliceStart);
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

/** Decodes one RFC 3492 Punycode label body, returning null when it is malformed. */
function decodePunycode(input: string): string | null {
  if (input.length === 0) return null;
  const output: number[] = [];
  const delimiter = input.lastIndexOf('-');
  const hasDelimiter = delimiter > 0;
  const basicEnd = hasDelimiter ? delimiter : 0;
  for (let index = 0; index < basicEnd; index++) {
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
      const threshold = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
      if (digit < threshold) break;
      if (w > Math.floor(0x7fffffff / (36 - threshold))) return null;
      w *= 36 - threshold;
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
    result += String.fromCodePoint(codePoint);
  }
  return result;
}

function decodeEmailDomain(domain: string): string {
  let changed = false;
  const decoded = domain
    .split('.')
    .map(label => {
      if (!label.startsWith('xn--')) return label;
      const unicode = decodePunycode(label.slice(4));
      if (
        unicode === null ||
        hasUnsafeUrlHostCharacter(unicode) ||
        /[.\u3002\uff0e\uff61]/.test(unicode)
      ) {
        return label;
      }
      changed = true;
      return unicode;
    })
    .join('.');
  return changed ? decoded.toLowerCase() : domain;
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
 * The canonical A-label spelling of a domain plus the decoded U-label spelling when they differ.
 * Stored blacklist rows and normalized addresses written before domain canonicalization keep
 * those U-label spellings, so lookups match both forms.
 */
export function emailDomainSpellings(domain: string): string[] {
  const canonical = canonicalizeEmailDomain(domain);
  const decoded = decodeEmailDomain(canonical);
  return decoded === canonical ? [canonical] : [canonical, decoded];
}

function normalizeAddressParts(local: string, domain: string): string {
  const plusIndex = local.indexOf('+');
  const normalizedLocal = plusIndex > 0 ? local.slice(0, plusIndex) : local;
  if (!isGmailEmailDomain(domain)) return `${normalizedLocal}@${domain}`;
  const mailbox = normalizedLocal.replaceAll('.', '');
  return `${mailbox === '' ? normalizedLocal : mailbox}@gmail.com`;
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
  return normalizeAddressParts(
    trimmed.slice(0, at),
    canonicalizeEmailDomain(trimmed.slice(at + 1))
  );
}

/**
 * Every normalized spelling an address may be stored under: its canonical form plus any form
 * produced by the earlier domain-preserving normalization, for both the input spelling and its
 * Punycode/Unicode equivalent.
 */
export function normalizeEmailVariants(email: string): string[] {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at === -1) return [trimmed];
  const local = trimmed.slice(0, at);
  const rawDomain = trimmed.slice(at + 1);
  const domains = new Set([...emailDomainSpellings(rawDomain), rawDomain]);
  return [...new Set([...domains].map(domain => normalizeAddressParts(local, domain)))];
}

/**
 * Lowercased raw address spellings equivalent to the input, keeping the local part as given. Used
 * to compare stored raw addresses (`google_user_email`, provider emails) across IDN spellings.
 */
export function lowerEmailVariants(email: string): string[] {
  const lowered = email.trim().toLowerCase();
  const at = lowered.lastIndexOf('@');
  if (at === -1) return [lowered];
  const local = lowered.slice(0, at);
  const rawDomain = lowered.slice(at + 1);
  return [...new Set([...emailDomainSpellings(rawDomain), rawDomain])].map(
    domain => `${local}@${domain}`
  );
}
