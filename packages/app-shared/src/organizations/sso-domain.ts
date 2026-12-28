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
const MAX_DOMAIN_LENGTH = 253;
const MAX_CANONICAL_DOMAIN_INPUT_LENGTH = 1024;
const UNICODE_DOT_SEPARATOR = /[.。．｡]/;
const WHITESPACE_REGEX = /\s/;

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

function isValidPunycodeLabel(label: string): boolean {
  if (!label.startsWith('xn--')) return true;
  const decoded = decodePunycode(label.slice(4));
  if (decoded === null) return false;
  // A real A-label encodes at least one non-ASCII code point and no controls.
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

/**
 * Canonicalizes a domain to its lowercase ASCII Punycode (A-label) form via WHATWG URL
 * (UTS #46). Plain ASCII domains without Punycode labels take a fast path. Inputs that
 * carry URL delimiters, whitespace, invalid Punycode labels, or exceed the length limit
 * are returned lowercased and otherwise unchanged so distinct malformed strings never
 * collide.
 */
export function canonicalizeEmailDomain(domain: string): string {
  const lowered = domain.toLowerCase();
  if (lowered.length > MAX_CANONICAL_DOMAIN_INPUT_LENGTH) return lowered;
  if (ASCII_SSO_DOMAIN.test(lowered) && !lowered.includes('xn--')) return lowered;
  if (
    WHITESPACE_REGEX.test(lowered) ||
    hasUnsupportedAsciiDomainCharacter(lowered) ||
    !lowered.split(UNICODE_DOT_SEPARATOR).every(isValidPunycodeLabel)
  ) {
    return lowered;
  }

  try {
    const hostname = new URL(`https://${lowered}`).hostname.toLowerCase();
    return ASCII_SSO_DOMAIN.test(hostname) ? hostname : lowered;
  } catch {
    return lowered;
  }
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
  const lowered = domain.trim().toLowerCase();
  if (lowered.length > MAX_DOMAIN_LENGTH) return null;
  const canonical = canonicalizeEmailDomain(lowered);
  if (!ASCII_SSO_DOMAIN.test(canonical)) return null;
  if (!isValidDomain(canonical)) return null;
  if (!canonical.split('.').every(isValidPunycodeLabel)) return null;
  return canonical;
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
