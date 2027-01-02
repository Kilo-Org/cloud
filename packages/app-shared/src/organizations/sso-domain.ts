import * as z from 'zod';

// Each label: starts/ends with letter or digit, may contain hyphens in the middle.
// TLD must be 2+ chars. Supports unicode via \p{L} and \p{N}.
export const DOMAIN_REGEX =
  /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}][\p{L}\p{N}-]*[\p{L}\p{N}]$/u;

export const INVALID_DOMAIN_MESSAGE = 'Please enter a valid domain (e.g. acme.com)';

/**
 * Validates that a string looks like a valid domain.
 * Accepts ASCII, unicode (IDN), and punycode domains.
 */
export function isValidDomain(domain: string): boolean {
  if (domain.length > 253) return false;
  if (!DOMAIN_REGEX.test(domain)) return false;
  return domain.split('.').every(label => label.length <= 63);
}

const ASCII_SSO_DOMAIN = /^[a-z0-9.-]+$/;
// Unicode host labels may contain combining marks (e.g. Devanagari `.भारत`), which
// `DOMAIN_REGEX` rejects; IDNs are validated on their Punycode hostname after parsing.
const IDN_HOST =
  /^(?:[\p{L}\p{N}\p{M}](?:[\p{L}\p{N}\p{M}-]*[\p{L}\p{N}\p{M}])?\.)+[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M}-]*[\p{L}\p{N}\p{M}]$/u;
const NUMERIC_IPV4_LIKE = /^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){0,3}$/i;
const DOTTED_IPV4 = /^\d+(?:\.\d+){3}$/;

/** Whether the string contains any non-ASCII code point. */
export function hasNonAsciiCodePoint(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return true;
  }
  return false;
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
  // RFC 3492 only separates basic code points with a delimiter when at least one precedes it.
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

/**
 * Decodes one lowercase-or-mixed-case A-label (`xn--...`) to its Unicode label.
 * Returns null for malformed labels, including decodings without a non-ASCII
 * code point or with control characters.
 */
export function decodePunycodeLabel(label: string): string | null {
  const lowered = label.toLowerCase();
  if (!lowered.startsWith('xn--')) return null;
  const decoded = decodePunycode(lowered.slice(4));
  if (decoded === null) return null;
  // A real A-label encodes at least one non-ASCII code point and no controls.
  let hasNonAscii = false;
  for (const char of decoded) {
    const codePoint = char.codePointAt(0);
    if (codePoint === undefined) continue;
    if (codePoint >= 0x80) hasNonAscii = true;
    if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) return null;
  }
  return hasNonAscii ? decoded : null;
}

function isValidPunycodeLabel(label: string): boolean {
  return !label.startsWith('xn--') || decodePunycodeLabel(label) !== null;
}

const MAX_DOMAIN_SPELLING_COMBINATIONS = 256;

function fullwidthAsciiChar(char: string): string | null {
  const codePoint = char.codePointAt(0);
  if (codePoint === undefined) return null;
  if (codePoint < 0x21 || codePoint > 0x7e) return null;
  return String.fromCodePoint(codePoint + 0xfee0);
}

function fullwidthAsciiLabel(label: string): string | null {
  let result = '';
  let changed = false;
  for (const char of label) {
    const fullwidth = fullwidthAsciiChar(char);
    if (fullwidth === null) {
      result += char;
      continue;
    }
    changed = true;
    result += fullwidth;
  }
  return changed ? result : null;
}

/**
 * Every spelling a canonical lowercase domain can have in storage written
 * before canonicalization: the A-label form, decoded Unicode labels in NFC and
 * NFD (including mixed label spellings), and fullwidth compatibility forms of
 * all-ASCII domains. Used to match rows written by earlier releases.
 */
export function domainSpellingVariants(domain: string): string[] {
  const labels = domain.split('.');
  const labelVariants = labels.map(label => {
    const variants = new Set<string>([label]);
    if (label.startsWith('xn--')) {
      const unicode = decodePunycodeLabel(label);
      if (unicode !== null) {
        variants.add(unicode);
        variants.add(unicode.normalize('NFC'));
        variants.add(unicode.normalize('NFD'));
      }
    } else if (hasNonAsciiCodePoint(label)) {
      variants.add(label.normalize('NFC'));
      variants.add(label.normalize('NFD'));
    }
    return [...variants];
  });

  const spellings = new Set<string>();
  const append = (index: number, prefix: string) => {
    if (spellings.size >= MAX_DOMAIN_SPELLING_COMBINATIONS) return;
    if (index === labelVariants.length) {
      spellings.add(prefix);
      return;
    }
    for (const variant of labelVariants[index] ?? []) {
      append(index + 1, prefix === '' ? variant : `${prefix}.${variant}`);
    }
  };
  append(0, '');

  if (!hasNonAsciiCodePoint(domain) && !labels.some(label => label.startsWith('xn--'))) {
    for (let index = 0; index < labels.length; index += 1) {
      const fullwidth = fullwidthAsciiLabel(labels[index] ?? '');
      if (fullwidth === null) continue;
      spellings.add(
        labels.map((label, position) => (position === index ? fullwidth : label)).join('.')
      );
    }
    const allFullwidth = labels.map(label => fullwidthAsciiLabel(label) ?? label).join('.');
    if (allFullwidth !== domain) spellings.add(allFullwidth);
  }
  return [...spellings];
}

/**
 * Normalizes an SSO domain: trims, lowercases, and validates it, and canonicalizes
 * IDNs to their ASCII Punycode (A-label) form.
 * Returns the normalized domain, or null if it is not a valid domain.
 *
 * Unlike `normalizeCompanyDomain`, this does NOT accept URLs: an SSO domain is
 * a bare domain (e.g. "acme.com"), and "https://acme.com" is rejected.
 */
export function normalizeSsoDomain(domain: string): string | null {
  const lowered = domain.trim().toLowerCase().normalize('NFC');
  if (ASCII_SSO_DOMAIN.test(lowered) && !lowered.includes('xn--')) {
    if (NUMERIC_IPV4_LIKE.test(lowered)) return null;
    return isValidDomain(lowered) ? lowered : null;
  }
  if (lowered.length > 253 || !IDN_HOST.test(lowered)) return null;
  if (NUMERIC_IPV4_LIKE.test(lowered)) return null;

  let hostname: string;
  try {
    hostname = new URL(`https://${lowered}`).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!isValidDomain(hostname)) return null;
  if (!hostname.split('.').every(isValidPunycodeLabel)) return null;
  // Reject hosts that the URL parser coerced into a dotted IPv4 address.
  if (hostname !== lowered && DOTTED_IPV4.test(hostname)) return null;
  return hostname;
}

/**
 * Zod schema for an SSO domain: trimmed, lowercased and validated. Unlike
 * `CompanyDomainSchema`, it accepts bare domains only, never URLs.
 */
export const OrganizationSSODomainSchema = z.string().transform((input, ctx) => {
  const normalized = normalizeSsoDomain(input);
  if (normalized === null) {
    ctx.addIssue({ code: 'custom', message: INVALID_DOMAIN_MESSAGE });
    return z.NEVER;
  }
  return normalized;
});
