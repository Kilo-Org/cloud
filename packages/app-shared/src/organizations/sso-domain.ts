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

const SSO_LABEL_SEPARATOR = /[.\u3002\uFF0E\uFF61]/u;
const TRAILING_SSO_LABEL_SEPARATOR = /[.\u3002\uFF0E\uFF61]$/u;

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
 * Lowercases each domain label independently. Lowercasing the whole string
 * lets characters after a label separator change the casing of a letter at
 * the end of an earlier label (Greek final sigma), which makes a domain's
 * casing depend on the rest of the address.
 */
export function lowercaseSsoDomainLabels(domain: string): string {
  return domain
    .split(SSO_LABEL_SEPARATOR)
    .map(label => label.toLowerCase())
    .join('.');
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
  if (TRAILING_SSO_LABEL_SEPARATOR.test(trimmed)) return null;

  // Lowercase each label before UTS #46 conversion so case variants share one
  // canonical A-label while valid Greek final-sigma spellings stay distinct
  // from medial sigma, matching IDNA2008 non-transitional processing.
  const lowered = lowercaseSsoDomainLabels(trimmed);
  let hostname: string;
  try {
    hostname = new URL(`http://${lowered}`).hostname;
  } catch {
    return null;
  }

  let normalized = hostname.toLowerCase();
  if (normalized.length > 253) return null;
  if (!CANONICAL_SSO_DOMAIN_REGEX.test(normalized)) return null;
  if (normalized.includes('xn--')) {
    const decoded = decodePunycodeDomain(normalized);
    if (decoded !== null) {
      try {
        const canonical = new URL(
          `http://${lowercaseSsoDomainLabels(decoded.normalize('NFD'))}`
        ).hostname.toLowerCase();
        if (canonical.length <= 253 && CANONICAL_SSO_DOMAIN_REGEX.test(canonical)) {
          normalized = canonical;
        }
      } catch {
        // Keep a syntactically valid A-label whose decoded form is not a
        // valid hostname (for example a syntax-only punycode label).
      }
    }
  }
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

function encodePunycodeDigit(digit: number): string {
  return digit < 26 ? String.fromCharCode(0x61 + digit) : String.fromCharCode(0x30 + digit - 26);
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

function encodePunycodeLabel(label: string): string | null {
  const codepoints: number[] = [];
  for (const character of label) {
    const codepoint = character.codePointAt(0);
    if (codepoint === undefined) return null;
    codepoints.push(codepoint);
  }
  if (codepoints.every(codepoint => codepoint < 0x80)) return label;

  const basic = codepoints.filter(codepoint => codepoint < 0x80);
  let output = basic.map(codepoint => String.fromCharCode(codepoint)).join('');
  if (basic.length > 0) output += '-';

  let handled = basic.length;
  let n = PUNYCODE_INITIAL_N;
  let delta = 0;
  let bias = PUNYCODE_INITIAL_BIAS;
  while (handled < codepoints.length) {
    let next = Number.MAX_SAFE_INTEGER;
    for (const codepoint of codepoints) {
      if (codepoint >= n && codepoint < next) next = codepoint;
    }
    if (next === Number.MAX_SAFE_INTEGER) return null;
    if (next - n > Math.floor((PUNYCODE_MAX_INT - delta) / (handled + 1))) return null;
    delta += (next - n) * (handled + 1);
    n = next;

    for (const codepoint of codepoints) {
      if (codepoint < n) {
        delta += 1;
        if (delta > PUNYCODE_MAX_INT) return null;
        continue;
      }
      if (codepoint !== n) continue;
      let q = delta;
      for (let k = PUNYCODE_BASE; ; k += PUNYCODE_BASE) {
        const t = k <= bias ? PUNYCODE_TMIN : k >= bias + PUNYCODE_TMAX ? PUNYCODE_TMAX : k - bias;
        if (q < t) break;
        output += encodePunycodeDigit(t + ((q - t) % (PUNYCODE_BASE - t)));
        q = Math.floor((q - t) / (PUNYCODE_BASE - t));
      }
      output += encodePunycodeDigit(q);
      bias = adaptPunycodeBias(delta, handled + 1, handled === basic.length);
      delta = 0;
      handled += 1;
    }
    delta += 1;
    n += 1;
  }

  const encoded = `xn--${output}`;
  return encoded.length <= 63 ? encoded : null;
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

function rawAsciiHostname(value: string): string | null {
  try {
    return new URL(`http://${value}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function addLegacySpellingForms(forms: Set<string>, value: string): void {
  const lowered = value.trim().toLowerCase();
  if (lowered.length === 0) return;
  for (const base of new Set([lowered, lowercaseSsoDomainLabels(lowered)])) {
    forms.add(base);
    const ascii = rawAsciiHostname(base);
    if (ascii !== null) forms.add(ascii);

    const decomposed = base.normalize('NFD');
    if (decomposed !== base) {
      forms.add(decomposed);
      const decomposedAscii = rawAsciiHostname(decomposed);
      if (decomposedAscii !== null) forms.add(decomposedAscii);
    }
    const composed = base.normalize('NFC');
    if (composed !== base) {
      forms.add(composed);
      const composedAscii = rawAsciiHostname(composed);
      if (composedAscii !== null) forms.add(composedAscii);
    }

    // The legacy whole-domain lowercasing mapped uppercase Greek sigma to
    // medial sigma in labels followed by a separator; keep those rows
    // reachable from the canonical final-sigma spelling.
    const labels = base.split('.');
    if (labels.length > 1 && labels.some(label => label.includes('\u03c2'))) {
      const medial = labels
        .map((label, index) =>
          index === labels.length - 1 ? label : label.replaceAll('\u03c2', '\u03c3')
        )
        .join('.');
      if (medial !== base) {
        forms.add(medial);
        const medialAscii = rawAsciiHostname(medial);
        if (medialAscii !== null) forms.add(medialAscii);
      }
    }
  }
}

/**
 * Adds A-label spellings that encode decomposed (NFD) labels. Before canonical
 * Punycode normalization a stored row could carry such an A-label, while the
 * canonical A-label encodes the composed labels.
 */
function addDecomposedALabelSpellings(forms: Set<string>, canonical: string): void {
  const labelChoices = canonical.split('.').map(label => {
    if (!label.startsWith('xn--')) return [label];
    const decoded = decodePunycodeLabel(label);
    if (decoded === null) return [label];
    const decomposed = decoded.normalize('NFD');
    if (decomposed === decoded) return [label];
    const alternative = encodePunycodeLabel(decomposed);
    return alternative !== null && alternative !== label ? [label, alternative] : [label];
  });
  const varyingLabels = labelChoices.filter(choices => choices.length > 1).length;
  if (varyingLabels === 0) return;
  if (varyingLabels > 8) {
    for (const [index, choices] of labelChoices.entries()) {
      if (choices.length < 2 || choices[1] === undefined) continue;
      const variant = [...labelChoices.map(choice => choice[0])];
      variant[index] = choices[1];
      forms.add(variant.join('.'));
    }
    return;
  }
  let combinations = [''];
  for (const choices of labelChoices) {
    const next: string[] = [];
    for (const prefix of combinations) {
      for (const choice of choices) {
        next.push(prefix.length === 0 ? choice : `${prefix}.${choice}`);
      }
    }
    combinations = next;
  }
  for (const combination of combinations) forms.add(combination);
}

/**
 * Every stored spelling that can represent `domain`: the canonical A-label,
 * the legacy lowercased input form, and the legacy lowercased U-label decoded
 * from the canonical A-label (including its composed/decomposed, legacy case
 * and Greek sigma variants, and decomposed A-label spellings). Authority
 * reads query and bucket all of them so rows stored before Punycode
 * canonicalization keep enforcing their domain.
 */
export function ssoDomainLookupSpellings(domain: string): string[] {
  const canonical = normalizeSsoDomain(domain);
  if (canonical === null) return [];
  const spellings = new Set<string>([canonical]);
  addLegacySpellingForms(spellings, domain);
  const legacy = legacyNormalizeSsoDomain(domain);
  if (legacy !== null) spellings.add(legacy);
  addDecomposedALabelSpellings(spellings, canonical);
  const decoded = decodePunycodeDomain(canonical);
  if (decoded !== null) {
    addLegacySpellingForms(spellings, decoded);
    const legacyDecoded = legacyNormalizeSsoDomain(decoded);
    if (legacyDecoded !== null) spellings.add(legacyDecoded);
  }
  return [...spellings];
}

/**
 * Text forms compared against the stored-domain match key used by authority
 * queries. Compatibility spellings (fullwidth letters, ligatures, ...) and
 * decomposed input are normalized to NFKC; non-ASCII stored rows are also
 * lowercased with Unicode rules, while purely ASCII stored rows keep their
 * case so the unique index can answer them directly.
 */
export function ssoDomainNormalizedMatchForms(domain: string): string[] {
  const forms = new Set<string>();
  for (const spelling of ssoDomainLookupSpellings(domain)) {
    const normalized = spelling.normalize('NFKC').toLowerCase();
    if (normalized.length > 0) forms.add(normalized);
  }
  return [...forms];
}

/** Query terms shared by the Web and Worker authority reads for one domain set. */
export type SsoDomainLookupTerms = {
  /** Exact stored spellings for equality lookups. */
  spellings: string[];
  /** Forms compared against the stored-domain match key expression. */
  normalizedForms: string[];
};

export function ssoDomainLookupTerms(domains: readonly string[]): SsoDomainLookupTerms {
  const spellings = new Set<string>();
  const normalizedForms = new Set<string>();
  for (const domain of domains) {
    const forms = ssoDomainLookupSpellings(domain);
    if (forms.length === 0) spellings.add(domain);
    for (const form of forms) spellings.add(form);
    for (const form of ssoDomainNormalizedMatchForms(domain)) {
      normalizedForms.add(form);
    }
  }
  return {
    spellings: [...spellings],
    normalizedForms: [...normalizedForms],
  };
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
