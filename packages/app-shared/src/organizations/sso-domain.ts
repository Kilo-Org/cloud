import * as z from 'zod';

// Each label: starts/ends with letter or digit, may contain hyphens in the middle.
// TLD must be 2+ chars. Supports unicode via \p{L} and \p{N}.
export const DOMAIN_REGEX =
  /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}][\p{L}\p{N}-]*[\p{L}\p{N}]$/u;

export const INVALID_DOMAIN_MESSAGE = 'Please enter a valid domain (e.g. acme.com)';

const DOMAIN_LABEL_MAX = 63;
const DOMAIN_TOTAL_MAX = 253;
const PUNYCODE_PREFIX = 'xn--';
const ASCII_HOSTNAME_REGEX = /^[a-z0-9.-]+$/;
const ASCII_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/** ASCII-only normalized domains whose PostgreSQL `lower()` matches JavaScript `toLowerCase()`. */
export const ASCII_SSO_DOMAIN = ASCII_HOSTNAME_REGEX;

/**
 * Whether a normalized domain is plain ASCII without a punycode label. Callers that match
 * stored rows must still consider legacy-format rows, because older releases stored
 * non-ASCII spellings that canonicalize to the same ASCII domain.
 */
export function isInlineSsoDomain(domain: string): boolean {
  return (
    ASCII_SSO_DOMAIN.test(domain) &&
    !domain.split('.').some(label => label.startsWith(PUNYCODE_PREFIX))
  );
}

const PUNYCODE_BASE = 36;
const PUNYCODE_T_MIN = 1;
const PUNYCODE_T_MAX = 26;
const PUNYCODE_SKEW = 38;
const PUNYCODE_DAMP = 700;
const PUNYCODE_INITIAL_BIAS = 72;
const PUNYCODE_INITIAL_N = 128;
const PUNYCODE_MAX_INT = 2147483647;

/**
 * Validates that a string looks like a valid domain.
 * Accepts ASCII, unicode (IDN), and punycode domains.
 */
export function isValidDomain(domain: string): boolean {
  if (domain.length > DOMAIN_TOTAL_MAX) return false;
  if (!DOMAIN_REGEX.test(domain)) return false;
  return domain.split('.').every(label => label.length <= DOMAIN_LABEL_MAX);
}

function adaptPunycodeBias(delta: number, numPoints: number, firstTime: boolean): number {
  delta = firstTime ? Math.floor(delta / PUNYCODE_DAMP) : delta >> 1;
  delta += Math.floor(delta / numPoints);
  let k = 0;
  while (delta > ((PUNYCODE_BASE - PUNYCODE_T_MIN) * PUNYCODE_T_MAX) >> 1) {
    delta = Math.floor(delta / (PUNYCODE_BASE - PUNYCODE_T_MIN));
    k += PUNYCODE_BASE;
  }
  return k + Math.floor(((PUNYCODE_BASE - PUNYCODE_T_MIN + 1) * delta) / (delta + PUNYCODE_SKEW));
}

function punycodeDigitToNumber(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 22;
  if (code >= 0x41 && code <= 0x5a) return code - 0x41;
  if (code >= 0x61 && code <= 0x7a) return code - 0x61;
  return PUNYCODE_BASE;
}

/** Decodes one Punycode label (without the `xn--` prefix), or null if malformed. */
function decodePunycodeLabel(input: string): string | null {
  const output: number[] = [];
  let basic = input.lastIndexOf('-');
  if (basic < 0) basic = 0;
  for (let j = 0; j < basic; j++) {
    const code = input.charCodeAt(j);
    if (code >= 0x80) return null;
    output.push(code);
  }

  let n = PUNYCODE_INITIAL_N;
  let bias = PUNYCODE_INITIAL_BIAS;
  let i = 0;
  for (let index = basic > 0 ? basic + 1 : 0; index < input.length;) {
    const oldi = i;
    let w = 1;
    for (let k = PUNYCODE_BASE; ; k += PUNYCODE_BASE) {
      if (index >= input.length) return null;
      const digit = punycodeDigitToNumber(input.charCodeAt(index++));
      if (digit >= PUNYCODE_BASE) return null;
      if (digit > Math.floor((PUNYCODE_MAX_INT - i) / w)) return null;
      i += digit * w;
      const t = k <= bias ? PUNYCODE_T_MIN : k >= bias + PUNYCODE_T_MAX ? PUNYCODE_T_MAX : k - bias;
      if (digit < t) break;
      if (w > Math.floor(PUNYCODE_MAX_INT / (PUNYCODE_BASE - t))) return null;
      w *= PUNYCODE_BASE - t;
    }
    const out = output.length + 1;
    bias = adaptPunycodeBias(i - oldi, out, oldi === 0);
    if (Math.floor(i / out) > PUNYCODE_MAX_INT - n) return null;
    n += Math.floor(i / out);
    i %= out;
    if (n > 0x10ffff) return null;
    output.splice(i++, 0, n);
  }
  try {
    return String.fromCodePoint(...output);
  } catch {
    return null;
  }
}

const UNICODE_LABEL_REGEX = /^[\p{L}\p{N}\p{M}](?:[\p{L}\p{N}\p{M}-]*[\p{L}\p{N}\p{M}])?$/u;

function decodePunycodeLabelChecked(label: string): string | null {
  const decoded = decodePunycodeLabel(label.slice(PUNYCODE_PREFIX.length));
  if (decoded === null || decoded.length === 0) return null;
  // A valid A-label encodes at least one non-ASCII code point and decodes to a
  // label whose characters could form a DNS label.
  let hasNonAscii = false;
  for (let i = 0; i < decoded.length; i++) {
    if (decoded.charCodeAt(i) > 0x7f) {
      hasNonAscii = true;
      break;
    }
  }
  return hasNonAscii && UNICODE_LABEL_REGEX.test(decoded) ? decoded : null;
}

function fromAsciiDomain(domain: string): string | null {
  const labels: string[] = [];
  for (const label of domain.split('.')) {
    if (!label.startsWith(PUNYCODE_PREFIX)) {
      labels.push(label);
      continue;
    }
    const decoded = decodePunycodeLabelChecked(label);
    if (decoded === null) return null;
    labels.push(decoded);
  }
  return labels.join('.');
}

function parseUrlHostname(domain: string): string | null {
  try {
    const url = new URL(`http://${domain}`);
    if (
      url.hostname === '' ||
      url.username !== '' ||
      url.password !== '' ||
      url.port !== '' ||
      url.pathname !== '/' ||
      url.search !== '' ||
      url.hash !== ''
    ) {
      return null;
    }
    return url.hostname;
  } catch {
    return null;
  }
}

function isValidAsciiHostname(hostname: string): boolean {
  if (hostname.length > DOMAIN_TOTAL_MAX || !ASCII_HOSTNAME_REGEX.test(hostname)) return false;
  const labels = hostname.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (label.length === 0 || label.length > DOMAIN_LABEL_MAX) return false;
    if (!ASCII_LABEL_REGEX.test(label)) return false;
  }
  const tld = labels.at(-1);
  if (tld === undefined || tld.length < 2) return false;
  // Numeric final labels are IPv4 forms that the URL host parser coerces to addresses.
  if (/^[0-9]+$/.test(tld)) return false;
  return true;
}

function toAsciiDomain(domain: string): string | null {
  let hostname = parseUrlHostname(domain);
  if (hostname === null || !isValidAsciiHostname(hostname)) return null;

  const unicodeLabels: string[] = [];
  let hasPunycode = false;
  for (const label of hostname.split('.')) {
    if (!label.startsWith(PUNYCODE_PREFIX)) {
      unicodeLabels.push(label);
      continue;
    }
    const decoded = decodePunycodeLabelChecked(label);
    if (decoded === null) return null;
    hasPunycode = true;
    unicodeLabels.push(decoded);
  }

  if (hasPunycode) {
    // Re-encode the decoded labels through UTS #46 so every accepted A-label spelling
    // maps to the same canonical A-label (for example uppercase Unicode, decomposed
    // sequences, or compatibility characters that fold to ASCII). Distinct A-labels
    // such as the Greek final-sigma and normal-sigma spellings stay distinct.
    const canonical = parseUrlHostname(unicodeLabels.join('.'));
    if (canonical === null || !isValidAsciiHostname(canonical)) return null;
    hostname = canonical;
    for (const label of hostname.split('.')) {
      if (label.startsWith(PUNYCODE_PREFIX) && decodePunycodeLabelChecked(label) === null) {
        return null;
      }
    }
  }

  return hostname;
}

/**
 * The stored `organization_sso_domains.domain` values that can represent the same
 * SSO domain as `domain`: the canonical lowercase ASCII Punycode form plus legacy
 * lowercase Unicode forms written by earlier releases. Empty when `domain` is invalid.
 */
export function ssoDomainStoredForms(domain: string): string[] {
  const canonical = normalizeSsoDomain(domain);
  if (canonical === null) return [];
  const forms = new Set<string>([canonical]);
  const addIfEquivalent = (candidate: string) => {
    if (isValidDomain(candidate) && normalizeSsoDomain(candidate) === canonical) {
      forms.add(candidate);
    }
  };
  // What the previous normalization (`trim().toLowerCase()`) would have stored for
  // this input, plus the Unicode spelling decoded from the canonical A-label. The
  // uppercase round trip recovers context-sensitive lowercase forms that the old
  // normalization wrote and that still canonicalize to the same A-label.
  addIfEquivalent(domain.trim().toLowerCase());
  const decoded = fromAsciiDomain(canonical);
  if (decoded !== null) {
    addIfEquivalent(decoded);
    addIfEquivalent(decoded.toLowerCase());
    addIfEquivalent(decoded.toUpperCase().toLowerCase());
  }
  return [...forms];
}

/**
 * Normalizes an SSO domain: trims, lowercases, validates it, and canonicalizes unicode
 * IDNs to lowercase ASCII Punycode (A-label) form.
 * Returns the normalized domain, or null if it is not a valid domain.
 *
 * Unlike `normalizeCompanyDomain`, this does NOT accept URLs: an SSO domain is
 * a bare domain (e.g. "acme.com"), and "https://acme.com" is rejected.
 */
export function normalizeSsoDomain(domain: string): string | null {
  const normalized = domain.trim().normalize('NFC').toLowerCase().normalize('NFC');
  if (!isValidDomain(normalized)) return null;
  return toAsciiDomain(normalized);
}

/**
 * Zod schema for an SSO domain: trimmed, validated and canonicalized to
 * lowercase ASCII Punycode. Unlike `CompanyDomainSchema`, it accepts bare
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
