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
// Host labels may contain letters, numbers and combining marks, plus
// compatibility characters that map to ASCII label text (for example enclosed
// letters). URL syntax, controls, emoji and other symbols stay rejected before
// parsing so a URL or non-domain value can never be read as a hostname.
const DOMAIN_LABEL_CHAR = /^[\p{L}\p{N}\p{M}]$/u;
const ASCII_LABEL_TEXT = /^[a-z0-9-]+$/;
const NUMERIC_IPV4_LIKE = /^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){0,3}$/i;
const DOTTED_IPV4 = /^\d+(?:\.\d+){3}$/;

function allowedLabelMapping(char: string): string | null {
  if (DOMAIN_LABEL_CHAR.test(char)) return null;
  const mapped = char.normalize('NFKC').toLowerCase();
  return ASCII_LABEL_TEXT.test(mapped) ? mapped : null;
}

function isAllowedDomainLabelCharacter(char: string): boolean {
  return DOMAIN_LABEL_CHAR.test(char) || allowedLabelMapping(char) !== null;
}

function isAllowedDomainLabelEdge(char: string, edge: 'start' | 'end'): boolean {
  if (DOMAIN_LABEL_CHAR.test(char)) return true;
  const mapped = allowedLabelMapping(char);
  if (mapped === null) return false;
  const edgeChar = edge === 'start' ? mapped[0] : mapped[mapped.length - 1];
  return edgeChar !== undefined && edgeChar !== '-';
}

function domainLabelLength(label: string): number {
  let length = 0;
  for (const char of label) {
    length += allowedLabelMapping(char)?.length ?? 1;
  }
  return length;
}

function hasAllowedDomainCharacters(value: string): boolean {
  const labels = value.split('.');
  if (labels.some(label => label.length === 0)) return false;
  for (const label of labels) {
    const chars = [...label];
    const first = chars[0];
    const last = chars[chars.length - 1];
    if (first === undefined || last === undefined) return false;
    if (!isAllowedDomainLabelEdge(first, 'start') || !isAllowedDomainLabelEdge(last, 'end')) {
      return false;
    }
    if (!chars.every(isAllowedDomainLabelCharacter)) return false;
  }
  const lastLabel = labels[labels.length - 1];
  return lastLabel !== undefined && domainLabelLength(lastLabel) >= 2;
}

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

// Caps the cartesian product of per-label IDN spellings. Above this size, common
// spellings (all A-label, all Unicode NFC/NFD, and single-label substitutions)
// are emitted instead of truncating an arbitrary traversal prefix.
const MAX_DOMAIN_IDN_COMBINATIONS = 4096;

const COMPATIBILITY_TARGET = /^[a-z0-9-]+$/;

let compatibilityPreimages: Map<string, string[]> | undefined;

// Unicode ranges that contain compatibility characters whose NFKC form is one
// or more ASCII label characters. Restricting the scan to these blocks keeps
// the first-call cost small while still deriving every actual mapping from the
// same NFKC/URL canonicalization as `normalizeSsoDomain`.
const COMPATIBILITY_PREIMAGE_RANGES: readonly (readonly [number, number])[] = [
  [0x00aa, 0x02e3],
  [0x1d00, 0x33ff],
  [0xa7f1, 0xa7f4],
  [0xfb00, 0x107a5],
  [0x1ccd6, 0x1d7ff],
  [0x1f100, 0x1f1ff],
  [0x1fbf0, 0x1fbf9],
];

/**
 * Compatibility characters that UTS46/URL parsing maps directly to an ASCII
 * label before Punycode encoding, grouped by the ASCII text they map to.
 * Computed once from Unicode NFKC and the same URL canonicalization used by
 * `normalizeSsoDomain`, so legacy spellings such as fullwidth labels, partial
 * fullwidth characters, and ligatures (`ﬁ` -> `fi`) are all enumerated.
 */
function getCompatibilityPreimages(): Map<string, string[]> {
  if (compatibilityPreimages !== undefined) return compatibilityPreimages;
  const preimages = new Map<string, Set<string>>();
  for (const [start, end] of COMPATIBILITY_PREIMAGE_RANGES) {
    for (let codePoint = start; codePoint <= end; codePoint += 1) {
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue;
      const char = String.fromCodePoint(codePoint);
      const lowered = char.toLowerCase();
      const target = lowered.normalize('NFKC').toLowerCase();
      if (lowered === '' || target === lowered || !COMPATIBILITY_TARGET.test(target)) continue;
      let hostname: string | null = null;
      try {
        hostname = new URL(`https://${lowered}.test`).hostname.toLowerCase();
      } catch {
        continue;
      }
      if (hostname !== `${target}.test`) continue;
      const matches = preimages.get(target);
      if (matches) matches.add(lowered);
      else preimages.set(target, new Set([lowered]));
    }
  }
  compatibilityPreimages = new Map(
    [...preimages].map(([target, matches]) => [target, [...matches]])
  );
  return compatibilityPreimages;
}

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

function preferredUnicodeLabel(label: string): string {
  if (label.startsWith('xn--')) {
    const unicode = decodePunycodeLabel(label);
    if (unicode !== null) return unicode.normalize('NFC');
  }
  return hasNonAsciiCodePoint(label) ? label.normalize('NFC') : label;
}

// Upper bound on the pairwise fullwidth spellings emitted per domain. Partial
// fullwidth labels can appear in several positions at once; single-position
// substitutions already cover each position, and pairs cover common stored
// spellings without making the variant list grow quadratically for long names.
const MAX_DOMAIN_COMPATIBILITY_PAIR_VARIANTS = 128;

function compatibilityPairVariants(labels: readonly string[]): string[] {
  const chars = [...labels.join('.')];
  const positions: { index: number; fullwidth: string }[] = [];
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index] ?? '';
    // A fullwidth full stop is not accepted by the domain validator, so it
    // cannot be part of a stored spelling that canonicalizes to this domain.
    if (char === '.') continue;
    const fullwidth = fullwidthAsciiChar(char);
    if (fullwidth !== null) positions.push({ index, fullwidth });
  }
  const variants: string[] = [];
  for (let first = 0; first < positions.length; first += 1) {
    for (let second = first + 1; second < positions.length; second += 1) {
      const firstPosition = positions[first];
      const secondPosition = positions[second];
      if (firstPosition === undefined || secondPosition === undefined) continue;
      const variantChars = [...chars];
      variantChars[firstPosition.index] = firstPosition.fullwidth;
      variantChars[secondPosition.index] = secondPosition.fullwidth;
      variants.push(variantChars.join(''));
      if (variants.length >= MAX_DOMAIN_COMPATIBILITY_PAIR_VARIANTS) return variants;
    }
  }
  return variants;
}

function compatibilityLabelVariants(label: string): string[] {
  if (label.startsWith('xn--')) return [label];
  const variants = new Set<string>([label]);
  for (const [target, preimages] of getCompatibilityPreimages()) {
    for (
      let index = label.indexOf(target);
      index !== -1;
      index = label.indexOf(target, index + 1)
    ) {
      for (const preimage of preimages) {
        variants.add(label.slice(0, index) + preimage + label.slice(index + target.length));
      }
    }
  }
  const fullwidth = fullwidthAsciiLabel(label);
  if (fullwidth !== null) variants.add(fullwidth);
  return [...variants];
}

function coreLabelVariants(label: string): string[] {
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
}

/**
 * Spellings a canonical lowercase domain can have in storage written before
 * canonicalization: the A-label form, decoded Unicode labels in NFC and NFD
 * (including mixed label spellings), and UTS46 compatibility spellings such as
 * partial or whole-label fullwidth characters and ligatures, including mixed
 * IDN/compatibility labels. When per-label combinations exceed the bound, the
 * all-label spellings and single-label substitutions are emitted instead.
 * Used to match rows written by earlier releases.
 */
export function domainSpellingVariants(
  domain: string,
  options: { compatibility?: boolean } = {}
): string[] {
  const labels = domain.split('.');
  const labelVariants = labels.map(coreLabelVariants);
  const spellings = new Set<string>([domain]);

  let combinations = 1;
  for (const variants of labelVariants) {
    combinations *= variants.length;
    if (combinations > MAX_DOMAIN_IDN_COMBINATIONS) break;
  }
  if (combinations <= MAX_DOMAIN_IDN_COMBINATIONS) {
    let prefixes = [''];
    for (const variants of labelVariants) {
      const next: string[] = [];
      for (const prefix of prefixes) {
        for (const variant of variants) {
          next.push(prefix === '' ? variant : `${prefix}.${variant}`);
        }
      }
      prefixes = next;
    }
    for (const spelling of prefixes) spellings.add(spelling);
  } else {
    const preferred = labels.map(preferredUnicodeLabel);
    spellings.add(preferred.join('.'));
    spellings.add(
      labels
        .map(label => {
          if (label.startsWith('xn--')) {
            const unicode = decodePunycodeLabel(label);
            if (unicode !== null) return unicode.normalize('NFD');
          }
          return hasNonAsciiCodePoint(label) ? label.normalize('NFD') : label;
        })
        .join('.')
    );
    for (let index = 0; index < labels.length; index += 1) {
      for (const variant of labelVariants[index] ?? []) {
        spellings.add(
          labels.map((label, position) => (position === index ? variant : label)).join('.')
        );
        spellings.add(
          preferred.map((label, position) => (position === index ? variant : label)).join('.')
        );
      }
    }
  }

  if (options.compatibility === false) return [...spellings];

  const preferredLabels = labels.map(preferredUnicodeLabel);
  const compatibilityBases = [labels];
  if (preferredLabels.some((label, index) => label !== labels[index])) {
    compatibilityBases.push(preferredLabels);
  }
  for (const baseLabels of compatibilityBases) {
    const baseVariants = baseLabels.map(compatibilityLabelVariants);
    for (let index = 0; index < baseLabels.length; index += 1) {
      for (const variant of baseVariants[index] ?? []) {
        spellings.add(
          baseLabels.map((label, position) => (position === index ? variant : label)).join('.')
        );
      }
    }
    for (const variant of compatibilityPairVariants(baseLabels)) spellings.add(variant);
    const allFullwidth = baseLabels
      .map(label =>
        label.startsWith('xn--') || hasNonAsciiCodePoint(label)
          ? label
          : (fullwidthAsciiLabel(label) ?? label)
      )
      .join('.');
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
  if (lowered.length > 253 || !hasAllowedDomainCharacters(lowered)) return null;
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
