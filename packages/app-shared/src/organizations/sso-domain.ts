import * as z from 'zod';

// Each label: starts/ends with letter or digit, may contain hyphens in the middle.
// TLD must be 2+ chars. Supports unicode via \p{L} and \p{N}.
export const DOMAIN_REGEX =
  /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}][\p{L}\p{N}-]*[\p{L}\p{N}]$/u;

export const INVALID_DOMAIN_MESSAGE = 'Please enter a valid domain (e.g. acme.com)';

// Characters that may appear in a bare domain before IDNA canonicalization: letters,
// combining marks, numbers, hyphens and label separators. Everything else (schemes,
// paths, ports, userinfo, queries, fragments, backslashes, percent-encoding, whitespace
// and control characters) is rejected before URL parsing.
const BARE_DOMAIN_INPUT = /^[\p{L}\p{M}\p{N}.-]+$/u;

// Compatibility punctuation that UTS #46 maps before IDNA processing: the label
// separators all become `.` and the fullwidth hyphen-minus becomes `-`. Normalizing
// them up front keeps separator splitting and label validation aligned with URL parsing.
const SSO_DOMAIN_PUNCTUATION_MAP: ReadonlyMap<string, string> = new Map([
  ['\u3002', '.'],
  ['\uFF0E', '.'],
  ['\uFF61', '.'],
  ['\uFF0D', '-'],
]);

function normalizeSsoDomainPunctuation(domain: string): string {
  let normalized = '';
  for (const character of domain) {
    normalized += SSO_DOMAIN_PUNCTUATION_MAP.get(character) ?? character;
  }
  return normalized;
}

// A single bare domain label: starts with a letter or number, may contain combining marks
// and hyphens, and ends with a letter or number (optionally followed by combining marks so
// NFD-decomposed and combining-mark-final IDN labels are accepted). Applied to both input
// labels and decoded Punycode labels so U-label and A-label forms are validated symmetrically.
const BARE_DOMAIN_LABEL = /^[\p{L}\p{N}]\p{M}*(?:[\p{L}\p{M}\p{N}-]*[\p{L}\p{N}]\p{M}*)?$/u;

// The canonical lowercase ASCII SSO domain contract: every label 1-63 bytes, and the TLD
// either an ASCII TLD or a valid-shaped Punycode label.
const CANONICAL_SSO_DOMAIN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$/;

// Upper bound on the raw input before regex and URL parsing. The canonical A-label contract
// caps a valid domain at 253 ASCII characters; the extra room covers Unicode spellings that
// IDNA maps to that form while keeping parsing bounded for arbitrarily long input.
const MAX_SSO_DOMAIN_INPUT_LENGTH = 1024;

/**
 * SQL/JS character class for stored SSO domains carrying non-ASCII characters. Exact equality
 * covers canonical lowercase ASCII rows; a non-ASCII stored spelling is a legacy form that
 * must be matched by canonicalizing it rather than by enumerating possible variants.
 */
export const NON_CANONICAL_STORED_SSO_DOMAIN = '[^ -~]';

/**
 * Decodes a Punycode label (without the `xn--` prefix) per RFC 3492. Returns null when the
 * encoded text is malformed or overflows.
 */
function decodePunycodeLabel(input: string): string | null {
  const output: number[] = [];
  const basicEnd = input.lastIndexOf('-');
  let index = 0;
  if (basicEnd !== -1) {
    for (let j = 0; j < basicEnd; j++) {
      const code = input.charCodeAt(j);
      if (code >= 0x80) return null;
      output.push(code);
    }
    index = basicEnd + 1;
  }

  const base = 36;
  const tMin = 1;
  const tMax = 26;
  const skew = 38;
  const damp = 700;
  const adapt = (delta: number, numPoints: number, firstTime: boolean): number => {
    let value = firstTime ? Math.floor(delta / damp) : delta >> 1;
    value += Math.floor(value / numPoints);
    let k = 0;
    while (value > Math.floor(((base - tMin) * tMax) / 2)) {
      value = Math.floor(value / (base - tMin));
      k += base;
    }
    return k + Math.floor(((base - tMin + 1) * value) / (value + skew));
  };

  let n = 128;
  let i = 0;
  let bias = 72;
  while (index < input.length) {
    const oldI = i;
    let w = 1;
    for (let k = base; ; k += base) {
      if (index >= input.length) return null;
      const code = input.charCodeAt(index++);
      let digit: number;
      if (code >= 0x30 && code <= 0x39) digit = code - 0x30 + 26;
      else if (code >= 0x61 && code <= 0x7a) digit = code - 0x61;
      else return null;
      if (digit > Math.floor((0x7fffffff - i) / w)) return null;
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) break;
      if (w > Math.floor(0x7fffffff / (base - t))) return null;
      w *= base - t;
    }
    const outLen = output.length + 1;
    bias = adapt(i - oldI, outLen, oldI === 0);
    if (Math.floor(i / outLen) > 0x10ffff - n) return null;
    n += Math.floor(i / outLen);
    i %= outLen;
    if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return null;
    output.splice(i, 0, n);
    i++;
  }

  if (output.length === 0) return null;
  try {
    return String.fromCodePoint(...output);
  } catch {
    return null;
  }
}

/**
 * Whether an ASCII `xn--` label decodes, looks like a bare label and re-encodes to itself
 * under the platform's WHATWG URL IDNA processing. Rejects malformed, non-canonical,
 * ASCII-only and symbol/underscore/emoji A-labels whose U-label forms are not accepted.
 */
function isValidPunycodeLabel(label: string): boolean {
  if (!label.startsWith('xn--')) return true;
  const decoded = decodePunycodeLabel(label.slice(4));
  if (decoded === null) return false;
  if ([...decoded].every(char => (char.codePointAt(0) ?? 0) <= 0x7f)) return false;
  if (!BARE_DOMAIN_LABEL.test(decoded)) return false;
  let reencoded: string;
  try {
    reencoded = new URL(`https://${decoded}`).hostname;
  } catch {
    return false;
  }
  return reencoded === label;
}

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
 * Normalizes an SSO domain to its canonical lowercase ASCII Punycode (A-label) form.
 * Returns the normalized domain, or null if it is not a valid bare domain.
 *
 * Unicode U-labels (including mixed-case, NFD-decomposed and compatibility forms) and
 * their A-label forms normalize to the same canonical domain. Uses the platform-agnostic
 * WHATWG URL host parser so this stays usable in browsers, Workers and React Native.
 * Legacy Unicode stored claims remain matchable through `ssoDomainStoredForms` and
 * `matchesNormalizedSsoDomain`.
 *
 * Unlike `normalizeCompanyDomain`, this does NOT accept URLs: an SSO domain is
 * a bare domain (e.g. "acme.com"), and "https://acme.com" is rejected.
 */
export function normalizeSsoDomain(domain: string): string | null {
  if (domain.length > MAX_SSO_DOMAIN_INPUT_LENGTH) return null;
  const trimmed = domain.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SSO_DOMAIN_INPUT_LENGTH) return null;
  const normalizedPunctuation = normalizeSsoDomainPunctuation(trimmed);
  if (!BARE_DOMAIN_INPUT.test(normalizedPunctuation)) return null;
  const inputLabels = normalizedPunctuation.split('.');
  if (inputLabels.length < 2 || !inputLabels.every(label => BARE_DOMAIN_LABEL.test(label)))
    return null;

  let hostname: string;
  try {
    const url = new URL(`https://${normalizedPunctuation}`);
    // A bare domain must not populate any other URL component, even after parsing.
    if (
      url.username !== '' ||
      url.password !== '' ||
      url.port !== '' ||
      url.pathname !== '/' ||
      url.search !== '' ||
      url.hash !== ''
    )
      return null;
    hostname = url.hostname;
  } catch {
    return null;
  }

  if (hostname.length === 0 || hostname.length > 253) return null;
  if (!CANONICAL_SSO_DOMAIN.test(hostname)) return null;
  // Reject IP literals and shorthand, overlong labels and non-canonical Punycode labels.
  const labels = hostname.split('.');
  for (const [index, label] of labels.entries()) {
    if (label.length > 63 || !isValidPunycodeLabel(label)) return null;
    // Preserve the single-character TLD rejection for Unicode TLDs (e.g. "acme.ü").
    if (index === labels.length - 1 && label.startsWith('xn--')) {
      const decoded = decodePunycodeLabel(label.slice(4));
      if (decoded === null || [...decoded].length < 2) return null;
    }
  }
  return hostname;
}

/**
 * The stored forms that may represent a canonical SSO domain: the canonical A-label plus
 * lowercase Unicode U-label spellings that older versions persisted (including NFC/NFD
 * variants and JavaScript lowercase foldings of mixed-case labels). Used to match legacy
 * `organization_sso_domains` rows without requiring a data migration.
 */
export function ssoDomainStoredForms(domain: string): string[] {
  const normalized = normalizeSsoDomain(domain);
  if (normalized === null) return [];

  const labels = normalized.split('.');
  const decodedLabels = labels.map(label =>
    label.startsWith('xn--') ? decodePunycodeLabel(label.slice(4)) : null
  );
  if (!decodedLabels.some(decoded => decoded !== null)) return [normalized];

  const forms = new Set<string>([normalized]);
  const addVariants = (value: string): void => {
    // Legacy storage lowercased whatever the caller supplied. Reconstruct plausible
    // inputs whose canonical form is this domain, then lowercase them the way the old
    // writer did so contextual case mappings (such as the Greek final sigma) stay
    // reachable without admitting a different canonical domain.
    const inputs = new Set<string>([value, value.toUpperCase()]);
    const characters = [...value];
    for (const [index, character] of characters.entries()) {
      if (/^[A-Za-z]$/.test(character)) continue;
      const upper = character.toUpperCase();
      if (upper === character || [...upper].length !== 1) continue;
      inputs.add([...characters.slice(0, index), upper, ...characters.slice(index + 1)].join(''));
    }
    for (const input of inputs) {
      if (normalizeSsoDomain(input) !== normalized) continue;
      const lowered = input.toLowerCase();
      forms.add(lowered);
      forms.add(lowered.normalize('NFC'));
      forms.add(lowered.normalize('NFD'));
    }
  };

  // Whole-domain decoded form (all Punycode labels decoded), plus case/NFC/NFD variants.
  addVariants(labels.map((label, index) => decodedLabels[index] ?? label).join('.'));

  // Mixed legacy rows may decode only a subset of labels. Decode one Punycode label at a
  // time so the result stays linear in the number of labels rather than exponential.
  for (const [index, decoded] of decodedLabels.entries()) {
    if (decoded === null) continue;
    addVariants(labels.map((label, i) => (i === index ? decoded : label)).join('.'));
  }

  return [...forms];
}

/**
 * Whether a stored (possibly legacy Unicode) domain claim represents the canonical
 * normalized domain.
 */
export function matchesNormalizedSsoDomain(
  storedDomain: string,
  normalizedDomain: string
): boolean {
  const stored = storedDomain.trim();
  if (stored === normalizedDomain) return true;
  if (normalizeSsoDomain(stored) === normalizedDomain) return true;
  return ssoDomainStoredForms(normalizedDomain).includes(stored);
}

/**
 * Canonicalizes a domain for SSO comparisons, falling back to trimmed lowercase when the
 * value is not a valid bare domain. Keeps legacy invalid claims comparable by their old form.
 */
export function canonicalizeSsoDomain(domain: string): string {
  return normalizeSsoDomain(domain) ?? domain.trim().toLowerCase();
}

/**
 * Whether two domain spellings name the same SSO domain, including legacy stored forms.
 * Symmetric: either side may be the canonical A-label or a legacy stored spelling.
 */
export function ssoDomainsMatch(a: string, b: string): boolean {
  const normalizedB = normalizeSsoDomain(b);
  if (normalizedB !== null && matchesNormalizedSsoDomain(a, normalizedB)) return true;
  const normalizedA = normalizeSsoDomain(a);
  if (normalizedA !== null && matchesNormalizedSsoDomain(b, normalizedA)) return true;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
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
