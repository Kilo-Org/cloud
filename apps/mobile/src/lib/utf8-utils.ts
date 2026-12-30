/* eslint-disable unicorn/prefer-code-point -- UTF-8 byte counting inspects raw UTF-16 code units without allocating substrings */
const ONE_BYTE_CODE_POINT_MAX = 127;
const TWO_BYTE_CODE_POINT_MAX = 2047;
const THREE_BYTE_CODE_POINT_MAX = 65_535;
const HIGH_SURROGATE_MIN = 55_296;
const HIGH_SURROGATE_MAX = 56_319;
const LOW_SURROGATE_MIN = 56_320;
const LOW_SURROGATE_MAX = 57_343;

/**
 * UTF-8 byte count of a single JavaScript code point (BMP character
 * or half of a surrogate pair). Does not validate surrogates; callers
 * must iterate `for … of` over well-formed strings.
 */
function utf8CodePointByteLength(character: string): number {
  const codePoint = character.codePointAt(0) ?? 0;
  if (codePoint <= ONE_BYTE_CODE_POINT_MAX) {
    return 1;
  }
  if (codePoint <= TWO_BYTE_CODE_POINT_MAX) {
    return 2;
  }
  if (codePoint <= THREE_BYTE_CODE_POINT_MAX) {
    return 3;
  }
  return 4;
}

/** Sum of UTF-8 byte counts for every code point in `value`. */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit <= ONE_BYTE_CODE_POINT_MAX) {
      bytes += 1;
    } else if (codeUnit <= TWO_BYTE_CODE_POINT_MAX) {
      bytes += 2;
    } else if (
      codeUnit >= HIGH_SURROGATE_MIN &&
      codeUnit <= HIGH_SURROGATE_MAX &&
      index + 1 < value.length &&
      value.charCodeAt(index + 1) >= LOW_SURROGATE_MIN &&
      value.charCodeAt(index + 1) <= LOW_SURROGATE_MAX
    ) {
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * UTF-8 byte count of `value` when it is at most `maxBytes`, otherwise `null`.
 * Rejects by UTF-16 length in O(1) when possible, exits the scan as soon as the
 * limit is passed, and scans a value within the limit once.
 */
export function utf8ByteLengthWithin(value: string, maxBytes: number): number | null {
  if (value.length > maxBytes) {
    return null;
  }

  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit <= ONE_BYTE_CODE_POINT_MAX) {
      bytes += 1;
    } else if (codeUnit <= TWO_BYTE_CODE_POINT_MAX) {
      bytes += 2;
    } else if (codeUnit >= HIGH_SURROGATE_MIN && codeUnit <= HIGH_SURROGATE_MAX) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : -1;
      if (next >= LOW_SURROGATE_MIN && next <= LOW_SURROGATE_MAX) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) {
      return null;
    }
  }
  return bytes;
}

/**
 * True when `value` would exceed `maxBytes` UTF-8 bytes. Uses UTF-16 length
 * bounds to avoid scanning strings whose byte count is already known, and
 * exits as soon as the scan passes the limit.
 */
export function exceedsUtf8ByteLimit(value: string, maxBytes: number): boolean {
  if (value.length > maxBytes) {
    return true;
  }
  if (value.length * 3 <= maxBytes) {
    return false;
  }
  return utf8ByteLengthWithin(value, maxBytes) === null;
}

/**
 * Truncate `value` to at most `maxBytes` UTF-8 bytes without splitting
 * a code point. Returns the longest prefix that fits the byte budget.
 * When `maxBytes` is 0 or negative the result is always the empty string.
 */
export function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return '';
  }
  let bytes = 0;
  let result = '';

  for (const character of value) {
    const characterBytes = utf8CodePointByteLength(character);
    if (bytes + characterBytes > maxBytes) {
      break;
    }

    bytes += characterBytes;
    result += character;
  }

  return result;
}

/**
 * Truncate a filename to at most `maxBytes` UTF-8 bytes without splitting a
 * code point, preserving its extension when the extension fits in the budget.
 *
 * A leading dot is not an extension, and neither is a trailing dot; an
 * extension that leaves no room for a stem codepoint is dropped so the result
 * is never a bare `.ext` or a lone dot. When no whole stem code point fits
 * beside a retained extension, falls back to truncating the whole name.
 */
export function truncateFilenameUtf8(value: string, maxBytes: number): string {
  if (utf8ByteLength(value) <= maxBytes) {
    return value;
  }

  const extensionStart = value.lastIndexOf('.');
  if (extensionStart > 0 && extensionStart < value.length - 1) {
    const extension = value.slice(extensionStart);
    const extensionBytes = utf8ByteLength(extension);
    if (extensionBytes < maxBytes) {
      const stem = value.slice(0, extensionStart);
      const truncatedStem = truncateUtf8(stem, maxBytes - extensionBytes);
      if (truncatedStem.length > 0) {
        return `${truncatedStem}${extension}`;
      }
    }
  }

  return truncateUtf8(value, maxBytes);
}
