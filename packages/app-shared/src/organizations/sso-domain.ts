import * as z from 'zod';

// Each label: starts/ends with letter or digit, may contain hyphens in the middle.
// TLD must be 2+ chars. Supports unicode via \p{L} and \p{N}.
export const DOMAIN_REGEX =
  /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}][\p{L}\p{N}-]*[\p{L}\p{N}]$/u;

export const INVALID_DOMAIN_MESSAGE = 'Please enter a valid domain (e.g. acme.com)';

const PUNYCODE_LABEL_PREFIX = 'xn--';
const PUNYCODE_BASE = 36;
const PUNYCODE_TMIN = 1;
const PUNYCODE_TMAX = 26;
const PUNYCODE_SKEW = 38;
const PUNYCODE_DAMP = 700;
const PUNYCODE_INITIAL_BIAS = 72;
const PUNYCODE_INITIAL_N = 128;

/**
 * Validates that a string looks like a valid domain.
 * Accepts ASCII, unicode (IDN), and punycode domains.
 */
export function isValidDomain(domain: string): boolean {
  if (domain.length > 253) return false;
  if (!DOMAIN_REGEX.test(domain)) return false;
  return domain.split('.').every(label => label.length <= 63);
}

/** Whether a domain has an `xn--` (Punycode A-label) label. */
export function hasPunycodeLabel(domain: string): boolean {
  return /(?:^|\.)xn--/i.test(domain);
}

function decodePunycodeDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 22;
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 97;
  return -1;
}

function adaptPunycodeBias(delta: number, points: number, first: boolean): number {
  delta = first ? Math.floor(delta / PUNYCODE_DAMP) : Math.floor(delta / 2);
  delta += Math.floor(delta / points);
  let k = 0;
  while (delta > ((PUNYCODE_BASE - PUNYCODE_TMIN) * PUNYCODE_TMAX) / 2) {
    delta = Math.floor(delta / (PUNYCODE_BASE - PUNYCODE_TMIN));
    k += PUNYCODE_BASE;
  }
  return k + Math.floor(((PUNYCODE_BASE - PUNYCODE_TMIN + 1) * delta) / (delta + PUNYCODE_SKEW));
}

function decodePunycodeLabel(label: string): string | null {
  if (!label.startsWith(PUNYCODE_LABEL_PREFIX)) return label;
  const encoded = label.slice(PUNYCODE_LABEL_PREFIX.length);
  if (encoded.length === 0) return null;

  const output: number[] = [];
  const delimiter = encoded.lastIndexOf('-');
  let index = 0;
  if (delimiter !== -1) {
    for (let i = 0; i < delimiter; i++) {
      const code = encoded.charCodeAt(i);
      if (code >= 0x80) return null;
      output.push(code);
    }
    index = delimiter + 1;
  }

  let n = PUNYCODE_INITIAL_N;
  let i = 0;
  let bias = PUNYCODE_INITIAL_BIAS;
  while (index < encoded.length) {
    const previousI = i;
    let weight = 1;
    for (let k = PUNYCODE_BASE; ; k += PUNYCODE_BASE) {
      if (index >= encoded.length) return null;
      const digit = decodePunycodeDigit(encoded.charCodeAt(index));
      index += 1;
      if (digit < 0) return null;
      if (digit > Math.floor((Number.MAX_SAFE_INTEGER - i) / weight)) return null;
      i += digit * weight;
      const threshold =
        k <= bias ? PUNYCODE_TMIN : k >= bias + PUNYCODE_TMAX ? PUNYCODE_TMAX : k - bias;
      if (digit < threshold) break;
      if (weight > Math.floor(Number.MAX_SAFE_INTEGER / (PUNYCODE_BASE - threshold))) {
        return null;
      }
      weight *= PUNYCODE_BASE - threshold;
    }
    const points = output.length + 1;
    bias = adaptPunycodeBias(i - previousI, points, previousI === 0);
    const increment = Math.floor(i / points);
    if (increment > 0x10ffff - n) return null;
    n += increment;
    i %= points;
    if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return null;
    output.splice(i, 0, n);
    i += 1;
  }

  return String.fromCodePoint(...output);
}

function decodeAsciiDomainToUnicode(domain: string): string | null {
  let changed = false;
  const decoded: string[] = [];
  for (const label of domain.split('.')) {
    const value = decodePunycodeLabel(label);
    if (value === null) return null;
    if (value !== label) changed = true;
    decoded.push(value);
  }
  return changed ? decoded.join('.') : null;
}

function fullwidthAscii(domain: string): string {
  let result = '';
  for (const char of domain) {
    const code = char.charCodeAt(0);
    const isAsciiAlphanumeric =
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a);
    result += isAsciiAlphanumeric ? String.fromCharCode(code + 0xfee0) : char;
  }
  return result;
}

function toAsciiDomain(trimmed: string): string | null {
  let ascii: string;
  try {
    // WHATWG URL's hostname is the platform-agnostic IDNA ToASCII conversion.
    ascii = new URL(`http://${trimmed}`).hostname;
  } catch {
    return null;
  }

  // Reject IPv4 literals, including shorthand/hex forms that URL expands.
  if (ascii.split('.').every(label => /^\d+$/.test(label))) return null;

  // Reject A-labels that are not valid IDNA: their decoded U-label must map back
  // to the same canonical A-label.
  if (hasPunycodeLabel(ascii)) {
    const decoded = decodeAsciiDomainToUnicode(ascii);
    if (decoded === null) return null;
    try {
      if (new URL(`http://${decoded}`).hostname !== ascii) return null;
    } catch {
      return null;
    }
  }

  // The canonical ASCII form may exceed the label or domain length bounds.
  return isValidDomain(ascii) ? ascii : null;
}

/**
 * Normalizes an SSO domain: trims, lowercases, validates it, and canonicalizes
 * internationalized domain names (IDNs) to their ASCII Punycode (A-label) form.
 * Returns the normalized domain, or null if it is not a valid domain.
 *
 * Unlike `normalizeCompanyDomain`, this does NOT accept URLs: an SSO domain is
 * a bare domain (e.g. "acme.com"), and "https://acme.com" is rejected.
 */
export function normalizeSsoDomain(domain: string): string | null {
  const trimmed = domain.trim();
  // Check the composed shape so decomposed labels pass; URL's UTS46 mapping
  // composes and case-maps the trimmed input itself.
  if (!isValidDomain(trimmed.normalize('NFC'))) return null;
  return toAsciiDomain(trimmed);
}

/**
 * Whether `alias` differs from `base` only by spelling a non-final Greek sigma
 * as a final sigma. JavaScript lowercasing applies the Unicode Final_Sigma
 * rule, while UTS46/IDNA2008 keeps the two spellings as distinct domains, so
 * this is the one legacy alias whose WHATWG A-label may differ from `base`.
 */
function isGreekFinalSigmaVariant(base: string, alias: string): boolean {
  if (base.length !== alias.length) return false;
  let differs = false;
  for (let i = 0; i < base.length; i++) {
    if (base[i] === alias[i]) continue;
    if (base[i] === 'σ' && alias[i] === 'ς') {
      differs = true;
      continue;
    }
    return false;
  }
  return differs;
}

function greekFinalSigmaAlias(form: string): string | null {
  const lower = form.toLowerCase();
  const upperLower = form.toUpperCase().toLowerCase();
  if (upperLower === lower) return null;
  return isGreekFinalSigmaVariant(lower, upperLower) ? upperLower : null;
}

/**
 * Stored rows written before IDNA canonicalization may hold the lowercase
 * Unicode (U-label) form. Readers query these aliases beside the canonical
 * A-label so existing rows keep matching; new writes use the canonical form.
 */
export function ssoDomainLookupCandidates(domain: string): string[] {
  const canonical = normalizeSsoDomain(domain);
  if (canonical === null) return [];

  const candidates = new Set<string>([canonical]);
  const addAlias = (alias: string, base: string) => {
    if (candidates.has(alias)) return;
    const ascii = toAsciiDomain(alias);
    if (ascii === null) return;
    // Only aliases that canonicalize to the same A-label, plus the Greek
    // final-sigma spelling JavaScript lowercasing produced, are equivalent.
    if (ascii === canonical || isGreekFinalSigmaVariant(base, alias)) {
      candidates.add(alias);
    }
  };

  const unicode = decodeAsciiDomainToUnicode(canonical);
  const unicodeForms = new Set<string>();
  if (unicode !== null) {
    unicodeForms.add(unicode.normalize('NFC'));
    unicodeForms.add(unicode.normalize('NFD'));
  }

  const legacyInput = domain.trim().toLowerCase();
  if (legacyInput !== canonical && isValidDomain(legacyInput)) {
    addAlias(legacyInput, unicode?.normalize('NFC') ?? canonical);
  }

  const forms = new Set<string>([canonical, ...unicodeForms]);
  for (const form of forms) {
    const variants = new Set<string>([form, form.toLowerCase()]);
    const finalSigma = greekFinalSigmaAlias(form);
    if (finalSigma !== null) variants.add(finalSigma);
    for (const variant of variants) {
      addAlias(variant, form);
      addAlias(fullwidthAscii(variant), variant === finalSigma ? fullwidthAscii(form) : form);
    }
  }

  return [...candidates];
}

/**
 * The canonical SSO domain of an email address, taken from the raw address
 * before any lowercasing. Returns null when the address carries no domain or
 * the domain does not validate.
 */
export function normalizeSsoEmailDomain(email: string | null | undefined): string | null {
  if (!email) return null;
  const atIndex = email.lastIndexOf('@');
  if (atIndex < 0) return null;
  return normalizeSsoDomain(email.slice(atIndex + 1));
}

/**
 * Whether `stored` matches precomputed lookup candidates or the compatibility
 * predicate, mirroring the SQL lookup predicates.
 */
export function ssoDomainStoredMatchesCandidates(
  candidates: readonly string[],
  stored: string
): boolean {
  if (candidates.length === 0) return false;
  if (candidates.includes(stored)) return true;

  const lower = stored.toLowerCase();
  return stored === lower && candidates.includes(stored.normalize('NFKC').toLowerCase());
}

/**
 * Whether `stored` matches the lookup candidates or compatibility predicate of
 * a valid domain, mirroring the SQL lookup predicates.
 */
export function ssoDomainLookupMatches(domain: string, stored: string): boolean {
  return ssoDomainStoredMatchesCandidates(ssoDomainLookupCandidates(domain), stored);
}

/**
 * Whether `stored` names the same SSO domain as `input`, including legacy
 * lowercased U-label, compatibility, and decomposed stored forms.
 */
export function ssoDomainMatches(input: string, stored: string): boolean {
  const canonical = normalizeSsoDomain(input);
  if (canonical === null) return stored === input.trim().toLowerCase();
  if (canonical === stored) return true;
  if (ssoDomainLookupMatches(input, stored)) return true;

  const storedCanonical = normalizeSsoDomain(stored);
  return storedCanonical !== null && ssoDomainLookupMatches(storedCanonical, input);
}

/**
 * Zod schema for an SSO domain: trimmed, validated and canonicalized to its
 * ASCII A-label form. Unlike `CompanyDomainSchema`, it accepts bare domains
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
