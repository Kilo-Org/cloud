/* oxlint-disable max-lines -- IDNA, IPv4, and IPv6 host canonicalization share one parser */
import { formatHttpUrlHost, type HttpUrlAuthority } from './url-authority';

const PUNYCODE_BASE = 36;
const PUNYCODE_TMIN = 1;
const PUNYCODE_TMAX = 26;
const PUNYCODE_DAMP = 700;
const PUNYCODE_INITIAL_BIAS = 72;
const PUNYCODE_INITIAL_N = 128;
const PUNYCODE_MAX_INT = 2_147_483_647;

const MAX_DNS_LABEL_LENGTH = 63;
const MAX_DNS_HOSTNAME_LENGTH = 253;

const ASCII_LABEL_PATTERN = /^[a-z0-9_-]+$/;
const ASCII_LABEL_CHARACTER_PATTERN = /^[a-z0-9_-]$/;
const DEFAULT_IGNORABLE_CODEPOINT = /\p{Default_Ignorable_Code_Point}/u;
const UNICODE_LABEL_CHARACTER_PATTERN = /^[\p{L}\p{M}\p{Nd}]$/u;
const LEADING_COMBINING_MARK_PATTERN = /^\p{M}/u;

function encodePunycodeDigit(digit: number): string {
  return String.fromCodePoint(digit + 22 + (digit < 26 ? 75 : 0));
}

/** Encodes one Punycode delta from its position in the code point list. */
function encodePunycodeDelta(delta: number, bias: number): string {
  let quotient = delta;
  let encoded = '';
  for (let k = PUNYCODE_BASE; ; k += PUNYCODE_BASE) {
    const threshold = punycodeThreshold(k, bias);
    if (quotient < threshold) {
      return encoded + encodePunycodeDigit(quotient);
    }
    encoded += encodePunycodeDigit(
      threshold + ((quotient - threshold) % (PUNYCODE_BASE - threshold))
    );
    quotient = Math.floor((quotient - threshold) / (PUNYCODE_BASE - threshold));
  }
}

function punycodeThreshold(k: number, bias: number): number {
  if (k <= bias) {
    return PUNYCODE_TMIN;
  }
  if (k >= bias + PUNYCODE_TMAX) {
    return PUNYCODE_TMAX;
  }
  return k - bias;
}

function adaptPunycodeBias(delta: number, numPoints: number, firstTime: boolean): number {
  let adapted = firstTime ? Math.floor(delta / PUNYCODE_DAMP) : Math.floor(delta / 2);
  adapted += Math.floor(adapted / numPoints);
  let k = 0;
  while (adapted > 455) {
    adapted = Math.floor(adapted / (PUNYCODE_BASE - PUNYCODE_TMIN));
    k += PUNYCODE_BASE;
  }
  return k + Math.floor(((PUNYCODE_BASE - PUNYCODE_TMIN + 1) * adapted) / (adapted + 38));
}

/** Encodes one non-ASCII IDNA label with RFC 3492 Punycode. */
function encodePunycodeLabel(label: string): string | null {
  const codePoints: number[] = [];
  for (const character of label) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined || (codePoint >= 55_296 && codePoint <= 57_343)) {
      return null;
    }
    codePoints.push(codePoint);
  }
  let n = PUNYCODE_INITIAL_N;
  let delta = 0;
  let bias = PUNYCODE_INITIAL_BIAS;
  const output: string[] = [];
  for (const codePoint of codePoints) {
    if (codePoint < 0x80) {
      output.push(String.fromCodePoint(codePoint));
    }
  }
  const basicCount = output.length;
  let handled = basicCount;
  if (basicCount > 0) {
    output.push('-');
  }
  while (handled < codePoints.length) {
    let next = PUNYCODE_MAX_INT + 1;
    for (const codePoint of codePoints) {
      if (codePoint >= n && codePoint < next) {
        next = codePoint;
      }
    }
    if (next === PUNYCODE_MAX_INT + 1) {
      return null;
    }
    if (next - n > Math.floor((PUNYCODE_MAX_INT - delta) / (handled + 1))) {
      return null;
    }
    delta += (next - n) * (handled + 1);
    n = next;
    for (const codePoint of codePoints) {
      if (codePoint < n) {
        delta += 1;
        if (delta > PUNYCODE_MAX_INT) {
          return null;
        }
      }
      if (codePoint === n) {
        output.push(encodePunycodeDelta(delta, bias));
        bias = adaptPunycodeBias(delta, handled + 1, handled === basicCount);
        delta = 0;
        handled += 1;
      }
    }
    delta += 1;
    n += 1;
  }
  return output.join('');
}

/* oxlint-disable unicorn/number-literal-case -- oxfmt writes lowercase hex */
function decodePunycodeDigit(code: number): number {
  if (code >= 0x30 && code <= 0x39) {
    return code - 0x16;
  }
  if (code >= 0x41 && code <= 0x5a) {
    return code - 0x41;
  }
  if (code >= 0x61 && code <= 0x7a) {
    return code - 0x61;
  }
  return -1;
}

/** Decodes an RFC 3492 Punycode label body, or null when it is malformed. */
function decodePunycodeLabel(input: string): string | null {
  if (input.length === 0) {
    return null;
  }
  const output: number[] = [];
  const delimiter = input.lastIndexOf('-');
  const hasDelimiter = delimiter > 0;
  const basicEnd = hasDelimiter ? delimiter : 0;
  for (let index = 0; index < basicEnd; index += 1) {
    const code = input.codePointAt(index);
    if (code === undefined || code >= 0x80) {
      return null;
    }
    output.push(code);
  }
  let n = PUNYCODE_INITIAL_N;
  let bias = PUNYCODE_INITIAL_BIAS;
  let i = 0;
  for (let position = hasDelimiter ? delimiter + 1 : 0; position < input.length;) {
    const oldI = i;
    let w = 1;
    for (let k = PUNYCODE_BASE; ; k += PUNYCODE_BASE) {
      if (position >= input.length) {
        return null;
      }
      const code = input.codePointAt(position);
      if (code === undefined) {
        return null;
      }
      const digit = decodePunycodeDigit(code);
      position += 1;
      if (digit < 0 || digit > Math.floor((PUNYCODE_MAX_INT - i) / w)) {
        return null;
      }
      i += digit * w;
      const threshold = punycodeThreshold(k, bias);
      if (digit < threshold) {
        break;
      }
      if (w > Math.floor(PUNYCODE_MAX_INT / (PUNYCODE_BASE - threshold))) {
        return null;
      }
      w *= PUNYCODE_BASE - threshold;
    }
    const outLength = output.length + 1;
    bias = adaptPunycodeBias(i - oldI, outLength, oldI === 0);
    const quotient = Math.floor(i / outLength);
    if (quotient > 0x10ffff - n) {
      return null;
    }
    n += quotient;
    i %= outLength;
    if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) {
      return null;
    }
    output.splice(i, 0, n);
    i += 1;
  }
  let result = '';
  for (const codePoint of output) {
    result += String.fromCodePoint(codePoint);
  }
  return result;
}
/* oxlint-enable unicorn/number-literal-case */

function parseIpv4Number(part: string): number | null {
  if (part === '') {
    return null;
  }
  let radix = 10;
  let digits = part;
  if (part.length >= 2 && part.startsWith('0x')) {
    radix = 16;
    digits = part.slice(2);
  } else if (part.length >= 2 && part.startsWith('0')) {
    radix = 8;
    digits = part.slice(1);
  }
  if (radix === 10 && !/^[0-9]+$/.test(digits)) {
    return null;
  }
  if (radix === 16 && !/^[0-9a-f]*$/.test(digits)) {
    return null;
  }
  if (radix === 8 && !/^[0-7]*$/.test(digits)) {
    return null;
  }
  let value = 0;
  for (const character of digits) {
    value = value * radix + Number.parseInt(character, radix);
    if (value > 4_294_967_295) {
      return null;
    }
  }
  return value;
}

/** Whether WHATWG treats the last hostname label as an IPv4 number. */
function hostnameEndsInNumber(hostname: string): boolean {
  const parts = hostname.split('.');
  if (parts.at(-1) === '') {
    if (parts.length === 1) {
      return false;
    }
    parts.pop();
  }
  const last = parts.at(-1) ?? '';
  // WHATWG matches hex syntax regardless of range, so an overflowing literal
  // still enters IPv4 parsing and fails closed instead of becoming a name.
  return /^[0-9]+$/.test(last) || /^0x[0-9a-f]*$/.test(last);
}

function formatIpv4Hostname(hostname: string): string | null {
  const parts = hostname.split('.');
  if (parts.at(-1) === '') {
    if (parts.length === 1) {
      return null;
    }
    parts.pop();
  }
  if (parts.length === 0 || parts.length > 4) {
    return null;
  }
  const partCount = parts.length;
  const numbers: number[] = [];
  for (const part of parts) {
    const value = parseIpv4Number(part);
    if (value === null) {
      return null;
    }
    numbers.push(value);
  }
  const last = numbers.pop();
  if (last === undefined || last >= 256 ** (5 - partCount)) {
    return null;
  }
  let address = last;
  for (let index = 0; index < numbers.length; index += 1) {
    const value = numbers[index] ?? 0;
    if (value > 255) {
      return null;
    }
    address += value * 256 ** (3 - index);
  }
  const octets = [3, 2, 1, 0].map(shift => Math.floor(address / 256 ** shift) % 256);
  return octets.join('.');
}

function parseIpv6Tail(token: string): number[] | null {
  const octets = token.split('.');
  if (octets.length !== 4) {
    return null;
  }
  const values: number[] = [];
  for (const octet of octets) {
    if (!/^[0-9]{1,3}$/.test(octet)) {
      return null;
    }
    const value = Number.parseInt(octet, 10);
    if (value > 255) {
      return null;
    }
    values.push(value);
  }
  const high = values[0] ?? 0;
  const low = values[1] ?? 0;
  const highLow = values[2] ?? 0;
  const lowLow = values[3] ?? 0;
  return [high * 256 + low, highLow * 256 + lowLow];
}

function parseIpv6Segment(segment: string, allowIpv4Tail: boolean): number[] | null {
  if (segment === '') {
    return [];
  }
  const tokens = segment.split(':');
  const groups: number[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? '';
    if (token === '') {
      return null;
    }
    if (token.includes('.')) {
      if (!allowIpv4Tail || index !== tokens.length - 1) {
        return null;
      }
      const tail = parseIpv6Tail(token);
      if (tail === null) {
        return null;
      }
      groups.push(...tail);
    } else {
      if (!/^[0-9a-f]{1,4}$/.test(token)) {
        return null;
      }
      groups.push(Number.parseInt(token, 16));
    }
  }
  return groups;
}

function formatIpv6Groups(groups: number[]): string {
  let bestStart = -1;
  let bestLength = 0;
  let currentStart = -1;
  let currentLength = 0;
  for (let index = 0; index < groups.length; index += 1) {
    if (groups[index] === 0) {
      if (currentStart === -1) {
        currentStart = index;
      }
      currentLength += 1;
      if (currentLength > bestLength) {
        bestStart = currentStart;
        bestLength = currentLength;
      }
    } else {
      currentStart = -1;
      currentLength = 0;
    }
  }
  if (bestLength < 2) {
    bestStart = -1;
    bestLength = 0;
  }
  const hex = groups.map(group => group.toString(16));
  if (bestStart === -1) {
    return `[${hex.join(':')}]`;
  }
  const before = hex.slice(0, bestStart).join(':');
  const after = hex.slice(bestStart + bestLength).join(':');
  if (before === '' && after === '') {
    return '[::]';
  }
  if (before === '') {
    return `[::${after}]`;
  }
  if (after === '') {
    return `[${before}::]`;
  }
  return `[${before}::${after}]`;
}

function canonicalizeIpv6Hostname(hostname: string): string | null {
  if (!hostname.startsWith('[') || !hostname.endsWith(']')) {
    return null;
  }
  const address = hostname.slice(1, -1);
  const compressed = address.split('::');
  if (compressed.length > 2) {
    return null;
  }
  // An embedded IPv4 address can only terminate the address, never appear
  // before `::` or a further IPv6 group.
  const left = parseIpv6Segment(compressed[0] ?? '', compressed.length === 1);
  const right = compressed.length === 2 ? parseIpv6Segment(compressed[1] ?? '', true) : [];
  if (left === null || right === null) {
    return null;
  }
  if (compressed.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing < 1) {
      return null;
    }
    return formatIpv6Groups([...left, ...Array.from({ length: missing }, () => 0), ...right]);
  }
  if (left.length !== 8) {
    return null;
  }
  return formatIpv6Groups(left);
}

function isAsciiLabel(label: string): boolean {
  for (const character of label) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined || codePoint >= 0x80) {
      return false;
    }
  }
  return true;
}

function isAllowedUnicodeLabelCharacter(character: string): boolean {
  if (DEFAULT_IGNORABLE_CODEPOINT.test(character)) {
    return false;
  }
  return (
    UNICODE_LABEL_CHARACTER_PATTERN.test(character) &&
    character.normalize('NFKC') === character &&
    character.toLowerCase() === character
  );
}

/**
 * Whether a code point can stay in an IDNA label: ASCII LDH plus underscore,
 * or a non-ASCII letter, combining mark, or decimal digit with no compatibility
 * or case mapping left. Format, symbol, punctuation, and numeric compatibility
 * characters fail closed instead of being rewritten.
 */
function isAllowedLabelCharacter(character: string): boolean {
  const codePoint = character.codePointAt(0);
  if (codePoint === undefined) {
    return false;
  }
  if (codePoint < 0x80) {
    return ASCII_LABEL_CHARACTER_PATTERN.test(character);
  }
  return isAllowedUnicodeLabelCharacter(character);
}

/**
 * Applies the non-transitional UTS #46 mapping subset this host canonicalizer
 * supports. Compatibility mappings are only applied to letters, marks, and
 * decimal digits, where UTS #46 folds them to other letters and digits; symbols
 * such as `U+2488` or `U+2044` fold to host separators or stay disallowed and
 * must never rewrite the host. Default-ignorable characters fail closed rather
 * than silently joining labels together.
 */
/* oxlint-disable unicorn/number-literal-case -- oxfmt writes lowercase hex */
function mapHostnameCodePoint(character: string): string | null {
  const codePoint = character.codePointAt(0);
  if (codePoint === undefined) {
    return null;
  }
  if (codePoint === 0x3002 || codePoint === 0xff0e || codePoint === 0xff61) {
    return '.';
  }
  if (DEFAULT_IGNORABLE_CODEPOINT.test(character)) {
    return null;
  }
  if (codePoint >= 0xff01 && codePoint <= 0xff5e) {
    return String.fromCodePoint(codePoint - 0xfee0).toLowerCase();
  }
  if (codePoint < 0x80) {
    const lowered = character.toLowerCase();
    return /^[a-z0-9_.-]$/.test(lowered) ? lowered : null;
  }
  if (!UNICODE_LABEL_CHARACTER_PATTERN.test(character)) {
    return null;
  }
  const folded = character.toLowerCase().normalize('NFKC');
  if (folded === '') {
    return null;
  }
  let mapped = '';
  for (const mappedCharacter of folded) {
    const mappedCodePoint = mappedCharacter.codePointAt(0);
    if (mappedCodePoint === undefined) {
      return null;
    }
    if (mappedCodePoint < 0x80) {
      if (!/^[a-z0-9]$/.test(mappedCharacter)) {
        return null;
      }
    } else if (!isAllowedUnicodeLabelCharacter(mappedCharacter)) {
      return null;
    }
    mapped += mappedCharacter;
  }
  return mapped;
}
/* oxlint-enable unicorn/number-literal-case */

function mapHostname(hostname: string): string | null {
  let mapped = '';
  for (const character of hostname) {
    const mappedCharacter = mapHostnameCodePoint(character);
    if (mappedCharacter === null) {
      return null;
    }
    mapped += mappedCharacter;
  }
  const normalized = mapped.normalize('NFC');
  if (normalized === '') {
    return null;
  }
  let codePointCount = 0;
  for (const character of normalized) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) {
      return null;
    }
    // One extra code point allows a trailing root dot, which is dropped before
    // the canonical hostname is checked against the DNS length limit.
    codePointCount += 1;
    if (codePointCount > MAX_DNS_HOSTNAME_LENGTH + 1) {
      return null;
    }
    if (codePoint < 0x80) {
      if (!/^[a-z0-9_.-]$/.test(character)) {
        return null;
      }
    } else if (!isAllowedLabelCharacter(character)) {
      return null;
    }
  }
  return normalized;
}

/** Validates and restores the canonical ASCII form of one `xn--` A-label. */
function validatePunycodeLabel(label: string): string | null {
  if (label.length > MAX_DNS_LABEL_LENGTH) {
    return null;
  }
  const body = label.slice(4);
  const decoded = decodePunycodeLabel(body);
  if (decoded === null || decoded === '' || isAsciiLabel(decoded)) {
    return null;
  }
  if (decoded.normalize('NFC') !== decoded || LEADING_COMBINING_MARK_PATTERN.test(decoded)) {
    return null;
  }
  for (const character of decoded) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) {
      return null;
    }
    if (codePoint < 0x80) {
      if (!ASCII_LABEL_CHARACTER_PATTERN.test(character)) {
        return null;
      }
    } else if (!isAllowedUnicodeLabelCharacter(character)) {
      return null;
    }
  }
  const reencoded = encodePunycodeLabel(decoded);
  return reencoded === null || reencoded !== body ? null : label;
}

function canonicalizeRegisteredLabel(label: string): string | null {
  if (label === '') {
    return null;
  }
  if (isAsciiLabel(label)) {
    if (label.length > MAX_DNS_LABEL_LENGTH || !ASCII_LABEL_PATTERN.test(label)) {
      return null;
    }
    return label.startsWith('xn--') ? validatePunycodeLabel(label) : label;
  }
  if (LEADING_COMBINING_MARK_PATTERN.test(label)) {
    return null;
  }
  let codePointCount = 0;
  for (const character of label) {
    codePointCount += 1;
    if (codePointCount > MAX_DNS_LABEL_LENGTH) {
      return null;
    }
    if (!isAllowedLabelCharacter(character)) {
      return null;
    }
  }
  const encoded = encodePunycodeLabel(label);
  if (encoded === null) {
    return null;
  }
  const canonical = `xn--${encoded}`;
  return canonical.length > MAX_DNS_LABEL_LENGTH ? null : canonical;
}

function canonicalizeRegisteredHostname(hostname: string): string | null {
  const mapped = mapHostname(hostname);
  if (mapped === null) {
    return null;
  }
  if (hostnameEndsInNumber(mapped)) {
    return formatIpv4Hostname(mapped);
  }
  // A trailing root dot is valid FQDN spelling; drop one empty trailing label
  // so it keys the same endpoint as the dotted-less hostname.
  let registered = mapped;
  if (registered.endsWith('.')) {
    registered = registered.slice(0, -1);
    if (registered === '') {
      return null;
    }
  }
  const labels = registered.split('.');
  const canonicalLabels: string[] = [];
  for (const label of labels) {
    const canonical = canonicalizeRegisteredLabel(label);
    if (canonical === null) {
      return null;
    }
    canonicalLabels.push(canonical);
  }
  const canonicalHostname = canonicalLabels.join('.');
  return canonicalHostname.length > MAX_DNS_HOSTNAME_LENGTH ? null : canonicalHostname;
}

/**
 * Canonicalizes an `http(s)` authority host to the endpoint a browser reaches:
 * IDNA labels become ASCII A-labels, Unicode dots fold, numeric IPv4 spellings
 * parse to dotted quads, and bracketed IPv6 literals serialize canonically.
 * Returns the display and trust key (lowercased canonical hostname plus a
 * non-default port), or null when the host cannot be canonicalized.
 */
export function canonicalizeHttpUrlHost(authority: HttpUrlAuthority): string | null {
  const hostname = authority.hostname.startsWith('[')
    ? canonicalizeIpv6Hostname(authority.hostname)
    : canonicalizeRegisteredHostname(authority.hostname);
  if (hostname === null) {
    return null;
  }
  return formatHttpUrlHost({ ...authority, hostname });
}
