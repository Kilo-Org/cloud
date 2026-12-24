import * as z from 'zod';

// Each label: starts/ends with letter or digit, may contain hyphens in the middle.
// TLD must be 2+ chars. Supports unicode via \p{L} and \p{N}.
export const DOMAIN_REGEX =
  /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}][\p{L}\p{N}-]*[\p{L}\p{N}]$/u;

export const INVALID_DOMAIN_MESSAGE = 'Please enter a valid domain (e.g. acme.com)';

// Canonical ASCII SSO domain: same bounds as the UTS SsoDomainSchema, plus the
// 253-character total limit.
const CANONICAL_SSO_DOMAIN_REGEX =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$/;

// Characters that can appear in a bare (possibly Unicode) domain before IDNA
// conversion: letters, marks, numbers, hyphen, and the IDNA label separators
// (full stop, ideographic full stop, fullwidth full stop, halfwidth ideographic
// full stop). Anything else (URLs, paths, ports, userinfo, percent-encoding,
// whitespace, controls) is rejected before conversion.
const RAW_SSO_DOMAIN_CHARACTERS = /^[\p{L}\p{M}\p{N}.\-\u3002\uFF0E\uFF61]+$/u;

/**
 * Validates that a string looks like a valid domain.
 * Accepts ASCII, unicode (IDN), and punycode domains.
 */
export function isValidDomain(domain: string): boolean {
  if (domain.length > 253) return false;
  if (!DOMAIN_REGEX.test(domain)) return false;
  return domain.split('.').every(label => label.length <= 63);
}

/**
 * Normalizes an SSO domain to its lowercase ASCII Punycode A-label, trimming
 * surrounding whitespace and validating it. Returns the normalized domain, or
 * null if it is not a valid bare domain.
 *
 * Unlike `normalizeCompanyDomain`, this does NOT accept URLs: an SSO domain is
 * a bare domain (e.g. "acme.com"), and "https://acme.com" is rejected. Every
 * equivalent spelling of an internationalized domain (U-label, case variants,
 * NFD-decomposed Unicode, IDNA separators, Punycode A-label) normalizes to the
 * same A-label so uniqueness, locking, and authority lookup all agree.
 */
export function normalizeSsoDomain(domain: string): string | null {
  if (/[\p{Cc}]/u.test(domain)) return null;
  const trimmed = domain.trim();
  if (trimmed.length === 0) return null;
  if (/\s/.test(trimmed)) return null;
  if (!RAW_SSO_DOMAIN_CHARACTERS.test(trimmed)) return null;
  // Reject a trailing label separator (including after IDNA mapping); a bare
  // domain never ends with a dot.
  if (/[.\u3002\uFF0E\uFF61]$/.test(trimmed)) return null;

  let hostname: string;
  try {
    hostname = new URL(`http://${trimmed}`).hostname;
  } catch {
    return null;
  }

  const normalized = hostname.toLowerCase();
  if (normalized.length > 253) return null;
  if (!CANONICAL_SSO_DOMAIN_REGEX.test(normalized)) return null;
  return normalized;
}

const PUNYCODE_BASE = 36;
const PUNYCODE_TMIN = 1;
const PUNYCODE_TMAX = 26;
const PUNYCODE_SKEW = 38;
const PUNYCODE_DAMP = 700;
const PUNYCODE_INITIAL_BIAS = 72;
const PUNYCODE_INITIAL_N = 128;
const PUNYCODE_MAX_INT = 0x7fffffff;

function decodePunycodeDigit(code: number): number | null {
  if (code >= 0x30 && code <= 0x39) return code - 22;
  if (code >= 0x41 && code <= 0x5a) return code - 65;
  if (code >= 0x61 && code <= 0x7a) return code - 97;
  return null;
}

function adaptPunycodeBias(delta: number, numPoints: number, firstTime: boolean): number {
  let adjusted = firstTime ? Math.floor(delta / PUNYCODE_DAMP) : Math.floor(delta / 2);
  adjusted += Math.floor(adjusted / numPoints);
  let k = 0;
  while (adjusted > Math.floor(((PUNYCODE_BASE - PUNYCODE_TMIN) * PUNYCODE_TMAX) / 2)) {
    adjusted = Math.floor(adjusted / (PUNYCODE_BASE - PUNYCODE_TMIN));
    k += PUNYCODE_BASE;
  }
  return (
    k + Math.floor(((PUNYCODE_BASE - PUNYCODE_TMIN + 1) * adjusted) / (adjusted + PUNYCODE_SKEW))
  );
}

function decodePunycodeLabel(label: string): string | null {
  const encoded = label.slice('xn--'.length);
  if (encoded.length === 0) return null;
  const output: number[] = [];
  let basic = encoded.lastIndexOf('-');
  if (basic < 0) basic = 0;
  for (let index = 0; index < basic; index += 1) {
    const code = encoded.charCodeAt(index);
    if (code >= 0x80) return null;
    output.push(code);
  }

  let index = basic > 0 ? basic + 1 : 0;
  let n = PUNYCODE_INITIAL_N;
  let i = 0;
  let bias = PUNYCODE_INITIAL_BIAS;
  while (index < encoded.length) {
    const oldi = i;
    let w = 1;
    for (let k = PUNYCODE_BASE; ; k += PUNYCODE_BASE) {
      if (index >= encoded.length) return null;
      const digit = decodePunycodeDigit(encoded.charCodeAt(index));
      index += 1;
      if (digit === null) return null;
      if (digit > Math.floor((PUNYCODE_MAX_INT - i) / w)) return null;
      i += digit * w;
      const t = k <= bias ? PUNYCODE_TMIN : k >= bias + PUNYCODE_TMAX ? PUNYCODE_TMAX : k - bias;
      if (digit < t) break;
      w *= PUNYCODE_BASE - t;
      if (w > PUNYCODE_MAX_INT) return null;
    }
    const out = output.length + 1;
    bias = adaptPunycodeBias(i - oldi, out, oldi === 0);
    if (Math.floor(i / out) > PUNYCODE_MAX_INT - n) return null;
    n += Math.floor(i / out);
    i %= out;
    if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return null;
    output.splice(i, 0, n);
    i += 1;
  }
  try {
    return String.fromCodePoint(...output);
  } catch {
    return null;
  }
}

function decodePunycodeDomain(domain: string): string | null {
  const labels: string[] = [];
  for (const label of domain.split('.')) {
    if (!label.startsWith('xn--')) {
      labels.push(label);
      continue;
    }
    const decoded = decodePunycodeLabel(label);
    if (decoded === null) return null;
    labels.push(decoded);
  }
  return labels.join('.');
}

/**
 * The pre-IDN normalization: trim, lowercase, and validate with the legacy
 * Unicode pattern. Used only to find stored rows written before canonical
 * Punycode normalization existed.
 */
function legacyNormalizeSsoDomain(domain: string): string | null {
  const normalized = domain.trim().toLowerCase();
  return isValidDomain(normalized) ? normalized : null;
}

/**
 * Every stored spelling that can represent `domain`: the canonical A-label,
 * the legacy lowercased input form, and the legacy lowercased U-label decoded
 * from the canonical A-label. Authority reads query and bucket all of them so
 * rows stored before Punycode canonicalization keep enforcing their domain.
 */
export function ssoDomainLookupSpellings(domain: string): string[] {
  const canonical = normalizeSsoDomain(domain);
  if (canonical === null) return [];
  const spellings = new Set<string>([canonical]);
  const legacy = legacyNormalizeSsoDomain(domain);
  if (legacy !== null) spellings.add(legacy);
  const decoded = decodePunycodeDomain(canonical);
  if (decoded !== null) {
    const legacyDecoded = legacyNormalizeSsoDomain(decoded);
    if (legacyDecoded !== null) spellings.add(legacyDecoded);
  }
  return [...spellings];
}

/** Canonical key for a stored domain, falling back to the stored value when invalid. */
export function canonicalStoredSsoDomainKey(domain: string): string {
  return normalizeSsoDomain(domain) ?? domain;
}

/**
 * Zod schema for an SSO domain: canonicalized to a lowercase ASCII Punycode
 * A-label and validated. Unlike `CompanyDomainSchema`, it accepts bare domains
 * only, never URLs.
 */
export const OrganizationSSODomainSchema = z.string().transform((input, ctx) => {
  const normalized = normalizeSsoDomain(input);
  if (normalized === null) {
    ctx.addIssue({ code: 'custom', message: INVALID_DOMAIN_MESSAGE });
    return z.NEVER;
  }
  return normalized;
});
