/** Whether a domain is one of the Gmail mailbox domains whose local parts ignore dots. */
export function isGmailEmailDomain(domain: string | null | undefined): boolean {
  return domain === 'gmail.com' || domain === 'googlemail.com';
}

const PLAIN_ASCII_DOMAIN = /^[a-z0-9.-]+$/;
const URL_DELIMITER_OR_WHITESPACE = /[\s:/?#@\\]/;

/**
 * Canonicalizes an email domain to its lowercase ASCII Punycode (A-label) form, matching
 * `normalizeSsoDomain` and WHATWG URL. Plain lowercase ASCII domains without `xn--` keep their
 * exact spelling (including IPv4 shorthands), while domains containing whitespace or URL
 * delimiters and malformed Punycode labels fall back to the lowercased input.
 */
export function canonicalizeEmailDomain(domain: string): string {
  const lowered = domain.toLowerCase();
  if (PLAIN_ASCII_DOMAIN.test(lowered) && !lowered.includes('xn--')) return lowered;
  if (URL_DELIMITER_OR_WHITESPACE.test(domain)) return lowered;
  try {
    return new URL(`https://${domain}`).hostname.toLowerCase();
  } catch {
    return lowered;
  }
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
  let position = hasDelimiter ? delimiter + 1 : 0;
  while (position < input.length) {
    const oldI = i;
    let w = 1;
    let k = 36;
    for (;;) {
      if (position >= input.length) return null;
      const digit = decodePunycodeDigit(input.charCodeAt(position));
      position += 1;
      if (digit < 0 || digit > Math.floor((0x7fffffff - i) / w)) return null;
      i += digit * w;
      const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
      if (digit < t) break;
      if (w > Math.floor(0x7fffffff / (36 - t))) return null;
      w *= 36 - t;
      k += 36;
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

/** The U-label form a legacy whole-domain JavaScript lowercase produced from uppercase input. */
function legacyLowercaseDomain(domain: string): string {
  return domain.toUpperCase().toLowerCase();
}

/** The Unicode U-label form of an ASCII A-label domain, or null when it has no valid A-label. */
function emailDomainToUnicode(domain: string): string | null {
  const labels = domain.split('.');
  let converted = false;
  const unicodeLabels = labels.map(label => {
    if (!label.startsWith('xn--')) return label;
    const decoded = decodePunycode(label.slice(4));
    if (decoded === null) return null;
    converted = true;
    return decoded.toLowerCase();
  });
  if (unicodeLabels.some(label => label === null)) return null;
  return converted ? unicodeLabels.join('.') : null;
}

/**
 * The canonical and legacy spellings of a domain: its lowercase A-label form, the raw
 * lowercased input, the decoded U-label form when the canonical form is Punycode, and the
 * U-label form a legacy JavaScript lowercase produced from an uppercase spelling.
 */
export function emailDomainSpellings(domain: string): string[] {
  const canonical = canonicalizeEmailDomain(domain);
  const spellings = new Set<string>();
  if (canonical) spellings.add(canonical);
  const rawLower = domain.toLowerCase();
  if (rawLower) spellings.add(rawLower);
  const unicode = canonical ? emailDomainToUnicode(canonical) : null;
  if (unicode && unicode !== canonical) {
    spellings.add(unicode);
    const legacyLower = legacyLowercaseDomain(unicode);
    if (legacyLower !== unicode && legacyLower !== canonical) spellings.add(legacyLower);
  }
  return [...spellings];
}

function asciiToFullwidth(value: string, dot: string): string {
  let result = '';
  for (const char of value) {
    if (char === '.') {
      result += dot;
      continue;
    }
    const code = char.charCodeAt(0);
    result += code >= 0x21 && code <= 0x7e ? String.fromCharCode(code + 0xfee0) : char;
  }
  return result;
}

/** Fullwidth compatibility spellings that a stored legacy domain may carry. */
function fullwidthDomainSpellings(domain: string): string[] {
  if (!domain) return [];
  const labels = domain.split('.');
  const spellings = new Set<string>();
  for (let i = 0; i < labels.length; i += 1) {
    spellings.add(
      labels.map((label, index) => (index === i ? asciiToFullwidth(label, '.') : label)).join('.')
    );
  }
  spellings.add(labels.map(label => asciiToFullwidth(label, '.')).join('.'));
  spellings.add(asciiToFullwidth(domain, '\u3002'));
  spellings.add(asciiToFullwidth(domain, '\uff0e'));
  spellings.delete(domain);
  return [...spellings];
}

/**
 * Fullwidth compatibility spellings for the canonical domain and, when it has an A-label, its
 * decoded U-label form too. Stored legacy rows could carry either spelling before canonical
 * domains existed, including Punycode and IDN labels.
 */
export function emailDomainCompatibilitySpellings(domain: string): string[] {
  const canonical = canonicalizeEmailDomain(domain);
  const spellings = new Set<string>();
  const forms = [canonical];
  const unicode = canonical ? emailDomainToUnicode(canonical) : null;
  if (unicode && unicode !== canonical) {
    forms.push(unicode);
    const legacyLower = legacyLowercaseDomain(unicode);
    if (legacyLower !== unicode) forms.push(legacyLower);
  }
  for (const form of forms) {
    for (const spelling of fullwidthDomainSpellings(form)) spellings.add(spelling);
  }
  return [...spellings];
}

function normalizeEmailAddress(email: string, transformDomain: (domain: string) => string): string {
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf('@');
  if (at === -1) return trimmed.toLowerCase();

  let local = trimmed.slice(0, at).toLowerCase();
  const domain = transformDomain(trimmed.slice(at + 1));

  const plusIndex = local.indexOf('+');
  if (plusIndex > 0) {
    local = local.slice(0, plusIndex);
  }

  if (!isGmailEmailDomain(domain)) return `${local}@${domain}`;

  const mailbox = local.replaceAll('.', '');
  return `${mailbox === '' ? local : mailbox}@gmail.com`;
}

/**
 * Canonicalizes an email address for duplicate detection and per-mailbox limits: trims and
 * lowercases it, drops a `+tag` only when the local part has text before the `+` (a leading `+`
 * is kept because no shorter mailbox remains), canonicalizes the domain to lowercase ASCII
 * Punycode, drops dots from a Gmail local part without collapsing it to empty, and
 * canonicalizes googlemail.com to gmail.com.
 */
export function normalizeEmail(email: string): string {
  return normalizeEmailAddress(email, canonicalizeEmailDomain);
}

/**
 * The canonical normalized address plus spellings written before IDN canonicalization: the
 * legacy lowercased raw domain and the decoded U-label form of the canonical domain.
 */
export function normalizeEmailVariants(email: string): string[] {
  const variants = new Set([normalizeEmail(email)]);
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf('@');
  if (at === -1) return [...variants];

  variants.add(normalizeEmailAddress(email, domain => domain.toLowerCase()));
  const canonicalDomain = canonicalizeEmailDomain(trimmed.slice(at + 1));
  for (const spelling of emailDomainSpellings(canonicalDomain)) {
    variants.add(normalizeEmailAddress(email, () => spelling));
  }
  for (const compatibility of emailDomainCompatibilitySpellings(canonicalDomain)) {
    variants.add(normalizeEmailAddress(email, () => compatibility));
  }
  return [...variants];
}

/**
 * The lowercased raw address spellings across equivalent domain forms, for legacy fallback
 * comparisons that do not strip aliases or Gmail dots.
 */
export function rawEmailSpellings(email: string): string[] {
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf('@');
  if (at === -1) return [trimmed.toLowerCase()];
  const local = trimmed.slice(0, at).toLowerCase();
  const rawDomain = trimmed.slice(at + 1);
  const domains = new Set([
    ...emailDomainSpellings(rawDomain),
    ...emailDomainCompatibilitySpellings(rawDomain),
  ]);
  return [...domains].map(domain => `${local}@${domain}`);
}
