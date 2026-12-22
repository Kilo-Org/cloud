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

// IDNA label separators mapped to "." by UTS #46. Combining marks (\p{M}) are
// allowed inside labels so decomposed (NFD) Unicode input is accepted.
const BARE_SSO_DOMAIN_REGEX =
  /^(?:[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]*[\p{L}\p{M}\p{N}])?\.)+[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]*[\p{L}\p{M}\p{N}])?$/u;

// Canonical ASCII form: lowercase DNS labels, last label 2-63 letters or an
// `xn--` A-label. Length limits are checked separately as well.
const ASCII_SSO_DOMAIN_REGEX =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$/;

const IDNA_SEPARATORS = /[\u3002\uFF0E\uFF61]/g;

// One decoded U-label: letters, marks, and digits, optionally hyphenated inside.
const UNICODE_SSO_LABEL_REGEX = /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]*[\p{L}\p{M}\p{N}])?$/u;

/**
 * Decodes an `xn--` Punycode label (without the `xn--` prefix) into its
 * Unicode form, or returns null if it is not well-formed Punycode.
 */
function decodePunycodeLabel(label: string): string | null {
  const input = label.slice(4);
  if (!input) return null;

  let n = 0x80;
  let i = 0;
  let bias = 72;
  const output: number[] = [];
  let pos = 0;

  const basicEnd = input.lastIndexOf('-');
  if (basicEnd !== -1) {
    for (let j = 0; j < basicEnd; j++) {
      const code = input.charCodeAt(j);
      if (code >= 0x80) return null;
      output.push(code);
    }
    pos = basicEnd + 1;
  }

  const adapt = (delta: number, numPoints: number, firstTime: boolean): number => {
    delta = firstTime ? Math.floor(delta / 700) : delta >> 1;
    delta += Math.floor(delta / numPoints);
    let k = 0;
    while (delta > 455) {
      delta = Math.floor(delta / 35);
      k += 36;
    }
    return k + Math.floor((36 * delta) / (delta + 38));
  };

  while (pos < input.length) {
    const oldi = i;
    let w = 1;
    for (let k = 36; ; k += 36) {
      if (pos >= input.length) return null;
      const code = input.charCodeAt(pos++);
      let digit: number;
      if (code >= 0x30 && code <= 0x39) digit = code - 0x30 + 26;
      else if (code >= 0x61 && code <= 0x7a) digit = code - 0x61;
      else if (code >= 0x41 && code <= 0x5a) digit = code - 0x41;
      else return null;
      if (digit > Math.floor((0x7fffffff - i) / w)) return null;
      i += digit * w;
      const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
      if (digit < t) break;
      if (w > Math.floor(0x7fffffff / (36 - t))) return null;
      w *= 36 - t;
    }
    const outputLength = output.length + 1;
    const newBias = adapt(i - oldi, outputLength, oldi === 0);
    if (Math.floor(i / outputLength) > 0x7fffffff - n) return null;
    n += Math.floor(i / outputLength);
    i %= outputLength;
    if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return null;
    output.splice(i, 0, n);
    i++;
    bias = newBias;
  }

  // A valid A-label encodes an internationalized label, never pure ASCII.
  if (!output.some(codePoint => codePoint > 0x7f)) return null;
  return String.fromCodePoint(...output);
}

function isValidAsciiLabel(label: string): boolean {
  if (label.length > 63) return false;
  if (!label.startsWith('xn--')) return true;
  const decoded = decodePunycodeLabel(label);
  if (decoded === null) return false;
  // The decoded U-label must follow the same character policy as a direct
  // Unicode input; WHATWG URL alone accepts symbols and emoji in hostnames.
  if (!UNICODE_SSO_LABEL_REGEX.test(decoded)) return false;
  // Round-trip through the WHATWG host parser to reject U-labels remapped or
  // disallowed by UTS #46 (for example embedded dots or controls).
  try {
    const url = new URL(`http://${decoded}`);
    if (
      url.username ||
      url.password ||
      url.port ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      url.hostname !== label
    ) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * Normalizes an SSO domain to its canonical lowercase ASCII A-label form via
 * WHATWG URL / UTS #46 host parsing, or returns null if it is not a valid bare
 * domain.
 *
 * Leading/trailing whitespace is trimmed. URLs, paths, credentials, ports,
 * query strings, fragments, percent-encoding, internal whitespace, control
 * characters, IP literals, malformed punycode, and domains whose A-label form
 * exceeds DNS length limits are rejected.
 *
 * Unlike `normalizeCompanyDomain`, this does NOT accept URLs: an SSO domain is
 * a bare domain (e.g. "acme.com"), and "https://acme.com" is rejected.
 */
export function normalizeSsoDomain(domain: string): string | null {
  // Case folding is delegated to the WHATWG URL host parser (UTS #46), which
  // differs from JavaScript lowercasing for context-sensitive characters such
  // as Greek final sigma and sharp S.
  const normalized = domain.trim().replace(IDNA_SEPARATORS, '.');
  if (!normalized || !BARE_SSO_DOMAIN_REGEX.test(normalized)) return null;

  let url: URL;
  try {
    url = new URL(`http://${normalized}`);
  } catch {
    return null;
  }
  if (url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash) {
    return null;
  }

  const hostname = url.hostname;
  if (hostname.length > 253 || !ASCII_SSO_DOMAIN_REGEX.test(hostname)) return null;

  const labels = hostname.split('.');
  if (!labels.every(isValidAsciiLabel)) return null;

  return hostname;
}

/**
 * The stored forms that may identify the same SSO domain as `domain`: the
 * canonical A-label, plus the legacy lowercase Unicode form that older code
 * persisted before A-label canonicalization, and the decoded display form for
 * lookups that start from an A-label.
 */
export function ssoDomainStoredLookupKeys(domain: string): string[] {
  const normalized = normalizeSsoDomain(domain);
  if (normalized === null) return [];

  const keys = new Set<string>([normalized]);
  const legacy = domain.trim().toLowerCase().replace(IDNA_SEPARATORS, '.');
  if (legacy && legacy !== normalized && BARE_SSO_DOMAIN_REGEX.test(legacy)) {
    keys.add(legacy);
  }
  const display = normalized
    .split('.')
    .map(label => (label.startsWith('xn--') ? (decodePunycodeLabel(label) ?? label) : label))
    .join('.');
  if (display !== normalized && BARE_SSO_DOMAIN_REGEX.test(display)) {
    keys.add(display);
  }
  return [...keys];
}

/**
 * Zod schema for an SSO domain: trimmed, canonicalized to lowercase ASCII
 * Punycode, and validated. Unlike `CompanyDomainSchema`, it accepts bare
 * domains only, never URLs.
 */
export const OrganizationSSODomainSchema = z.string().transform((input, ctx) => {
  const normalized = normalizeSsoDomain(input);
  if (normalized === null) {
    ctx.addIssue({ code: 'custom', message: INVALID_DOMAIN_MESSAGE });
    return z.NEVER;
  }
  return normalized;
});
